#!/usr/bin/env bash
# Fails the job unless Safe Chain blocks its own test package.
#
# Why: the Safe Chain installer can exit 0 even when its CI setup did not take
# effect, which would leave `npm ci` unprotected on a green build.
#
# Passes only if all three hold for `npm install safe-chain-test`:
#   1. npm exits non-zero,
#   2. node_modules/safe-chain-test does not exist,
#   3. the output contains Safe Chain's block message.
set -euo pipefail

# Printed by Safe Chain when it stops an install (Safe Chain 1.5.30,
# packages/safe-chain/src/environment/userInteraction.js).
BLOCK_MESSAGE='Safe-chain: Exiting without installing malicious packages.'
TEST_PACKAGE='safe-chain-test'

base_dir="${RUNNER_TEMP:?RUNNER_TEMP must be set}"
work_dir="$(mktemp -d "$base_dir/safe-chain-block-test.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT
cd "$work_dir"

# A package.json here keeps npm from treating a parent folder as the project.
printf '{"private":true}\n' > package.json

# --ignore-scripts: if the block ever fails, the package's scripts still do not run.
status=0
output="$(npm install "$TEST_PACKAGE" --no-save --ignore-scripts 2>&1)" || status=$?
printf '%s\n' "$output"

failed=0
if [ "$status" -eq 0 ]; then
  echo "FAIL: npm exited 0; expected a non-zero exit."
  failed=1
fi
if [ -e "node_modules/$TEST_PACKAGE" ] || [ -L "node_modules/$TEST_PACKAGE" ]; then
  echo "FAIL: node_modules/$TEST_PACKAGE exists; the package was installed."
  failed=1
fi
if ! grep -qF -- "$BLOCK_MESSAGE" <<<"$output"; then
  echo "FAIL: the output does not contain \"$BLOCK_MESSAGE\"."
  failed=1
fi

if [ "$failed" -ne 0 ]; then
  echo "::error::Safe Chain did not block $TEST_PACKAGE. npm installs in this job are not protected."
  exit 1
fi

echo "OK: Safe Chain blocked $TEST_PACKAGE."
