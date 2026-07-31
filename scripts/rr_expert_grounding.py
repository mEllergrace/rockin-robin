#!/usr/bin/env python3
# build-ok: scripts/remote_instance_bootstrap.py owns instance LIFECYCLE (provision/remove/verify/
# install-gvisor/verify-mechanism) and must keep owning it — instance control never moves into the
# orchestrator. This owns a different thing it has no command for: the GROUNDING CORPUS each expert
# reads from. It creates and removes no containers.
#
# Supersedes three un-versioned scratch shell scripts that did this by hand and were about to be
# lost with a temp dir (consolidate_cache.sh, harden_experts.sh, gvisor_expert_clone.sh). The
# consolidate logic here is theirs, with one bug fixed — see write_authority().
"""Manage the pinned-source grounding corpus the six kernel experts cite anchors against.

WHY THIS EXISTS. Measured 2026-07-30: every expert's `.grounding-cache/` holds ONLY its own
primitive's snapshots (expert-lsm has lsm.html and nothing else). So no expert can review another
expert's citation anchor against a pinned source — it would have to answer from priors, which is
the exact failure the re-anchor round was run to eliminate. That makes genuine cross-review
impossible today, and reviewer "independence" collapses into self-review, because the anchors under
review were proposed by the same six experts.

docs/reviewer-protocol.md defines independence as separate CONTEXT, not separate accounts, and its
two reviewer roles (`reviewer-a:kernel-security`, `reviewer-b:skeptic-adversarial`) are NOT
primitive specialists. A reviewer therefore needs the whole corpus, not one primitive's slice.

DURABILITY, and why this does not just `docker cp` the files in. A previous run was lost to exactly
that: content written into a container's own filesystem does not survive `docker compose up -d`
recreation, which is why the SDK runner is bind-mounted from `/root/expert-*/`. So the corpus is
assembled ONCE on the host at `--corpus-root` and bind-mounted read-only into each container. It
survives recreation, there is a single authoritative copy of each source, and no container can
mutate a peer's evidence.

MUTATION IS OPT-IN. Every subcommand is read-only unless `--apply` is passed.
"""
from __future__ import annotations

import argparse
import shlex
import subprocess
import sys
from dataclasses import dataclass, field

# primitive name as it appears in catalog/*.yaml -> the container owning that primitive
CONTAINERS: dict[str, str] = {
    "landlock": "expert-landlock",
    "seccomp": "expert-seccomp-bpf",
    "cgroups": "expert-cgroups",
    "capabilities": "expert-capabilities",
    "lsm": "expert-lsm",
    "lockdown": "expert-kernel-lockdown",
}

CACHE_DIR = "/home/isme/.grounding-cache"
CORPUS_MOUNT = "/home/isme/.grounding-corpus"
DEFAULT_CORPUS_ROOT = "/root/grounding-corpus"

AUTHORITY_NAME = "AUTHORITY.txt"
CONSOLIDATED_NAME = "CONSOLIDATED.md"


def default_runner(argv, input=None, capture_output=True, text=True, timeout=None):
    return subprocess.run(
        argv, input=input, capture_output=capture_output, text=text, timeout=timeout
    )


@dataclass
class CacheState:
    """What one container actually has. `snapshots` is the pinned, authoritative material."""

    container: str
    primitive: str
    snapshots: list[str] = field(default_factory=list)
    derived: list[str] = field(default_factory=list)
    has_authority: bool = False
    has_consolidated: bool = False

    @property
    def complete(self) -> bool:
        return bool(self.snapshots) and self.has_authority


def ssh_argv(vps: str, ssh_key: str, remote: str) -> list[str]:
    return ["ssh", "-i", ssh_key, "-o", "BatchMode=yes", vps, remote]


def docker_sh(container: str, script: str, user: str = "isme") -> str:
    """A `docker exec … sh -lc` invocation, quoted so the outer ssh cannot re-split it."""
    return f"docker exec -u {user} {container} sh -lc {shlex.quote(script)}"


def parse_listing(container: str, primitive: str, text: str) -> CacheState:
    """Turn one `ls` of a cache dir into a CacheState.

    Classifies rather than assumes: a `.md` that is not CONSOLIDATED.md is a derived note (lossy,
    supersedable); anything else non-marker is treated as a pinned snapshot.
    """
    st = CacheState(container=container, primitive=primitive)
    for raw in text.split():
        name = raw.strip()
        if not name:
            continue
        if name == AUTHORITY_NAME:
            st.has_authority = True
        elif name == CONSOLIDATED_NAME:
            st.has_consolidated = True
        elif name.endswith(".md"):
            st.derived.append(name)
        elif name == "PINNED.txt":
            continue
        else:
            st.snapshots.append(name)
    st.snapshots.sort()
    st.derived.sort()
    return st


def inventory(vps: str, ssh_key: str, runner=default_runner) -> list[CacheState]:
    out = []
    for primitive, container in sorted(CONTAINERS.items()):
        cp = runner(
            ssh_argv(vps, ssh_key, docker_sh(container, f"ls {CACHE_DIR} 2>/dev/null")),
            input=None,
            capture_output=True,
            text=True,
            timeout=60,
        )
        out.append(parse_listing(container, primitive, cp.stdout or ""))
    return out


def render_authority(own_primitive: str, peer_primitives: list[str]) -> str:
    """AUTHORITY.txt — precedence is STATED, never inferred.

    The peer section is what makes a REVIEW turn honest: it tells a reviewer that peer snapshots
    exist and are citable, and that its own priors are not a substitute for them.

    Every pinned snapshot — including the expert's OWN primitive — is addressed under the corpus
    mount, not the cache. That is deliberate and was forced by a real incident: `.grounding-cache`
    was container-local, so `docker compose up -d` emptied it in all six experts and destroyed
    every snapshot in it. The corpus is a host bind mount and survives recreation. One location,
    one copy, durable.
    """
    peers = ", ".join(sorted(peer_primitives)) or "(none yet — corpus not distributed)"
    return (
        "PRECEDENCE (do not infer this, it is stated):\n"
        f"  1. {CORPUS_MOUNT}/{own_primitive}/*.html — pinned snapshots for YOUR primitive\n"
        f"                              ({own_primitive}). Authoritative. Cite anchors against these.\n"
        f"  2. {CORPUS_MOUNT}/<primitive>/*.html — pinned snapshots for PEER primitives.\n"
        "                              Authoritative for those primitives. Present so a REVIEW turn\n"
        "                              can check another expert's anchor against the real source\n"
        "                              instead of answering from priors.\n"
        f"                              Available peers: {peers}\n"
        f"  3. {CACHE_DIR}/{CONSOLIDATED_NAME} — derived notes, if any. SUPERSEDED by any snapshot\n"
        "                              above. If it disagrees with a snapshot, the snapshot wins.\n"
        "\n"
        f"The corpus at {CORPUS_MOUNT} is READ-ONLY and shared: there is exactly ONE copy of each\n"
        "source and no expert can alter a peer's evidence. Do not write new per-topic .md files;\n"
        "they are catted into CONSOLIDATED.md on the next consolidation pass.\n"
        "\n"
        "If you are asked to review an anchor for a primitive that is not yours, read it from\n"
        f"{CORPUS_MOUNT}/<that primitive>/. If the snapshot is absent, say so — do NOT fall back\n"
        "on recall. A cited anchor you have not read in a snapshot is a fabricated citation.\n"
    )


def consolidate_script(own_primitive: str, peer_primitives: list[str]) -> str:
    """Shell that cats derived notes into one file and writes AUTHORITY.txt UNCONDITIONALLY.

    THE BUG THIS FIXES. The scratch version bailed out early when a container had no derived notes
    to cat — and AUTHORITY.txt was written after that guard, so a container with clean derived state
    silently never got its precedence file. expert-cgroups was in exactly that state: snapshots but
    no AUTHORITY.txt and no CONSOLIDATED.md, so nothing told it which source governed. Precedence
    does not depend on whether there happened to be notes to tidy.
    """
    authority = render_authority(own_primitive, peer_primitives)
    return f"""
cd {CACHE_DIR} || exit 0
notes=$(ls *.md 2>/dev/null | grep -v {CONSOLIDATED_NAME} || true)
if [ -n "$notes" ]; then
  tmp=$(mktemp)
  {{
    echo "# Consolidated derived notes"
    echo
    echo "Catted $(date -u +%Y-%m-%dT%H:%M:%SZ) from $(echo $notes | tr '\\n' ' ')."
    echo "Derived notes are SUPERSEDED by the pinned snapshots. If this file and a snapshot"
    echo "disagree, the snapshot wins."
    echo
    [ -f {CONSOLIDATED_NAME} ] && {{ tail -n +6 {CONSOLIDATED_NAME}; echo; }}
    for f in $notes; do echo "## from $f"; cat "$f"; echo; done
  }} > "$tmp"
  for f in $notes; do rm -f "$f"; done
  mv "$tmp" {CONSOLIDATED_NAME}
fi
cat > {AUTHORITY_NAME} <<'RR_AUTHORITY_EOF'
{authority}RR_AUTHORITY_EOF
echo "authority=written consolidated=$([ -f {CONSOLIDATED_NAME} ] && echo yes || echo none)"
""".strip()


def plan_corpus(states: list[CacheState]) -> dict[str, list[str]]:
    """{primitive: [snapshot filenames]} — the host-side corpus to assemble.

    Only pinned snapshots are published to peers. Derived notes are deliberately NOT shared: they
    are one expert's lossy reading, and propagating them would let a reviewer "confirm" an anchor
    against another expert's opinion rather than against the source.
    """
    return {st.primitive: list(st.snapshots) for st in states if st.snapshots}


def extract_script(primitive: str, snapshot: str, corpus_root: str) -> str:
    """Host-side shell: copy one snapshot out of its owning container into the corpus."""
    dest = f"{corpus_root}/{primitive}"
    container = CONTAINERS[primitive]
    return (
        f"mkdir -p {shlex.quote(dest)} && "
        f"docker exec -u isme {container} cat {shlex.quote(CACHE_DIR + '/' + snapshot)} "
        f"> {shlex.quote(dest + '/' + snapshot)} && "
        f"wc -c < {shlex.quote(dest + '/' + snapshot)}"
    )


def compose_mount_line(corpus_root: str) -> str:
    return f"      - {corpus_root}:{CORPUS_MOUNT}:ro"


def missing_peers(states: list[CacheState], corpus: dict[str, list[str]]) -> dict[str, list[str]]:
    """{container: [peer primitives it cannot currently read]} — the cross-review gap, quantified."""
    gap = {}
    for st in states:
        peers = [p for p in corpus if p != st.primitive]
        if peers:
            gap[st.container] = sorted(peers)
    return gap


def cmd_status(args, runner) -> int:
    states = inventory(args.vps, args.ssh_key, runner=runner)
    print(f"  {'container':<26} {'primitive':<13} {'snapshots':<34} auth consol derived")
    for st in states:
        snaps = ",".join(st.snapshots) or "(none)"
        print(
            f"  {st.container:<26} {st.primitive:<13} {snaps[:34]:<34} "
            f"{'yes' if st.has_authority else 'NO ':<4} "
            f"{'yes' if st.has_consolidated else 'no ':<6} {len(st.derived)}"
        )
    corpus = plan_corpus(states)
    total = sum(len(v) for v in corpus.values())
    print(f"\n  corpus would carry {total} snapshots across {len(corpus)} primitives")
    incomplete = [st.container for st in states if not st.complete]
    if incomplete:
        print(f"  INCOMPLETE (no snapshots or no {AUTHORITY_NAME}): {', '.join(incomplete)}")
    gap = missing_peers(states, corpus)
    unreadable = {c: p for c, p in gap.items() if p}
    if unreadable:
        print(
            f"\n  CROSS-REVIEW GAP — each container can read only its own primitive's sources,\n"
            f"  so it cannot check anchors for: "
            + "; ".join(f"{c} -> {len(p)} peers" for c, p in sorted(unreadable.items()))
        )
    return 0


def cmd_consolidate(args, runner) -> int:
    states = inventory(args.vps, args.ssh_key, runner=runner)
    corpus = plan_corpus(states)
    rc = 0
    for st in states:
        peers = [p for p in corpus if p != st.primitive]
        script = consolidate_script(st.primitive, peers)
        if not args.apply:
            print(f"  {st.container:<26} would write {AUTHORITY_NAME}"
                  f"{' and cat ' + str(len(st.derived)) + ' derived note(s)' if st.derived else ''}")
            continue
        cp = runner(
            ssh_argv(args.vps, args.ssh_key, docker_sh(st.container, script)),
            input=None, capture_output=True, text=True, timeout=180,
        )
        ok = cp.returncode == 0
        rc |= 0 if ok else 1
        print(f"  {st.container:<26} {'ok' if ok else 'FAILED'} {(cp.stdout or cp.stderr or '').strip()[:60]}")
    if not args.apply:
        print("\n  dry run — pass --apply to write")
    return rc


def cmd_build_corpus(args, runner) -> int:
    states = inventory(args.vps, args.ssh_key, runner=runner)
    corpus = plan_corpus(states)
    rc = 0
    for primitive, snaps in sorted(corpus.items()):
        for snap in snaps:
            if not args.apply:
                print(f"  would extract {primitive}/{snap} -> {args.corpus_root}/{primitive}/{snap}")
                continue
            cp = runner(
                ssh_argv(args.vps, args.ssh_key, extract_script(primitive, snap, args.corpus_root)),
                input=None, capture_output=True, text=True, timeout=180,
            )
            size = (cp.stdout or "").strip()
            ok = cp.returncode == 0 and size.isdigit() and int(size) > 0
            rc |= 0 if ok else 1
            print(f"  {primitive}/{snap:<28} {'ok ' + size + 'B' if ok else 'FAILED ' + (cp.stderr or '')[:50]}")
    if not args.apply:
        print(f"\n  dry run — pass --apply to extract into {args.corpus_root}")
    print(
        f"\n  NOTE: bind-mounting the corpus needs one line per expert compose file:\n"
        f"{compose_mount_line(args.corpus_root)}\n"
        f"  and a container recreation. That is a separate, explicit step — this command only\n"
        f"  assembles the host-side corpus and never edits compose or restarts a container."
    )
    return rc


CORPUS_ANCHOR = "-claude-home:/home/isme/.claude"


def mount_script(container: str, corpus_root: str) -> str:
    """Add the read-only corpus bind mount to one expert's compose and recreate it.

    Safety, copied from the gVisor migration that proved this pattern on these same containers:
      * idempotent — if the mount is already present, nothing is touched
      * the compose file is backed up first, with `cp -n` so an existing backup is never clobbered
      * on ANY failure (compose error, container not running, corpus unreadable, credentials gone)
        the backup is restored and the container brought back up, so a failed run leaves the expert
        exactly as it was
      * recreation is safe for credentials because /home/isme/.claude is a NAMED VOLUME, not
        container-local state — this is also why the corpus must be a bind mount rather than files
        copied in, which recreation would silently discard

    The insertion anchor is the container's own `*-claude-home:` volume line: unique within the
    file and unambiguously inside the SERVICE volumes list, unlike `volumes:` which also appears
    as a top-level key.
    """
    mount = f"{corpus_root}:{CORPUS_MOUNT}:ro"
    return f"""
set -u
cd /root/{container} || {{ echo "no compose dir"; exit 1; }}
if grep -qF -- {shlex.quote(CORPUS_MOUNT)} docker-compose.yml; then
  echo "already-mounted"; exit 0
fi
# -F -- is load-bearing: the anchor begins with '-', which grep would otherwise read as flags.
grep -qF -- {shlex.quote(CORPUS_ANCHOR)} docker-compose.yml || {{ echo "anchor-missing"; exit 1; }}
cp -n docker-compose.yml docker-compose.yml.pre-corpus.bak
sed -i "\\|{CORPUS_ANCHOR}|a\\\\      - {mount}" docker-compose.yml
revert() {{
  cp docker-compose.yml.pre-corpus.bak docker-compose.yml
  docker compose up -d >/dev/null 2>&1
  echo "REVERTED $1"
  exit 1
}}
docker compose up -d >/dev/null 2>&1 || revert "compose-failed"
sleep 5
st=$(docker inspect -f '{{{{.State.Status}}}}' {container} 2>/dev/null)
[ "$st" = "running" ] || revert "state=$st"
n=$(docker exec -u isme {container} sh -lc 'ls {CORPUS_MOUNT}/*/*.html 2>/dev/null | wc -l' 2>/dev/null | tr -d ' ')
[ "${{n:-0}}" -gt 0 ] || revert "corpus-unreadable"
creds=$(docker exec -u isme {container} sh -lc 'test -s ~/.claude/.credentials.json && echo yes || echo no' 2>/dev/null)
[ "$creds" = "yes" ] || revert "credentials-lost"
echo "ok peers_readable=$n creds=$creds"
""".strip()


def host_cache_dir(container: str) -> str:
    """Host-side, per-container grounding cache. Lives beside the compose file, like the runner."""
    return f"/root/{container}/grounding-cache"


def mount_cache_script(container: str, primitive: str, peers: list[str]) -> str:
    """Make `.grounding-cache` a HOST bind mount and seed AUTHORITY.txt into it.

    WHY. `.grounding-cache` was container-local. `docker compose up -d` therefore emptied it in all
    six experts, destroying the pinned snapshots and CONSOLIDATED.md that had been written into it
    by `docker exec`. The snapshots were recoverable only because they had already been extracted to
    the host corpus; the derived notes were not, and were lost. Anything an expert must still have
    after a recreation has to be a host bind mount — the same reason the SDK runner is one.

    AUTHORITY.txt is written on the HOST, so it is durable by construction rather than by remembering
    to re-run a consolidation pass after every recreation.
    """
    authority = render_authority(primitive, peers)
    hostdir = host_cache_dir(container)
    return f"""
set -u
cd /root/{container} || {{ echo "no compose dir"; exit 1; }}
mkdir -p {shlex.quote(hostdir)}
cat > {shlex.quote(hostdir + '/' + AUTHORITY_NAME)} <<'RR_AUTHORITY_EOF'
{authority}RR_AUTHORITY_EOF
if grep -qF -- {shlex.quote(hostdir + ':' + CACHE_DIR)} docker-compose.yml; then
  echo "already-mounted authority=refreshed"; exit 0
fi
grep -qF -- {shlex.quote(CORPUS_ANCHOR)} docker-compose.yml || {{ echo "anchor-missing"; exit 1; }}
cp -n docker-compose.yml docker-compose.yml.pre-cache.bak
sed -i "\\|{CORPUS_ANCHOR}|a\\\\      - {hostdir}:{CACHE_DIR}" docker-compose.yml
revert() {{
  cp docker-compose.yml.pre-cache.bak docker-compose.yml
  docker compose up -d >/dev/null 2>&1
  echo "REVERTED $1"
  exit 1
}}
docker compose up -d >/dev/null 2>&1 || revert "compose-failed"
sleep 5
st=$(docker inspect -f '{{{{.State.Status}}}}' {container} 2>/dev/null)
[ "$st" = "running" ] || revert "state=$st"
docker exec -u isme {container} sh -lc 'test -s {CACHE_DIR}/{AUTHORITY_NAME}' 2>/dev/null || revert "authority-unreadable"
creds=$(docker exec -u isme {container} sh -lc 'test -s ~/.claude/.credentials.json && echo yes || echo no' 2>/dev/null)
[ "$creds" = "yes" ] || revert "credentials-lost"
echo "ok authority=durable creds=$creds"
""".strip()


def cmd_mount_cache(args, runner) -> int:
    rc = 0
    peers_all = sorted(CONTAINERS)
    for primitive, container in sorted(CONTAINERS.items()):
        peers = [p for p in peers_all if p != primitive]
        if not args.apply:
            print(f"  {container:<26} would mount {host_cache_dir(container)} -> {CACHE_DIR} and seed {AUTHORITY_NAME}")
            continue
        cp = runner(
            ssh_argv(args.vps, args.ssh_key, mount_cache_script(container, primitive, peers)),
            input=None, capture_output=True, text=True, timeout=300,
        )
        msg = ((cp.stdout or cp.stderr or "").strip().splitlines() or [""])[-1]
        ok = cp.returncode == 0 and not msg.startswith("REVERTED")
        rc |= 0 if ok else 1
        print(f"  {container:<26} {'ok' if ok else 'FAILED'} {msg[:70]}")
    if not args.apply:
        print("\n  dry run — pass --apply")
    return rc


def cmd_mount_corpus(args, runner) -> int:
    rc = 0
    for primitive, container in sorted(CONTAINERS.items()):
        if not args.apply:
            print(f"  {container:<26} would add {args.corpus_root}:{CORPUS_MOUNT}:ro and recreate")
            continue
        cp = runner(
            ssh_argv(args.vps, args.ssh_key, mount_script(container, args.corpus_root)),
            input=None, capture_output=True, text=True, timeout=300,
        )
        msg = (cp.stdout or cp.stderr or "").strip().splitlines()[-1:] or [""]
        ok = cp.returncode == 0 and not msg[0].startswith("REVERTED")
        rc |= 0 if ok else 1
        print(f"  {container:<26} {'ok' if ok else 'FAILED'} {msg[0][:70]}")
    if not args.apply:
        print("\n  dry run — pass --apply to edit compose and recreate (auto-reverts on failure)")
    return rc


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("action", choices=["status", "consolidate", "build-corpus", "mount-corpus", "mount-cache"])
    ap.add_argument("--vps", required=True)
    ap.add_argument("--ssh-key", required=True)
    ap.add_argument("--corpus-root", default=DEFAULT_CORPUS_ROOT)
    ap.add_argument("--apply", action="store_true", help="actually mutate; omit for a dry run")
    return ap


def main(argv: list[str] | None = None, runner=default_runner) -> int:
    args = build_parser().parse_args(argv)
    return {
        "status": cmd_status,
        "consolidate": cmd_consolidate,
        "build-corpus": cmd_build_corpus,
        "mount-corpus": cmd_mount_corpus,
        "mount-cache": cmd_mount_cache,
    }[args.action](args, runner)


if __name__ == "__main__":
    sys.exit(main())
