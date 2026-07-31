#!/usr/bin/env python3
# build-ok: no existing script in scripts/ talks to a remote Docker container's
# tmux session over SSH (dogfooder_control.py/deploy_status.py operate on the
# local engine's HTTP API, not remote hosts) — genuinely new capability, not an
# extension point on an existing script.
"""Bootstrap/authenticate a named remote instance (vps + sshKey + container,
matching projectMan's own Settings.remoteInstances / RemoteInstanceDefinition
shape). Built for the Rockin-Robin specialist containers (GH #135/#136) but
generalized -- this is dogfooder functionality, not a one-off script, per the
owner's direction that it belongs alongside projectMan's other remote-instance
concepts rather than as a scratch tool.

The container's own bootstrap (tmux session "main" running /entrypoint.sh,
which runs `claude` and -- on first run or invalid credentials -- drops into
the interactive login flow) is the thing this script drives, via `tmux
send-keys`/`load-buffer`/`paste-buffer` over SSH + `docker exec`. It does NOT
spawn a second, competing `claude auth login` process.

Hard safety invariant, enforced structurally (see test file): an OAuth
authorization code is passed to the remote `tmux load-buffer -` call ONLY via
subprocess stdin (the `input=` kwarg) -- never as a command-line argument to
ssh/docker/tmux, which would otherwise leak into `ps`/`docker top` output on
the remote host.

Usage:
    python3 scripts/remote_instance_bootstrap.py capture-pane --vps root@1.2.3.4 \\
        --ssh-key ~/.ssh/k --container claude-specialist-seccomp
    python3 scripts/remote_instance_bootstrap.py send-code --vps root@1.2.3.4 \\
        --ssh-key ~/.ssh/k --container claude-specialist-seccomp   # reads code from stdin
    python3 scripts/remote_instance_bootstrap.py verify --vps root@1.2.3.4 \\
        --ssh-key ~/.ssh/k --container claude-specialist-seccomp --marker AUTH_OK
"""
import argparse
import subprocess
import sys
from dataclasses import dataclass


@dataclass
class Result:
    ok: bool
    message: str


def _ssh_prefix(vps, ssh_key):
    return ["ssh", "-i", ssh_key, "-o", "BatchMode=yes", vps]


# Only names carrying this prefix may be REMOVED by this script. This VPS hosts
# six long-running `expert-*` Rockin-Robin specialist containers with real work in
# them; a teardown helper that accepts an arbitrary name is one typo away from
# destroying them. The guard is structural and tested, not a convention someone has
# to remember (GH #164).
DISPOSABLE_PREFIX = "rr-accept-"

# Names that must never be removed by this script under any flag. Belt to the
# prefix rule's braces: the override for unusual disposable names must not become
# a way to delete a production one.
PROTECTED_PREFIXES = ("expert-", "claude-ssh", "cpe-", "wiarch-", "volmatrix-")


RUN_LABEL = "projectman.rr.run"


# Environment variable names that must never be baked into a container at creation
# time (GH #176 gap 5). Guidance is least-privilege with SHORT-LIVED, task-scoped
# credentials; a value passed here outlives the task, is visible in `docker inspect`
# to anyone on the host, and survives in the container's configuration. Credentials
# belong in a per-task delivery mechanism, not in the provisioning command.
CREDENTIAL_ENV_MARKERS = ("TOKEN", "SECRET", "PASSWORD", "API_KEY", "APIKEY", "CREDENTIAL", "_KEY", "SESSION_KEY")


def build_provision_argv(vps, ssh_key, container, image, workspace, run_id=None, network=False,
                         runtime=None, env=None):
    """Create a detached container with a host workspace mounted at /work.

    Deliberately runs `sleep infinity` and nothing else: a file-driven Rockin-Robin
    participant is a workspace plus a manifest, NOT a live agent session. Nothing
    in this path starts `claude`, so an acceptance run costs zero agent tokens —
    the standalone file-driven mode (GH #164) exists precisely so orchestration can
    be proven without paying for inference to prove it.
    """
    # Provenance stamped at creation: a name prefix is a convention, a label is
    # evidence that THIS run created the container. Teardown can then prove what it
    # is deleting rather than trusting a string — the precondition for ever letting
    # removal run unattended. It cannot be retrofitted onto existing containers,
    # which is why it goes in now rather than when automation arrives.
    label = f" --label {RUN_LABEL}={run_id}" if run_id else ""

    # Governance (owner requirement, 2026-07-29): a participant must not be able to
    # reach another's content or controls. Separate containers are necessary but not
    # sufficient — a container with every capability and a network is a weak
    # boundary. Defaults deny; a caller opts back in per participant.
    #
    # This matters for correctness, not just security: the round-robin's premise is
    # that a specialist reviews a peer's work INDEPENDENTLY. If one participant can
    # reach another's workspace or process space, that independence is fiction, which
    # is the same reasoning rockinRobinConfig.ts already applies when it refuses a
    # specialist and the mapper sharing a remote instance.
    #
    # ONLY this participant's own workspace is mounted. The mount is the boundary
    # that actually holds at runtime — mounting a parent directory would expose every
    # sibling's files inside this container no matter what validation claimed.
    hardening = " --cap-drop ALL --security-opt no-new-privileges"
    # A file-driven shell participant needs no network whatsoever. An agent-backed
    # one must reach the API, so the deny default is openable — deliberately, per
    # participant, rather than being on for everyone by default.
    if not network:
        hardening += " --network none"

    # GH #176 gap 4: plain containers are below current guidance for running
    # agent-GENERATED code — gVisor (runsc), Kata, or a microVM is the baseline. This
    # control plane cannot install a runtime, but it must be able to USE one the host
    # provides. Left unset by default rather than hardcoding `runc`, which would
    # override a host already configured to default to something stronger.
    runtime_flag = f" --runtime {runtime}" if runtime else ""

    # GH #176 gap 5: refuse to bake a credential in at creation time.
    env_flags = ""
    for k, v in (env or {}).items():
        upper = k.upper()
        if any(marker in upper for marker in CREDENTIAL_ENV_MARKERS):
            raise ValueError(
                f"refusing to bake credential-shaped env var {k!r} into {container!r}: it would "
                "outlive the task, be readable via `docker inspect` by anyone on the host, and "
                "persist in the container's configuration. Deliver short-lived, task-scoped "
                "credentials at dispatch time instead."
            )
        env_flags += f" -e {k}={v}"

    remote = (
        f"mkdir -p {workspace} && docker run -d --name {container}"
        f"{label}{hardening}{runtime_flag}{env_flags} --restart no -v {workspace}:/work -w /work {image} sleep infinity"
    )
    return _ssh_prefix(vps, ssh_key) + [remote]


def build_exists_argv(vps, ssh_key, container=None, run_id=None):
    """List containers by exact name, or every container belonging to one run.

    The name filter is anchored (^name$) because an unanchored `name=rr-accept-w1`
    also matches `rr-accept-w10` — reporting a container present that is not. The
    run_id form is what an inventory diff uses: snapshot a run's containers before
    and after teardown and assert the delta is exactly what was provisioned, so a
    wrong deletion is detectable rather than merely improbable.
    """
    if run_id:
        remote = f"docker ps -a --filter label={RUN_LABEL}={run_id} --format {{{{.Names}}}}"
    else:
        remote = f"docker ps -a --filter name=^{container}$ --format {{{{.Names}}}}"
    return _ssh_prefix(vps, ssh_key) + [remote]


def build_status_argv(vps, ssh_key, container):
    """Every readiness question about one instance, in ONE round trip.

    Written after the same questions got hand-rolled as ad-hoc ssh one-liners eight
    times in a single session — is the container there, is it running, is the CLI
    installed, is a session up, is it authenticated. Each answer cost its own remote
    round trip and none were reusable. That is no-noodle rule 1 failing in practice.

    Strictly READ-ONLY. This describes an instance; it never changes one. Instance
    CONTROL (provision, session start/stop, teardown) lives in this same control
    plane but behind separate verbs — and deliberately NOT in the orchestrator,
    which reads participant-written output and must therefore never hold docker or
    ssh authority.
    """
    probes = "; ".join([
        f'P=$(docker ps -a --filter name=^{container}$ --format {{{{.Names}}}})',
        '[ -n "$P" ] && echo PRESENT=yes || { echo PRESENT=no; exit 0; }',
        f'R=$(docker inspect -f {{{{.State.Running}}}} {container} 2>/dev/null)',
        '[ "$R" = "true" ] && echo RUNNING=yes || echo RUNNING=no',
        f'docker exec {container} sh -lc \'command -v claude >/dev/null && claude --version 2>/dev/null | head -1 | cut -d" " -f1 || echo none\' 2>/dev/null | sed "s/^/CLI=/" || echo CLI=none',
        f'docker exec {container} tmux ls 2>/dev/null | head -1 | cut -d: -f1 | sed "s/^/SESSION=/" || echo SESSION=none',
        f'docker exec {container} sh -lc \'test -f "${{CLAUDE_CONFIG_DIR:-$HOME/.claude}}/.credentials.json" && echo yes || echo no\' 2>/dev/null | sed "s/^/CREDS=/" || echo CREDS=no',
    ])
    return _ssh_prefix(vps, ssh_key) + [probes]


def parse_status(text):
    """Turn the probe output into a verdict plus NAMED blockers.

    The blockers matter more than the boolean. The six expert-* containers were
    found with a CLI installed and nothing else — no session, no credentials.
    Reporting that as merely "not ready" loses the diagnosis; naming both blockers
    is what tells you it was never bootstrapped rather than half-broken.
    """
    kv = {}
    for line in text.split("\n"):
        line = line.strip()
        if "=" in line:
            k, _, v = line.partition("=")
            kv[k.strip()] = v.strip()

    present = kv.get("PRESENT") == "yes"
    running = kv.get("RUNNING") == "yes"
    cli = kv.get("CLI", "none")
    session = kv.get("SESSION", "none")
    authed = kv.get("CREDS") == "yes"

    blockers = []
    if not present:
        blockers.append("container does not exist")
    else:
        if not running:
            blockers.append("container is not running")
        if cli in ("none", ""):
            blockers.append("no claude CLI installed")
        if session in ("none", ""):
            blockers.append("no session running")
        if not authed:
            blockers.append("not authenticated (no credentials file)")

    return {
        "present": present,
        "running": running,
        "cli": None if cli in ("none", "") else cli,
        "session": None if session in ("none", "") else session,
        "authed": authed,
        "ready": present and running and bool(blockers) is False,
        "blockers": blockers,
    }


def instance_status(vps, ssh_key, container, runner=subprocess.run, timeout=45):
    proc = runner(build_status_argv(vps, ssh_key, container), capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0 and not proc.stdout.strip():
        raise RuntimeError(f"status for {container} failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return parse_status(proc.stdout)


def build_remove_argv(vps, ssh_key, container):
    return _ssh_prefix(vps, ssh_key) + [f"docker rm -f {container}"]


def _assert_removable(container, allow_any_name):
    for p in PROTECTED_PREFIXES:
        if container.startswith(p):
            raise ValueError(
                f"refusing to remove protected container {container!r} (prefix {p!r}) — "
                "this guard is not overridable"
            )
    if not allow_any_name and not container.startswith(DISPOSABLE_PREFIX):
        raise ValueError(
            f"refusing to remove {container!r}: only containers named {DISPOSABLE_PREFIX}* are "
            "disposable. Pass allow_any_name=True only for a container you created for this run."
        )


def provision(vps, ssh_key, container, image, workspace, run_id=None, network=False, runner=subprocess.run, timeout=120):
    # run_id is threaded through deliberately: the label is the provenance the
    # teardown guard will eventually rely on, and a provision() that silently
    # dropped it would produce unlabelled containers that look correct until the
    # day an inventory diff needs them.
    argv = build_provision_argv(vps, ssh_key, container, image, workspace, run_id=run_id, network=network)
    proc = runner(argv, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"provision {container} failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout.strip()


def instance_exists(vps, ssh_key, container, runner=subprocess.run, timeout=30):
    argv = build_exists_argv(vps, ssh_key, container)
    proc = runner(argv, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"existence check for {container} failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return container in proc.stdout.split()


def remove_instance(vps, ssh_key, container, allow_any_name=False, runner=subprocess.run, timeout=60):
    """Remove a disposable instance. Refuses protected/unknown names BEFORE issuing
    any remote command, so a rejected call cannot have side effects."""
    _assert_removable(container, allow_any_name)
    argv = build_remove_argv(vps, ssh_key, container)
    proc = runner(argv, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"remove {container} failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return True


def verify_removed(vps, ssh_key, container, runner=subprocess.run, timeout=30):
    """True only when the host positively reports the name absent.

    An unreachable host raises rather than returning True: "I could not ask" must
    never be recorded as "confirmed removed", or a teardown that never happened
    gets certified in the run's own evidence document.
    """
    return not instance_exists(vps, ssh_key, container, runner=runner, timeout=timeout)


def build_capture_pane_argv(vps, ssh_key, container, session="main"):
    remote = f"docker exec {container} tmux capture-pane -t {session} -p"
    return _ssh_prefix(vps, ssh_key) + [remote]


def build_load_buffer_argv(vps, ssh_key, container):
    remote = f"docker exec -i {container} tmux load-buffer -"
    return _ssh_prefix(vps, ssh_key) + [remote]


def build_paste_and_enter_argv(vps, ssh_key, container, session="main"):
    remote = f"docker exec {container} tmux paste-buffer -t {session} && docker exec {container} tmux send-keys -t {session} Enter"
    return _ssh_prefix(vps, ssh_key) + [remote]


def capture_pane(vps, ssh_key, container, session="main", runner=subprocess.run, timeout=30):
    argv = build_capture_pane_argv(vps, ssh_key, container, session=session)
    proc = runner(argv, input=None, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"capture-pane failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout


def send_code(vps, ssh_key, container, code, session="main", runner=subprocess.run, timeout=30):
    """Loads `code` into a tmux paste buffer via stdin (never argv), pastes it
    into the target session, then sends Enter. Three remote round-trips,
    matching the three distinct operations tmux itself splits this into."""
    try:
        load_argv = build_load_buffer_argv(vps, ssh_key, container)
        proc = runner(load_argv, input=f"{code}\n", capture_output=True, text=True, timeout=timeout)
        if proc.returncode != 0:
            return Result(False, f"load-buffer failed: {proc.stderr.strip()}")

        paste_argv = build_paste_and_enter_argv(vps, ssh_key, container, session=session)
        proc = runner(paste_argv, input=None, capture_output=True, text=True, timeout=timeout)
        if proc.returncode != 0:
            return Result(False, f"paste/send-keys failed: {proc.stderr.strip()}")

        return Result(True, "code delivered")
    except subprocess.TimeoutExpired:
        return Result(False, "remote command timed out")


def verify_marker(vps, ssh_key, container, marker, session="main", runner=subprocess.run, timeout=30):
    try:
        pane = capture_pane(vps, ssh_key, container, session=session, runner=runner, timeout=timeout)
    except RuntimeError as exc:
        return Result(False, str(exc))
    if marker in pane:
        return Result(True, f"marker '{marker}' present")
    return Result(False, f"marker '{marker}' not found in pane")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["capture-pane", "send-code", "verify", "provision", "remove", "exists", "list-run", "status"])
    parser.add_argument("--vps", required=True)
    parser.add_argument("--ssh-key", required=True)
    parser.add_argument("--container", required=False, help="required for every action except list-run")
    parser.add_argument("--image", default="alpine:3", help="provision only")
    parser.add_argument("--workspace", help="provision only: host dir mounted at /work")
    parser.add_argument("--run-id", help="provenance label for provision / inventory filter for list-run")
    parser.add_argument("--session", default="main")
    parser.add_argument("--marker", help="required for 'verify'")
    args = parser.parse_args()

    lifecycle = {"provision", "remove", "exists", "list-run"}
    if args.action not in lifecycle and not args.container:
        print("--container is required for this action", file=sys.stderr)
        sys.exit(2)

    if args.action == "status":
        if not args.container:
            print("--container is required for status", file=sys.stderr)
            sys.exit(2)
        st = instance_status(args.vps, args.ssh_key, args.container)
        print(f"{args.container}: ready={st['ready']} present={st['present']} running={st['running']} "
              f"cli={st['cli'] or '-'} session={st['session'] or '-'} authed={st['authed']}")
        for b in st["blockers"]:
            print(f"  blocker: {b}")
        sys.exit(0 if st["ready"] else 1)
    elif args.action == "provision":
        if not args.container or not args.workspace:
            print("--container and --workspace are required for provision", file=sys.stderr)
            sys.exit(2)
        cid = provision(args.vps, args.ssh_key, args.container, args.image, args.workspace, run_id=args.run_id)
        print(f"PROVISIONED {args.container} {cid[:12]}")
        sys.exit(0)
    elif args.action == "remove":
        if not args.container:
            print("--container is required for remove", file=sys.stderr)
            sys.exit(2)
        try:
            remove_instance(args.vps, args.ssh_key, args.container)
        except ValueError as e:
            print(f"REFUSED {e}", file=sys.stderr)
            sys.exit(2)
        gone = verify_removed(args.vps, args.ssh_key, args.container)
        print(f"REMOVED {args.container} confirmed_absent={gone}")
        sys.exit(0 if gone else 1)
    elif args.action == "exists":
        present = instance_exists(args.vps, args.ssh_key, args.container)
        print(f"{args.container} present={present}")
        sys.exit(0 if present else 1)
    elif args.action == "list-run":
        if not args.run_id:
            print("--run-id is required for list-run", file=sys.stderr)
            sys.exit(2)
        proc = subprocess.run(build_exists_argv(args.vps, args.ssh_key, run_id=args.run_id),
                              capture_output=True, text=True, timeout=30)
        if proc.returncode != 0:
            print(f"list-run failed: {proc.stderr.strip()}", file=sys.stderr)
            sys.exit(3)
        for name in proc.stdout.split():
            print(name)
        sys.exit(0)
    elif args.action == "capture-pane":
        print(capture_pane(args.vps, args.ssh_key, args.container, session=args.session))
    elif args.action == "send-code":
        code = sys.stdin.readline().strip()
        if not code:
            print("no code read from stdin", file=sys.stderr)
            sys.exit(2)
        result = send_code(args.vps, args.ssh_key, args.container, code, session=args.session)
        print(result.message)
        sys.exit(0 if result.ok else 1)
    elif args.action == "verify":
        if not args.marker:
            print("--marker is required for verify", file=sys.stderr)
            sys.exit(2)
        result = verify_marker(args.vps, args.ssh_key, args.container, args.marker, session=args.session)
        print(result.message)
        sys.exit(0 if result.ok else 1)


if __name__ == "__main__":
    main()
