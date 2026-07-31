// build-ok: searched scripts/ (rr_aicm_round.ts, rr_aicm_batch.ts, rr_akcm_round.ts, rr_reanchor_citations.ts) -- each hardcodes its own shared AKCM_VPS/AKCM_SSH_KEY read, no shared per-container key resolver exists; extending one file wouldn't fix the other three (GH #4).
//
// GH #4: every AKCM dispatch script currently reaches the expert-* specialist containers via
// one shared VPS + one shared SSH key -- so whoever holds that key can docker-exec into ANY
// specialist, not just the one a given dispatch targets. That undermines the round-robin's own
// stated premise (rockinRobinOrchestrator.ts, remote_instance_bootstrap.py's
// build_provision_argv docstring): "a participant must not be able to reach another's content
// or controls ... if one participant can reach another's workspace or process space, that
// independence is fiction." Per-container hardening (--cap-drop, --network none, one workspace
// mount) already enforces that between specialists; this module is what lets a dispatcher
// enforce it too, for itself, one container at a time -- no dispatch script reads a shared
// "AKCM_SSH_KEY" fallback anymore once wired through here.
//
// Mechanism (VPS side, not yet applied -- see the GH issue): each container gets its own SSH
// keypair, restricted via an authorized_keys forced command
// (`command="docker exec -i ... <that one container> ...",restrict`) so even a leaked key can
// only ever reach the one container it was issued for. This module is the client-side half:
// resolving which key a given dispatch should use, and refusing to guess.

/** "expert-seccomp-bpf" -> "AKCM_SSH_KEY__EXPERT_SECCOMP_BPF" */
export function envVarNameFor(container: string): string {
  const upper = container.toUpperCase().replace(/-/g, "_");
  return `AKCM_SSH_KEY__${upper}`;
}

/**
 * Resolve the SSH key configured for exactly one container. Never falls back to a shared key
 * for any other container -- that fallback is the vulnerability this module exists to close.
 */
export function resolveSpecialistKey(container: string, env: Record<string, string | undefined> = process.env): string {
  const varName = envVarNameFor(container);
  const key = env[varName];
  if (!key) {
    throw new Error(
      `${varName} must be set to a dedicated SSH key for ${container} -- ` +
        `no shared fallback is read here (GH #4: a shared key reaches every specialist, not just this one).`,
    );
  }
  return key;
}
