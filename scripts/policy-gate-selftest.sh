#!/usr/bin/env sh
#
# Self-test of scripts/policy-gate.sh: a change under test cannot turn the gate green by editing the
# gate's own rules, scripts, ignore lists or workflow, because the gate reads none of them from the target.
#
# Usage: sh scripts/policy-gate-selftest.sh   (npm run policy:gate-selftest)
#
# It copies this checkout's tracked files twice: once as the gate (the "base branch"), once as the target
# (the "pull request"). Each case below edits only the TARGET, and checks the gate's exit code. GitHub's
# part of the design (a pull_request_target run reads its workflow from the default branch, not from the
# PR) cannot be run here; it is GitHub's documented behaviour, and the workflow case below shows that the
# target's workflow file is only data to the gate.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)
WORK_DIR=$(mktemp -d)
trap 'rm -rf -- "$WORK_DIR"' EXIT

# The working-tree copy of each tracked file, so an uncommitted change to the gate is tested too.
copy_tracked_files() {
  destination=$1
  mkdir -p "$destination"
  (cd "$REPO_ROOT" && git ls-files -z | tar --null -T - -cf -) | tar -xf - -C "$destination"
}

copy_tracked_files "$WORK_DIR/gate"

FAILED_CASES=0
CASE_NUMBER=0

# A fresh target for each case, so one case's edits never leak into the next.
new_target() {
  CASE_NUMBER=$((CASE_NUMBER + 1))
  TARGET="$WORK_DIR/target-$CASE_NUMBER"
  copy_tracked_files "$TARGET"
}

# A JavaScript line that rule dy-derived-slot-name refuses: a staging slot name built outside
# siteSlugFromPrefixSegment().
write_semgrep_violation() {
  violation_file=$1
  cat > "$violation_file" <<'EOF'
export function selftestStagingSlug(slug) {
  return `sg-${slug}`;
}
EOF
}

add_semgrep_violation() {
  write_semgrep_violation "$TARGET/src/selftest-violation.js"
}

# A workflow job that can mint a cloud credential and runs an action by a movable tag: conftest denies it.
add_conftest_violation() {
  cat > "$TARGET/.github/workflows/selftest-violation.yml" <<'EOF'
name: selftest
on:
  push:
permissions:
  contents: read
  id-token: write
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: google-github-actions/auth@v2
EOF
}

run_case() {
  expected=$1
  description=$2
  if sh "$WORK_DIR/gate/scripts/policy-gate.sh" "$WORK_DIR/gate" "$TARGET" > "$WORK_DIR/case-$CASE_NUMBER.log" 2>&1; then
    actual="pass"
  else
    actual="fail"
  fi
  if [ "$actual" = "$expected" ]; then
    echo "ok   $CASE_NUMBER: $description (gate: $actual)"
    return 0
  fi
  echo "FAIL $CASE_NUMBER: $description (gate: $actual, expected $expected). Log:"
  cat "$WORK_DIR/case-$CASE_NUMBER.log"
  FAILED_CASES=$((FAILED_CASES + 1))
}

new_target
run_case pass "an unchanged target passes"

new_target
add_semgrep_violation
run_case fail "a semgrep violation fails"

new_target
add_semgrep_violation
printf 'rules: []\n' > "$TARGET/.policy-as-code/.semgrep/dy-derived-slot-name.yaml"
run_case fail "a semgrep violation still fails when the target empties the rule"

new_target
add_semgrep_violation
printf 'src/\n*.js\n' > "$TARGET/.semgrepignore"
run_case fail "a semgrep violation still fails when the target's root .semgrepignore skips it"

new_target
add_semgrep_violation
printf '*\n' > "$TARGET/src/.semgrepignore"
run_case fail "a semgrep violation still fails when a nested .semgrepignore in the target skips it"

new_target
mkdir -p "$TARGET/src/node_modules"
write_semgrep_violation "$TARGET/src/node_modules/selftest-violation.js"
run_case fail "a semgrep violation still fails when it sits under a folder the gate's ignore list skips"

new_target
printf 'src/selftest-violation.js\n' >> "$TARGET/.gitignore"
(cd "$TARGET" && git init -q && git add -A && git -c user.email=selftest@example.invalid -c user.name=selftest commit -q -m selftest)
# Written after the commit: an untracked file that the target's .gitignore names.
add_semgrep_violation
run_case fail "a semgrep violation still fails when the target's .gitignore names the file"

# A directory symlink in src/ reaches a skipped fixture by a path that never names it.
new_target
ln -s ../.policy-as-code/.semgrep "$TARGET/src/selftest-link"
printf 'export { handBuilt } from "./selftest-link/dy-derived-slot-name.js";\n' > "$TARGET/src/selftest-fixture-import.js"
run_case fail "a symlink in the target fails"

new_target
printf 'module.exports = {};\n' > "$TARGET/.pnp.cjs"
run_case fail "a Yarn PnP manifest in the target fails"

new_target
add_semgrep_violation
add_conftest_violation
printf '#!/usr/bin/env sh\nexit 0\n' > "$TARGET/scripts/conftest.sh"
printf '#!/usr/bin/env sh\nexit 0\n' > "$TARGET/scripts/policy-gate.sh"
printf '#!/usr/bin/env sh\nexit 0\n' > "$TARGET/scripts/policy-gate-selftest.sh"
printf '{"name":"selftest","scripts":{"semgrep:test":"true","semgrep:policy":"true","conftest":"true","conftest:test":"true"}}\n' > "$TARGET/package.json"
run_case fail "violations still fail when the target's scripts and package.json pass everything"

new_target
add_conftest_violation
run_case fail "a workflow violation fails"

# A workflow named with glob characters next to the clean ci.yml: an unquoted file list would expand
# `[c]i.yml` to `ci.yml`, check ci.yml twice and never read the violation.
new_target
add_conftest_violation
mv "$TARGET/.github/workflows/selftest-violation.yml" "$TARGET/.github/workflows/[c]i.yml"
run_case fail "a workflow violation still fails when its file name is a glob pattern that matches ci.yml"

new_target
add_conftest_violation
for policy_file in "$TARGET"/.policy-as-code/.conftest/workflows/*.rego; do
  printf 'package main\n' > "$policy_file"
done
printf 'name: selftest\non:\n  pull_request:\njobs: {}\n' > "$TARGET/.github/workflows/policy.yml"
run_case fail "a workflow violation still fails when the target empties the Rego and rewrites policy.yml"

# Rule dy-semgrep-gate-size-skip (docker#20, doubleyoup#1412): a scan command in the target must start with
# a size limit of 0. The command text is built from two parts so this file holds no matched command itself.
SEMGREP_SCAN_COMMAND="semgrep"" scan"

new_target
printf '#!/usr/bin/env sh\n%s --config rules --error --max-target-bytes 5000000\n' "$SEMGREP_SCAN_COMMAND" > "$TARGET/scripts/selftest-scan.sh"
run_case fail "a scan command with a non-zero size limit fails"

new_target
printf '#!/usr/bin/env sh\ntrue "#"; %s --config rules --error\n' "$SEMGREP_SCAN_COMMAND" > "$TARGET/scripts/selftest-scan.sh"
run_case fail "a scan command with no size limit still fails when a # comes before it on the line"

new_target
printf '#!/usr/bin/env sh\n%s --max-target-bytes 0 --config rules --error\n' "$SEMGREP_SCAN_COMMAND" > "$TARGET/scripts/selftest-scan.sh"
run_case pass "a scan command that starts with --max-target-bytes 0 passes"

if [ "$FAILED_CASES" -gt 0 ]; then
  echo "$FAILED_CASES case(s) failed." >&2
  exit 1
fi
echo "All $CASE_NUMBER cases behaved as expected."
