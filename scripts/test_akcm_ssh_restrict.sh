#!/usr/bin/env bash
# Plain, dependency-free assertions (no bats installed) -- matches this repo's existing
# "no test framework" convention (node:test, plain unittest) rather than adding a new one.
# Run: bash scripts/test_akcm_ssh_restrict.sh
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/akcm_ssh_restrict.sh"

failures=0
check() {
  local desc="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "  ok - $desc"
  else
    echo "  FAIL - $desc"
    echo "    expected: [$expected]"
    echo "    actual  : [$actual]"
    failures=$((failures + 1))
  fi
}

check "allowed container's own dispatch command passes" \
  "ok" \
  "$(akcm_validate_command expert-landlock 'docker exec -i -u isme -w /home/isme -e AKCM_MAX_TURNS=24 expert-landlock node /home/isme/sdk_runner_v2.js -')"

check "allowed container's grep/resolves command passes" \
  "ok" \
  "$(akcm_validate_command expert-landlock 'docker exec -u isme expert-landlock sh -lc "grep -ril foo /home/isme/.grounding-cache/"')"

check "allowed container's preflight probe command passes" \
  "ok" \
  "$(akcm_validate_command expert-landlock 'docker exec -u isme expert-landlock sh -lc "test -s ~/.claude/.credentials.json && echo yes || echo no"')"

check "a command targeting a DIFFERENT container is refused (it never mentions the allowed one)" \
  "refused: command does not reference expert-landlock" \
  "$(akcm_validate_command expert-landlock 'docker exec -i expert-cgroups node /home/isme/sdk_runner_v2.js -')"

check "a command naming both the allowed AND another container is refused, not allowed" \
  "refused: command references expert-cgroups, not this key's container (expert-landlock)" \
  "$(akcm_validate_command expert-landlock 'docker exec expert-landlock sh -c "docker exec expert-cgroups whoami"')"

check "empty command is refused" \
  "refused: no command supplied" \
  "$(akcm_validate_command expert-landlock "")"

check "a command mentioning no known container at all is refused" \
  "refused: command does not reference expert-landlock" \
  "$(akcm_validate_command expert-landlock 'rm -rf /')"

check "boundary-aware matching: expert-lsm does not match inside expert-lsm-extra" \
  "refused: command does not reference expert-lsm" \
  "$(akcm_validate_command expert-lsm 'docker exec expert-lsm-extra whoami')"

check "the mapper container is a recognized, allow-able target" \
  "ok" \
  "$(akcm_validate_command rr-accept-ssm-mapper 'docker exec -i rr-accept-ssm-mapper node /home/isme/sdk_runner_v2.js -')"

check_cli() {
  local desc="$1" expected="$2" container="$3" cmd="$4"
  local actual
  actual="$(SSH_ORIGINAL_COMMAND="$cmd" bash "$SCRIPT_DIR/akcm_ssh_restrict.sh" "$container" 2>&1)"
  check "$desc" "$expected" "$actual"
}

# Regression: the function-level checks above all pass by sourcing akcm_validate_command
# directly -- they never exercised the actual CLI entry point, which is where a real bug
# lived (set -e silently killed the script on the function's non-zero return before the
# refusal message could ever be printed to stderr). These invoke the real executable.
check_cli "CLI entry point: a refused command prints its reason, does not exit silently" \
  "refused: command references expert-cgroups, not this key's container (expert-landlock)" \
  "expert-landlock" 'docker exec expert-landlock sh -c "docker exec expert-cgroups whoami"'

check_cli "CLI entry point: no command supplied prints its own reason" \
  "refused: no command supplied" \
  "expert-landlock" ""

if [ "$failures" -gt 0 ]; then
  echo ""
  echo "$failures failure(s)"
  exit 1
fi
echo ""
echo "all checks passed"
