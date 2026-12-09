#!/usr/bin/env bash
# Fails the job unless Safe Chain blocks its own test package.
#
# Why: the Safe Chain installer can exit 0 even when its CI setup did not take
# effect, which would leave `npm ci` unprotected on a green build.
#
# Two checks, each in its own fresh folder:
#   named:      `npm install safe-chain-test`. The package is named on the
#               command line.
#   dependency: `npm install` with safe-chain-test listed in package.json.
#               Nothing is named on the command line, so the block has to come
#               from Safe Chain's download filter, the part `npm ci` relies on.
#
# A check passes only if all of these hold:
#   1. npm exits non-zero,
#   2. node_modules/safe-chain-test does not exist,
#   3. the output contains Safe Chain's block message
#      (dependency check: also the download filter's own line).
set -euo pipefail

# Printed by Safe Chain when it stops an install (Safe Chain 1.5.30,
# packages/safe-chain/src/environment/userInteraction.js).
BLOCK_MESSAGE='Safe-chain: Exiting without installing malicious packages.'
# Printed by the download filter when it refuses a download (Safe Chain 1.5.30,
# packages/safe-chain/src/registryProxy/registryProxy.js).
DOWNLOAD_BLOCK_PATTERN='blocked [0-9]+ malicious package downloads'
TEST_PACKAGE='safe-chain-test'

base_dir="${RUNNER_TEMP:?RUNNER_TEMP must be set}"
work_root="$(mktemp -d "$base_dir/safe-chain-block-test.XXXXXX")"
trap 'rm -rf "$work_root"' EXIT

failed=0

# run_check <name> <package.json content> <extra output pattern, or ''> [npm install args...]
run_check() {
  local name="$1" package_json="$2" extra_pattern="$3"
  shift 3

  # A package.json in the folder keeps npm from treating a parent folder as the project.
  mkdir "$work_root/$name"
  cd "$work_root/$name"
  printf '%s\n' "$package_json" > package.json

  echo "--- Check \"$name\": npm install $*"
  # --ignore-scripts: if the block ever fails, the package's scripts still do not run.
  local status=0 output
  output="$(npm install "$@" --no-save --ignore-scripts 2>&1)" || status=$?
  printf '%s\n' "$output"

  if [ "$status" -eq 0 ]; then
    echo "FAIL ($name): npm exited 0; expected a non-zero exit."
    failed=1
  fi
  if [ -e "node_modules/$TEST_PACKAGE" ] || [ -L "node_modules/$TEST_PACKAGE" ]; then
    echo "FAIL ($name): node_modules/$TEST_PACKAGE exists; the package was installed."
    failed=1
  fi
  if ! grep -qF -- "$BLOCK_MESSAGE" <<<"$output"; then
    echo "FAIL ($name): the output does not contain \"$BLOCK_MESSAGE\"."
    failed=1
  fi
  if [ -n "$extra_pattern" ] && ! grep -qE -- "$extra_pattern" <<<"$output"; then
    echo "FAIL ($name): the output does not match \"$extra_pattern\"."
    failed=1
  fi
}

run_check named '{"private":true}' '' "$TEST_PACKAGE"
run_check dependency "{\"private\":true,\"dependencies\":{\"$TEST_PACKAGE\":\"latest\"}}" "$DOWNLOAD_BLOCK_PATTERN"

if [ "$failed" -ne 0 ]; then
  echo "::error::Safe Chain did not block $TEST_PACKAGE. npm installs in this job are not protected."
  exit 1
fi

echo "OK: Safe Chain blocked $TEST_PACKAGE in both checks."
