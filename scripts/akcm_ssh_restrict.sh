#!/usr/bin/env bash
# build-ok: searched scripts/ for anything enforcing what a given SSH key may run remotely -- none exists; rr_specialist_access.ts only resolves which LOCAL key to use, it can't enforce anything server-side (GH #4).
#
# GH #4's remote-side half: an authorized_keys `command=` forced command normally pins ONE
# fixed string, but the real dispatch scripts send several DIFFERENT command shapes to the
# same container (a dispatch, a citation grep, three separate preflight probes -- see
# rr_akcm_round.ts's preflight() and rr_reanchor_citations.ts's resolves()). A single fixed
# forced command can't serve all of them. This wrapper is the alternative: install it once
# per container as that key's forced command, parameterized by container name, and it
# validates $SSH_ORIGINAL_COMMAND references ONLY that one container before running it --
# refusing anything that names a different container, so even a fully leaked key can never
# reach a specialist other than the one it was issued for.
#
# Install (see docs/PER_CONTAINER_ACCESS_SETUP.md for the full walkthrough): copy this file
# to the VPS, then in authorized_keys:
#   command="/usr/local/bin/akcm_ssh_restrict.sh expert-landlock",restrict,no-pty ssh-ed25519 AAAA... key-for-landlock-only
#
# `set -euo pipefail` deliberately lives INSIDE the CLI-entry-point guard below, not here at
# top level: this file is also sourced (by the test script, for akcm_validate_command) and a
# top-level `set -e` would leak into the SOURCING shell's own options, silently killing it on
# the first refused-command test case's non-zero return -- a real bug this file shipped with
# until a live end-to-end run (not just the sourced unit tests) surfaced it.

# Kept in sync with rr_specialist_access.ts's known container set by hand -- there is no
# single shared source both a bash script and a TypeScript module can import, and this list
# changes rarely enough that duplicating it here (with this comment pointing at the twin)
# beats inventing a shared-format config file for two callers.
AKCM_ALL_CONTAINERS=(
  expert-landlock expert-seccomp-bpf expert-cgroups expert-capabilities expert-lsm
  expert-kernel-lockdown rr-accept-ssm-mapper
)

# Validates that `cmd` references `allowed` and no OTHER known container. Prints "ok" or
# "refused: <reason>" on stdout; callers check the printed value, not just the exit code, so
# a refusal always carries its reason into the SSH client's own error output.
#
# Boundary-aware matching (not a bare substring check): container names share the "expert-"
# prefix and this must not let "expert-lsm" match inside a longer/different name.
akcm_validate_command() {
  local allowed="$1"
  local cmd="$2"

  if [ -z "$cmd" ]; then
    echo "refused: no command supplied"
    return 1
  fi
  if ! echo "$cmd" | grep -qE "(^|[^A-Za-z0-9_-])${allowed}([^A-Za-z0-9_-]|\$)"; then
    echo "refused: command does not reference ${allowed}"
    return 1
  fi
  local other
  for other in "${AKCM_ALL_CONTAINERS[@]}"; do
    if [ "$other" != "$allowed" ] && echo "$cmd" | grep -qE "(^|[^A-Za-z0-9_-])${other}([^A-Za-z0-9_-]|\$)"; then
      echo "refused: command references ${other}, not this key's container (${allowed})"
      return 1
    fi
  done
  echo "ok"
  return 0
}

# Only runs the CLI entry point when executed directly (as an SSH forced command) -- sourcing
# this file for its function, as the test script does, must never trigger a live exec.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  set -euo pipefail
  if [ "${1:-}" = "" ]; then
    echo "usage: akcm_ssh_restrict.sh <container-name>  (installed via authorized_keys command=, not run by hand)" >&2
    exit 2
  fi
  ALLOWED_CONTAINER="$1"
  CMD="${SSH_ORIGINAL_COMMAND:-}"
  # `|| true`: akcm_validate_command's own non-zero return (the refusal path) must not trip
  # `set -e` before the check below ever runs -- that would exit silently, printing nothing.
  RESULT="$(akcm_validate_command "$ALLOWED_CONTAINER" "$CMD" || true)"
  if [ "$RESULT" != "ok" ]; then
    echo "$RESULT" >&2
    exit 1
  fi
  exec bash -c "$CMD"
fi
