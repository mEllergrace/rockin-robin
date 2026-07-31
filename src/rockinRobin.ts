// build-ok: greenfield round-robin orchestration primitive (approved plan
// "Rockin-Robin — round-robin multi-agent mapping orchestration", projectMan
// #135). Nothing existing models a specialist/mapper consensus cycle — the queue
// dispatches single sessions. Not extendable into an existing script; this is the
// pure state machine that dispatchMode:"rockin-robin" will drive.
/**
 * rockinRobin — a pure, I/O-free state machine for round-robin multi-agent
 * mapping, in the same style as the queueRunner primitives (planTick,
 * classifySelfDeploy, reportOriginsForProject).
 *
 * Topology (owner's terminology): a set of **primitive specialists** — one agent
 * each expert in a single Linux kernel primitive (seccomp-bpf, Landlock, LSM,
 * cgroups, capabilities, lockdown), NOT experts in the mapping process — feed a
 * central **mapper** (Kurt's Security-Standards-Mapping factory) that synthesizes
 * their input into a candidate mapping. The same specialists then double as the
 * mapper's consensus reviewers, each judging only its own primitive.
 *
 * One state machine instance drives one mapping item (one AICM control) through
 * repeating rounds of three phases:
 *
 *   CONTRIBUTE  — each specialist takes a turn stating what its primitive can and
 *                 cannot enforce for the control under consideration.
 *   SYNTHESIZE  — the mapper produces one candidate control→primitive mapping from
 *                 the specialists' contributions.
 *   REVIEW      — each specialist votes confirm/revise on the candidate, judging
 *                 only its own primitive.
 *
 * Consensus (≥ `threshold` confirm votes, default 2 — the vision's "≥2
 * independent reviewers") ends the item. Otherwise a new round begins, bounded by
 * `maxRounds` (mirrors MAX_STUCK_RELAUNCHES = 3, a hard loop backstop) after which
 * the item ends unresolved. Independence invariants — the mapper never votes on
 * its own mapping, and a specialist reviews only its own primitive — are enforced
 * here, not left to the callers.
 *
 * This module is intentionally pure so it is fully unit-testable and account-
 * independent; the engine wires real specialist/mapper agents onto it later
 * (named-instances sub-issue under #135).
 */

/** A primitive specialist: an agent expert in exactly one Linux kernel primitive. */
export interface Specialist {
  /** Stable id for turn tracking / reporting (e.g. "seccomp"). */
  id: string;
  /** The kernel primitive this specialist owns (e.g. "seccomp-bpf"). */
  primitive: string;
}

/** The phases one mapping item cycles through, plus the terminal DONE. */
export type Phase = "CONTRIBUTE" | "SYNTHESIZE" | "REVIEW" | "DONE";

/** How a finished item resolved. */
export type RockinRobinStatus = "in_progress" | "consensus" | "exhausted";

/** A specialist's REVIEW vote on the mapper's candidate. */
export interface Vote {
  specialistId: string;
  verdict: "confirm" | "revise";
  note?: string;
}

/**
 * A single participant's turn output, discriminated by phase. `advanceRockinRobin`
 * validates that the kind matches the current phase and comes from the expected
 * participant, so a caller cannot, e.g., submit a mapper vote or let a specialist
 * review out of turn.
 */
export type Turn =
  | { kind: "contribute"; text: string }
  | { kind: "synthesize"; candidate: string }
  | { kind: "review"; verdict: "confirm" | "revise"; note?: string };

/** Whose turn it is, and in which phase — the caller dispatches the real agent for this. */
export interface Participant {
  role: "specialist" | "mapper";
  id: string;
  phase: Phase;
}

export interface RockinRobinState {
  /** Ordered primitive specialists — turn order within CONTRIBUTE/REVIEW. */
  specialists: Specialist[];
  /** The mapper (factory) id. Never a member of `specialists` (independence). */
  mapperId: string;
  phase: Phase;
  /** 1-based round counter. */
  round: number;
  /** Hard cap on rounds before the item ends unresolved. */
  maxRounds: number;
  /** Confirm votes required for consensus (default 2). */
  threshold: number;
  /** Index into `specialists` for whose turn it is during CONTRIBUTE/REVIEW. */
  turnIndex: number;
  /** This round's contributions, specialistId -> text. */
  contributions: Record<string, string>;
  /** The mapper's candidate for this round, or null before SYNTHESIZE. */
  candidate: string | null;
  /** This round's votes (one per specialist, max). */
  votes: Vote[];
  status: RockinRobinStatus;
}

export interface RockinRobinOptions {
  /** Confirm votes needed for consensus. Default 2. Clamped to ≥1. */
  threshold?: number;
  /** Round backstop. Default 3 (MAX_STUCK_RELAUNCHES). Clamped to ≥1. */
  maxRounds?: number;
}

/** Default consensus threshold — the vision's "≥2 independent reviewers". */
export const DEFAULT_THRESHOLD = 2;
/** Default round backstop — mirrors queueRunner's MAX_STUCK_RELAUNCHES. */
export const DEFAULT_MAX_ROUNDS = 3;

/**
 * Build the initial state for one mapping item. Throws on inputs that would break
 * an invariant: no specialists, or a mapper that is also a specialist (which would
 * let it review its own mapping). Pure.
 */
export function initRockinRobin(
  specialists: Specialist[],
  mapperId: string,
  opts: RockinRobinOptions = {},
): RockinRobinState {
  if (specialists.length === 0) {
    throw new Error("rockin-robin: at least one primitive specialist is required");
  }
  const ids = specialists.map((s) => s.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("rockin-robin: specialist ids must be unique");
  }
  if (ids.includes(mapperId)) {
    throw new Error(
      `rockin-robin: mapper "${mapperId}" cannot also be a specialist ` +
        "(the mapper must never review its own mapping)",
    );
  }
  const threshold = Math.max(1, opts.threshold ?? DEFAULT_THRESHOLD);
  const maxRounds = Math.max(1, opts.maxRounds ?? DEFAULT_MAX_ROUNDS);
  return {
    specialists: [...specialists],
    mapperId,
    phase: "CONTRIBUTE",
    round: 1,
    maxRounds,
    threshold,
    turnIndex: 0,
    contributions: {},
    candidate: null,
    votes: [],
    status: "in_progress",
  };
}

/**
 * Whose turn is it? Returns the participant the caller should dispatch, or null
 * when the item is DONE. Pure — derives purely from phase + turnIndex.
 */
export function nextParticipant(state: RockinRobinState): Participant | null {
  switch (state.phase) {
    case "CONTRIBUTE":
      return { role: "specialist", id: state.specialists[state.turnIndex].id, phase: "CONTRIBUTE" };
    case "SYNTHESIZE":
      return { role: "mapper", id: state.mapperId, phase: "SYNTHESIZE" };
    case "REVIEW":
      return { role: "specialist", id: state.specialists[state.turnIndex].id, phase: "REVIEW" };
    case "DONE":
      return null;
  }
}

/**
 * Count confirm/revise votes and decide whether consensus is reached. Pure.
 * `reached` is true when confirm votes meet or exceed the threshold.
 */
export function tallyConsensus(
  votes: Vote[],
  threshold: number,
): { confirms: number; revises: number; reached: boolean } {
  const confirms = votes.filter((v) => v.verdict === "confirm").length;
  const revises = votes.filter((v) => v.verdict === "revise").length;
  // NOTE (rockin-robin#3, 2026-07-30): `reached` deliberately ignores `revises` — a fixed floor of
  // `threshold` confirms carries, and dissent is recorded but not blocking. That is intentional and
  // pinned by three tests; it stops one holdout blocking a mapping forever.
  //
  // It does NOT scale to a six-reviewer panel: ATF S-1 returned 4 confirm / 2 revise and was
  // declared consensus while two SOURCED objections stood (a claim contradicted by its own pinned
  // source; a verification narrower than the anchor it supports). At 2-of-6, two thirds of a panel
  // can object and be overruled.
  //
  // Whether that should change is a POLICY question for AARM WG (working-group-notes.md item 2 —
  // "what counts as another AI system"), not something to alter unilaterally: it changes what
  // "consensus" means in every published mapping.
  return { confirms, revises, reached: confirms >= threshold };
}

/**
 * Advance the machine by one participant turn. Returns a NEW state (never mutates
 * the input). Throws if `turn.kind` does not match the current phase, keeping the
 * caller honest about which participant is acting.
 *
 * Phase transitions:
 *   CONTRIBUTE (each specialist) -> SYNTHESIZE (mapper) -> REVIEW (each specialist)
 *   -> tally: consensus => DONE/"consensus"; else next round from CONTRIBUTE, or
 *   DONE/"exhausted" once maxRounds is spent.
 */
export function advanceRockinRobin(state: RockinRobinState, turn: Turn): RockinRobinState {
  if (state.phase === "DONE") {
    throw new Error("rockin-robin: cannot advance a finished item");
  }
  const next: RockinRobinState = {
    ...state,
    specialists: [...state.specialists],
    contributions: { ...state.contributions },
    votes: [...state.votes],
  };

  if (state.phase === "CONTRIBUTE") {
    if (turn.kind !== "contribute") {
      throw new Error(`rockin-robin: expected a "contribute" turn in CONTRIBUTE, got "${turn.kind}"`);
    }
    const current = state.specialists[state.turnIndex];
    next.contributions[current.id] = turn.text;
    next.turnIndex = state.turnIndex + 1;
    if (next.turnIndex >= state.specialists.length) {
      next.phase = "SYNTHESIZE";
      next.turnIndex = 0;
    }
    return next;
  }

  if (state.phase === "SYNTHESIZE") {
    if (turn.kind !== "synthesize") {
      throw new Error(`rockin-robin: expected a "synthesize" turn in SYNTHESIZE, got "${turn.kind}"`);
    }
    next.candidate = turn.candidate;
    next.phase = "REVIEW";
    next.turnIndex = 0;
    return next;
  }

  // REVIEW
  if (turn.kind !== "review") {
    throw new Error(`rockin-robin: expected a "review" turn in REVIEW, got "${turn.kind}"`);
  }
  const reviewer = state.specialists[state.turnIndex];
  // Independence invariant: the vote is attributed to the specialist whose turn it
  // is — a specialist reviews only its own primitive, in order.
  next.votes.push({ specialistId: reviewer.id, verdict: turn.verdict, ...(turn.note ? { note: turn.note } : {}) });
  next.turnIndex = state.turnIndex + 1;

  if (next.turnIndex < state.specialists.length) {
    return next; // more specialists still to vote this round
  }

  // All specialists have voted — tally.
  const { reached } = tallyConsensus(next.votes, state.threshold);
  if (reached) {
    next.phase = "DONE";
    next.status = "consensus";
    return next;
  }
  if (state.round >= state.maxRounds) {
    next.phase = "DONE";
    next.status = "exhausted";
    return next;
  }
  // Next round: clear the per-round working set, keep specialists/mapper/config.
  next.round = state.round + 1;
  next.phase = "CONTRIBUTE";
  next.turnIndex = 0;
  next.contributions = {};
  next.candidate = null;
  next.votes = [];
  return next;
}

/** True once the item has resolved (consensus or exhausted). Pure convenience. */
export function isDone(state: RockinRobinState): boolean {
  return state.phase === "DONE";
}
