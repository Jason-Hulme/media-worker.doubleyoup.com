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

# The third argument is the value of POLICY_EXCEPTIONS_FROM_TARGET for the gate run (default 0), so a
# value in the caller's shell never changes a case. The fourth, when given, is a text that the gate's log
# must hold, so a case fails or passes for the reason it tests.
run_case() {
  expected=$1
  description=$2
  exceptions_from_target=${3:-0}
  expected_log_text=${4:-}
  if POLICY_EXCEPTIONS_FROM_TARGET="$exceptions_from_target" sh "$WORK_DIR/gate/scripts/policy-gate.sh" "$WORK_DIR/gate" "$TARGET" > "$WORK_DIR/case-$CASE_NUMBER.log" 2>&1; then
    actual="pass"
  else
    actual="fail"
  fi
  if [ -n "$expected_log_text" ] && ! grep -qF -- "$expected_log_text" "$WORK_DIR/case-$CASE_NUMBER.log"; then
    echo "FAIL $CASE_NUMBER: $description (gate: $actual, and the log lacks \"$expected_log_text\"). Log:"
    cat "$WORK_DIR/case-$CASE_NUMBER.log"
    FAILED_CASES=$((FAILED_CASES + 1))
    return 0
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

# Inline nosemgrep comments and the exceptions file (media-worker#48). The gate scans with --disable-nosem
# and honours only the lines of the GATE's .policy-as-code/semgrep-exceptions.txt.
new_target
cat > "$TARGET/src/selftest-violation.js" <<'EOF'
export function selftestStagingSlug(slug) {
  // nosemgrep
  return `sg-${slug}`;
}
EOF
run_case fail "a semgrep violation still fails when the target puts a bare nosemgrep comment above it" 0 "finding: dy-derived-slot-name"

new_target
cat > "$TARGET/src/selftest-violation.js" <<'EOF'
export function selftestStagingSlug(slug) {
  return `sg-${slug}`; // nosemgrep: dy-derived-slot-name
}
EOF
run_case fail "a semgrep violation still fails with a nosemgrep comment on the line that names the rule" 0 "finding: dy-derived-slot-name"

# The gate's one exception is the data-only checkout in policy.yml. A second workflow with the same
# checkout is a finding in another file, which that exception does not cover.
new_target
cp -- "$TARGET/.github/workflows/policy.yml" "$TARGET/.github/workflows/selftest-copy.yml"
run_case fail "a copy of an excepted finding in another file fails" 0 "finding: dy-gha-target-code-checkout at .github/workflows/selftest-copy.yml"

new_target
sed -i 's/ref: ${{ github.event.pull_request.head.sha || github.sha }}/ref: ${{ github.event.pull_request.head.sha }}/' "$TARGET/.github/workflows/policy.yml"
run_case fail "an edit of an excepted finding's matched text fails" 0 "finding: dy-gha-target-code-checkout at .github/workflows/policy.yml"

# A target that excepts its own violation, with the exception line that the gate prints for it.
new_target
add_semgrep_violation
run_case fail "a semgrep violation fails before the target excepts it" 0 "finding: dy-derived-slot-name"
own_exception_line=$(grep -A 1 "would read:" "$WORK_DIR/case-$CASE_NUMBER.log" | grep "^  dy-derived-slot-name " | sed 's/^  //' || true)
if [ -z "$own_exception_line" ]; then
  echo "FAIL $CASE_NUMBER: the gate printed no exception line for the violation."
  FAILED_CASES=$((FAILED_CASES + 1))
  own_exception_line="dy-derived-slot-name src/selftest-violation.js missing"
fi
printf '%s\n' "$own_exception_line" >> "$TARGET/.policy-as-code/semgrep-exceptions.txt"
excepting_target=$TARGET
CASE_NUMBER=$((CASE_NUMBER + 1))
run_case fail "a target that adds its own exceptions line for the violation fails" 0 "finding: dy-derived-slot-name"

# The release PR (dev into main) reads the target's file, and prints the line that the gate lacks. Only
# the exact value 1 does that.
CASE_NUMBER=$((CASE_NUMBER + 1))
TARGET=$excepting_target
run_case pass "the same target passes with POLICY_EXCEPTIONS_FROM_TARGET=1 and prints the new line" 1 "$own_exception_line"

CASE_NUMBER=$((CASE_NUMBER + 1))
TARGET=$excepting_target
run_case fail "the same target fails with POLICY_EXCEPTIONS_FROM_TARGET=true" true "finding: dy-derived-slot-name"

new_target
run_case pass "an unchanged target passes on the gate's exceptions" 0 "excepted (gate exceptions file): dy-gha-target-code-checkout"

# Non-ASCII text before an excepted finding moves its byte offsets away from its character offsets. The
# matched text must still hash the same.
new_target
sed -i 's/^\( *\)\(ref: ${{ github.event.pull_request.head.sha || github.sha }}\)$/\1# Prüfung der Änderung, données de test ✓\n\1\2/' "$TARGET/.github/workflows/policy.yml"
if ! grep -q "Prüfung" "$TARGET/.github/workflows/policy.yml"; then
  echo "FAIL $CASE_NUMBER: the self-test could not add the non-ASCII comment line to policy.yml."
  FAILED_CASES=$((FAILED_CASES + 1))
fi
run_case pass "a non-ASCII comment line added above an excepted finding still passes" 0 "excepted (gate exceptions file): dy-gha-target-code-checkout"

if [ "$FAILED_CASES" -gt 0 ]; then
  echo "$FAILED_CASES case(s) failed." >&2
  exit 1
fi
echo "All $CASE_NUMBER cases behaved as expected."
