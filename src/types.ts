/**
 * Local interface definitions, so this package depends on nothing.
 *
 * These were type-only imports from projectMan's core when Rockin-Robin lived
 * inside the dogfooder (GH #177). Declaring them here is the whole extraction: an
 * orchestrator that needs a *shape* rather than an *implementation* can be handed
 * one by any host, which is the same property that lets a shell script and a Claude
 * agent both be participants.
 */

/** Anything that can run a command and return its result. The host supplies it. */
export interface AsyncCommandRunner {
  run(cmd: string, args: string[], env?: Record<string, string>, opts?: { cwd?: string; timeoutMs?: number }): Promise<string>;
}

/** The escalation shape a host's human-decision surface consumes. */
export interface RockinRobinEscalatedState {
  projectId: string;
  controlId: string;
  reason: string;
  at: string;
}

/**
 * A credential the orchestrator may REFERENCE but never READ.
 *
 * The concept borrowed from Secretarius' keyless-access example: the agent knows a
 * secret's NAME, a launcher injects the value into the child process at exec time,
 * and the agent observes only the outcome. The value never crosses the
 * orchestrator's desk — which is what makes "the orchestrator holds no ssh key"
 * (GH #177) a structural property rather than a policy someone has to follow.
 *
 * Deliberately has no `value` field. Redaction that can be forgotten is not
 * redaction; the field simply does not exist.
 */
export interface SecretRef {
  /** The name under which a launcher can resolve the value. */
  name: string;
  /** What it is for, so a human reviewing a plan can tell without resolving it. */
  purpose: string;
}
