#!/usr/bin/env sh
# ruleid: dy-unquoted-file-list-to-policy-tool
exec conftest test --policy "$POLICY_DIR" $WORKFLOW_TARGETS "$@"
# ruleid: dy-unquoted-file-list-to-policy-tool
exec conftest test --policy "$POLICY_DIR" $(workflow_targets_under .) "$@"
# ruleid: dy-unquoted-file-list-to-policy-tool
semgrep scan --config rules ${TARGETS}
# ok: dy-unquoted-file-list-to-policy-tool
conftest test --policy "$POLICY_DIR" "$@"
# ok: dy-unquoted-file-list-to-policy-tool
conftest test --no-color --policy "$POLICY_DIR" "$fixture_target"
