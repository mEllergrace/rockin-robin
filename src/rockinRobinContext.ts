// build-ok: greenfield context-channel primitive for Rockin-Robin (projectMan
// #135, sub-issue #137). Nothing existing computes what data crosses between
// a specialist and the mapper for a given turn — the engine would otherwise
// have to hand-assemble that per call site, risking an independence leak
// (e.g. a specialist seeing a peer's contribution before its own REVIEW
// vote). This is the single source of truth for that shape, pure and
// unit-testable like rockinRobin.ts itself.
/**
 * rockinRobinContext — computes exactly what context crosses to the acting
 * participant for one turn of a `RockinRobinState`, enforcing the
 * independence invariants structurally (by omission from the returned shape,
 * not by caller discipline):
 *
 *   - CONTRIBUTE: a specialist gets its own identity + the control text only.
 *     It never sees another specialist's contribution, even ones already
 *     given earlier in the same round — contributions are independent
 *     opinions, not a discussion thread.
 *   - SYNTHESIZE: the mapper gets every specialist's contribution for the
 *     round it's synthesizing. This is the only phase where multiple
 *     specialists' text is aggregated.
 *   - REVIEW: a specialist gets the mapper's candidate and ITS OWN prior
 *     contribution (for continuity — reviewing whether the candidate
 *     matches what it itself said), but never peers' contributions and
 *     never other specialists' votes cast so far this round (avoids herd
 *     bias before an independent vote).
 */
import { nextParticipant, type RockinRobinState } from "./rockinRobin.ts";

export interface ContributeContext {
  role: "specialist";
  phase: "CONTRIBUTE";
  specialistId: string;
  primitive: string;
  controlText: string;
  round: number;
}

export interface SynthesizeContribution {
  specialistId: string;
  primitive: string;
  text: string;
}

export interface SynthesizeContext {
  role: "mapper";
  phase: "SYNTHESIZE";
  mapperId: string;
  controlText: string;
  round: number;
  contributions: SynthesizeContribution[];
}

export interface ReviewContext {
  role: "specialist";
  phase: "REVIEW";
  specialistId: string;
  primitive: string;
  controlText: string;
  round: number;
  ownContribution: string;
  candidate: string;
}

export type TurnContext = ContributeContext | SynthesizeContext | ReviewContext;

/**
 * Build the context for whoever's turn it is, or null once the item is DONE.
 * `controlText` is the AICM control under consideration for this item — the
 * one piece of context every phase shares.
 */
export function buildTurnContext(state: RockinRobinState, controlText: string): TurnContext | null {
  const participant = nextParticipant(state);
  if (!participant) return null;

  if (participant.phase === "CONTRIBUTE") {
    const specialist = state.specialists.find((s) => s.id === participant.id);
    if (!specialist) throw new Error(`rockin-robin-context: unknown specialist "${participant.id}"`);
    return {
      role: "specialist",
      phase: "CONTRIBUTE",
      specialistId: specialist.id,
      primitive: specialist.primitive,
      controlText,
      round: state.round,
    };
  }

  if (participant.phase === "SYNTHESIZE") {
    return {
      role: "mapper",
      phase: "SYNTHESIZE",
      mapperId: state.mapperId,
      controlText,
      round: state.round,
      contributions: state.specialists.map((s) => ({
        specialistId: s.id,
        primitive: s.primitive,
        text: state.contributions[s.id] ?? "",
      })),
    };
  }

  // REVIEW
  const specialist = state.specialists.find((s) => s.id === participant.id);
  if (!specialist) throw new Error(`rockin-robin-context: unknown specialist "${participant.id}"`);
  return {
    role: "specialist",
    phase: "REVIEW",
    specialistId: specialist.id,
    primitive: specialist.primitive,
    controlText,
    round: state.round,
    ownContribution: state.contributions[specialist.id] ?? "",
    candidate: state.candidate ?? "",
  };
}
