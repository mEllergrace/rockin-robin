// build-ok: greenfield orchestration tick tying together rockinRobin.ts
// (state machine), rockinRobinContext.ts (turn context), and
// rockinRobinSupervisor.ts (bounded intervention) -- the engine-integration
// piece explicitly missing from #137/#140 (each module existed in isolation
// with its own unit tests, but nothing called them together). No existing
// module does this; queueRunner.ts's tick pattern is the closest analogue
// (advance-by-one-tick, caller re-invokes) but operates on plan steps, not a
// Rockin-Robin item.
/**
 * rockinRobinOrchestrator — one dispatch tick for a Rockin-Robin item.
 *
 * Ties together:
 *   - rockinRobin.ts: whose turn it is, and how the state advances on success
 *   - rockinRobinContext.ts: what context that participant actually receives
 *   - rockinRobinSupervisor.ts: what happens when a turn fails (bounded
 *     intervention, then escalate to a human via the RockinRobinEscalatedState
 *     shape humanDecisions.ts's composeDecisions already understands)
 *
 * The actual remote dispatch (SSH into a specialist/mapper container and get
 * its real response) is injected as `executeTurn` -- this module has no
 * opinion on HOW a turn is executed, only on what happens with the result.
 * That's deliberate: it's fully testable with a fake executor today, and the
 * engine wires a real one on top once specialist auth + remote-instance
 * config (#136) is complete, without this module changing at all.
 */
import { nextParticipant, advanceRockinRobin, type RockinRobinState, type Turn } from "./rockinRobin.ts";
import { buildTurnContext, type TurnContext } from "./rockinRobinContext.ts";
import { decide, recordIntervention, type SupervisorState, type StuckReason, type InterventionAction } from "./rockinRobinSupervisor.ts";
import type { RockinRobinEscalatedState } from "./types.ts";
import type { AuditEntry } from "./rockinRobinAudit.ts";

/**
 * Optional audit sink (AICM LOG-03). Kept as a CALLBACK rather than a filesystem write so this
 * module stays pure and independently testable; the caller wires it to
 * `rockinRobinAuditSink.recordEvent`. Optional so every existing caller keeps working unchanged —
 * a tick with no sink behaves exactly as before.
 */
export type AuditHook = (event: Omit<AuditEntry, "seq" | "prevHash" | "hash">) => void;

export type TurnOutcome =
  | { ok: true; turn: Turn }
  | { ok: false; reason: StuckReason; proposedAction: InterventionAction };

export type ExecuteTurn = (context: TurnContext) => Promise<TurnOutcome>;

export interface TickResult {
  state: RockinRobinState;
  supervisor: SupervisorState;
  /** Present only when this tick's failure exhausted the intervention cap —
   * hand this straight to humanDecisions.ts's composeDecisions. */
  humanEscalation?: RockinRobinEscalatedState;
}

/**
 * Dispatch exactly one turn. Returns unchanged state (plus null escalation)
 * if the item is already DONE -- never dispatches a finished item.
 */
export async function tickRockinRobin(
  state: RockinRobinState,
  controlText: string,
  supervisor: SupervisorState,
  executeTurn: ExecuteTurn,
  timestamp: string,
  projectId?: string,
  onAudit?: AuditHook,
): Promise<TickResult> {
  const audit: AuditHook = onAudit ?? (() => {});
  const participant = nextParticipant(state);
  if (!participant) {
    return { state, supervisor };
  }

  const context = buildTurnContext(state, controlText);
  if (!context) {
    return { state, supervisor };
  }

  // Recorded BEFORE execution: a turn that hangs or crashes the process must still leave a
  // trace that it was issued. Logging only completions loses exactly the turns worth finding.
  audit({ at: timestamp, kind: "dispatch", actor: participant.id, severity: "info",
          detail: `dispatched turn to ${participant.id}` });

  const outcome = await executeTurn(context);

  if (outcome.ok) {
    audit({ at: timestamp, kind: "turn-complete", actor: participant.id, severity: "info",
            detail: `turn completed by ${participant.id}` });
    return { state: advanceRockinRobin(state, outcome.turn), supervisor };
  }

  const decision = decide(supervisor, outcome.reason, outcome.proposedAction);
  if (decision.kind === "intervene") {
    const nextSupervisor = recordIntervention(supervisor, outcome.reason, outcome.proposedAction, timestamp);
    audit({ at: timestamp, kind: "intervention", actor: supervisor.participantId, severity: "warn",
            detail: `stuck (${outcome.reason}); intervening with ${outcome.proposedAction.kind}, ` +
                    `attempt ${nextSupervisor.attempts.length} of ${supervisor.maxAttempts}` });
    return { state, supervisor: nextSupervisor };
  }

  // Exhausted -- escalate to the human, surfacing exactly the shape
  // humanDecisions.ts's composeDecisions expects. Do not record another
  // attempt: the cap is already spent.
  const lastAction = supervisor.attempts[supervisor.attempts.length - 1]?.action.kind;
  audit({ at: timestamp, kind: "escalation", actor: supervisor.participantId, severity: "critical",
          detail: `intervention cap spent (${supervisor.attempts.length}/${supervisor.maxAttempts}) ` +
                  `after ${outcome.reason} — handing to a human` });
  return {
    state,
    supervisor,
    humanEscalation: {
      projectId: projectId ?? "",
      participantId: supervisor.participantId,
      reason: outcome.reason,
      attempts: supervisor.attempts.length,
      maxAttempts: supervisor.maxAttempts,
      ...(lastAction ? { lastAction } : {}),
    },
  };
}
