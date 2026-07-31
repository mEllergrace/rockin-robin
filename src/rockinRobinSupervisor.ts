// build-ok: greenfield bounded intervention/supervisor primitive for
// Rockin-Robin (projectMan #135, sub-issue #140). Nothing existing models
// "a remote agent got stuck, intervene before escalating to a human" — the
// existing escalation chain (plans.ts's verificationAttempts/autoRetryStep,
// humanDecisions.ts's QueueEscalatedState/StepEscalatedState) escalates
// straight to a human on failure. This sits in front of that chain
// specifically for Rockin-Robin participants, per the owner's explicit
// guardrails (GH #140) — most importantly that intervention is
// infrastructure-only and must never touch mapping content or consensus.
/**
 * rockinRobinSupervisor — bounded, audited, infrastructure-only intervention
 * for a stuck Rockin-Robin participant (a specialist or the mapper), before
 * falling through to the existing human-escalation path.
 *
 * Guardrails from GH #140, enforced here:
 *   1. INDEPENDENCE IS SACRED — `InterventionAction` is a closed union of
 *      infrastructure actions only (restart, grant access). It cannot
 *      represent a "contribute"/"synthesize"/"review" turn (rockinRobin.ts's
 *      `Turn` type) even by construction. `assertInfrastructureOnly` is the
 *      runtime backstop for a value that arrives from untrusted input (e.g.
 *      a JSON API body) rather than a trusted TS call site.
 *   2. BOUNDED — `decide` escalates to the human once `maxAttempts` is
 *      spent, mirroring rockinRobin.ts's `maxRounds` backstop. There is no
 *      path back to "intervene" once exhausted.
 *   3. LOCAL + DETERMINISTIC REMOTES — this module is pure and I/O-free,
 *      same as rockinRobin.ts; the engine wires real restart/grant actions
 *      onto it later. No AI call happens inside this module.
 *   4. AUDITED — every recorded intervention carries reason, action, and a
 *      caller-supplied timestamp (never `Date.now()` inside a pure module).
 */

export type StuckReason = "stuck" | "unacceptable_repeat" | "failed_turn";

/** The only two things an intervenor is allowed to do — infrastructure, never content. */
export type InterventionAction =
  | { kind: "restart_participant"; participantId: string }
  | { kind: "grant_access"; participantId: string; resource: string };

export interface InterventionRecord {
  attempt: number;
  reason: StuckReason;
  action: InterventionAction;
  /** Caller-supplied ISO timestamp — this module never calls Date.now(). */
  timestamp: string;
}

export interface SupervisorState {
  /** The specialist or mapper id being supervised. */
  participantId: string;
  attempts: InterventionRecord[];
  maxAttempts: number;
}

export type SupervisorDecision =
  | { kind: "intervene"; action: InterventionAction; attempt: number }
  | { kind: "escalate_to_human"; reason: string };

const INFRA_ACTION_KINDS = new Set(["restart_participant", "grant_access"]);

/** Initial state for one supervised participant. Pure. */
export function initSupervisor(participantId: string, maxAttempts = 3): SupervisorState {
  return { participantId, attempts: [], maxAttempts: Math.max(1, maxAttempts) };
}

/**
 * Decide whether to intervene with `proposedAction` or escalate to the
 * human, based on attempts already spent. Does not mutate state — call
 * `recordIntervention` separately once the caller actually carries out the
 * intervention.
 */
export function decide(state: SupervisorState, reason: StuckReason, proposedAction: InterventionAction): SupervisorDecision {
  assertInfrastructureOnly(proposedAction);
  if (state.attempts.length >= state.maxAttempts) {
    return {
      kind: "escalate_to_human",
      reason: `intervention attempts exhausted (${state.attempts.length}/${state.maxAttempts}) after "${reason}"`,
    };
  }
  return { kind: "intervene", action: proposedAction, attempt: state.attempts.length + 1 };
}

/**
 * Record a carried-out intervention (the audit trail — guardrail #4).
 * Throws rather than silently over-attempting if the cap is already spent;
 * callers must check `decide` first.
 */
export function recordIntervention(
  state: SupervisorState,
  reason: StuckReason,
  action: InterventionAction,
  timestamp: string,
): SupervisorState {
  assertInfrastructureOnly(action);
  if (state.attempts.length >= state.maxAttempts) {
    throw new Error(
      `rockin-robin-supervisor: intervention cap exhausted (${state.attempts.length}/${state.maxAttempts}) — must escalate to human, not intervene again`,
    );
  }
  return {
    ...state,
    attempts: [...state.attempts, { attempt: state.attempts.length + 1, reason, action, timestamp }],
  };
}

/**
 * Runtime guardrail (#1): rejects anything that isn't a documented
 * infrastructure action, including a value shaped like a rockinRobin.ts
 * `Turn` (contribute/synthesize/review) — the concrete failure mode this
 * exists to catch if an intervention action is ever built from untrusted
 * input instead of a trusted TS call site.
 */
export function assertInfrastructureOnly(action: { kind?: unknown }): void {
  const kind = typeof action?.kind === "string" ? action.kind : undefined;
  if (!kind || !INFRA_ACTION_KINDS.has(kind)) {
    throw new Error(
      `rockin-robin-supervisor: "${String(action?.kind)}" is not an infrastructure-only action — ` +
        `intervention may only restart_participant or grant_access, never touch mapping content or consensus`,
    );
  }
}
