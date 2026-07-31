import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initRockinRobin,
  nextParticipant,
  tallyConsensus,
  advanceRockinRobin,
  isDone,
  DEFAULT_THRESHOLD,
  DEFAULT_MAX_ROUNDS,
  type Specialist,
  type RockinRobinState,
} from "../src/rockinRobin.ts";

const SPECIALISTS: Specialist[] = [
  { id: "seccomp", primitive: "seccomp-bpf" },
  { id: "landlock", primitive: "Landlock" },
  { id: "lsm", primitive: "LSM" },
];

function fresh(opts = {}): RockinRobinState {
  return initRockinRobin(SPECIALISTS, "factory", opts);
}

/** Drive every specialist through the current CONTRIBUTE phase. */
function contributeAll(state: RockinRobinState): RockinRobinState {
  let s = state;
  for (const spec of SPECIALISTS) {
    s = advanceRockinRobin(s, { kind: "contribute", text: `${spec.primitive} enforces X` });
  }
  return s;
}

/** Cast a REVIEW vote for each specialist with the given verdicts (in turn order). */
function reviewAll(state: RockinRobinState, verdicts: ("confirm" | "revise")[]): RockinRobinState {
  let s = state;
  for (const v of verdicts) {
    s = advanceRockinRobin(s, { kind: "review", verdict: v });
  }
  return s;
}

// --- init: invariants enforced up front -------------------------------------

test("initRockinRobin: sets defaults and starts at CONTRIBUTE round 1", () => {
  const s = fresh();
  assert.equal(s.phase, "CONTRIBUTE");
  assert.equal(s.round, 1);
  assert.equal(s.turnIndex, 0);
  assert.equal(s.threshold, DEFAULT_THRESHOLD);
  assert.equal(s.maxRounds, DEFAULT_MAX_ROUNDS);
  assert.equal(s.status, "in_progress");
});

test("initRockinRobin: rejects an empty specialist list", () => {
  assert.throws(() => initRockinRobin([], "factory"), /at least one primitive specialist/);
});

test("initRockinRobin: rejects a mapper that is also a specialist (independence)", () => {
  assert.throws(
    () => initRockinRobin(SPECIALISTS, "seccomp"),
    /cannot also be a specialist/,
  );
});

test("initRockinRobin: rejects duplicate specialist ids", () => {
  assert.throws(
    () => initRockinRobin([SPECIALISTS[0], SPECIALISTS[0]], "factory"),
    /unique/,
  );
});

test("initRockinRobin: threshold and maxRounds are clamped to >= 1", () => {
  const s = initRockinRobin(SPECIALISTS, "factory", { threshold: 0, maxRounds: -5 });
  assert.equal(s.threshold, 1);
  assert.equal(s.maxRounds, 1);
});

// --- turn order: specialists in order, then mapper, then specialists ---------

test("nextParticipant: walks specialists in order during CONTRIBUTE", () => {
  let s = fresh();
  assert.deepEqual(nextParticipant(s), { role: "specialist", id: "seccomp", phase: "CONTRIBUTE" });
  s = advanceRockinRobin(s, { kind: "contribute", text: "a" });
  assert.deepEqual(nextParticipant(s), { role: "specialist", id: "landlock", phase: "CONTRIBUTE" });
  s = advanceRockinRobin(s, { kind: "contribute", text: "b" });
  assert.deepEqual(nextParticipant(s), { role: "specialist", id: "lsm", phase: "CONTRIBUTE" });
});

test("nextParticipant: after all specialists contribute, it is the mapper's turn to SYNTHESIZE", () => {
  const s = contributeAll(fresh());
  assert.equal(s.phase, "SYNTHESIZE");
  assert.deepEqual(nextParticipant(s), { role: "mapper", id: "factory", phase: "SYNTHESIZE" });
});

test("nextParticipant: after SYNTHESIZE, specialists review in order", () => {
  let s = contributeAll(fresh());
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "AIS-01 -> seccomp-bpf" });
  assert.equal(s.phase, "REVIEW");
  assert.deepEqual(nextParticipant(s), { role: "specialist", id: "seccomp", phase: "REVIEW" });
  assert.equal(s.candidate, "AIS-01 -> seccomp-bpf");
});

test("nextParticipant: null once DONE", () => {
  let s = contributeAll(fresh());
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c" });
  s = reviewAll(s, ["confirm", "confirm", "confirm"]);
  assert.ok(isDone(s));
  assert.equal(nextParticipant(s), null);
});

// --- phase-mismatch guards --------------------------------------------------

test("advanceRockinRobin: rejects a synthesize turn during CONTRIBUTE", () => {
  assert.throws(
    () => advanceRockinRobin(fresh(), { kind: "synthesize", candidate: "x" }),
    /expected a "contribute" turn/,
  );
});

test("advanceRockinRobin: rejects a review turn during SYNTHESIZE", () => {
  const s = contributeAll(fresh());
  assert.throws(
    () => advanceRockinRobin(s, { kind: "review", verdict: "confirm" }),
    /expected a "synthesize" turn/,
  );
});

test("advanceRockinRobin: rejects advancing a finished item", () => {
  let s = contributeAll(fresh());
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c" });
  s = reviewAll(s, ["confirm", "confirm", "confirm"]);
  assert.throws(() => advanceRockinRobin(s, { kind: "contribute", text: "x" }), /finished item/);
});

// --- consensus tally --------------------------------------------------------

test("tallyConsensus: reaches consensus at threshold confirms", () => {
  const votes = [
    { specialistId: "a", verdict: "confirm" as const },
    { specialistId: "b", verdict: "confirm" as const },
    { specialistId: "c", verdict: "revise" as const },
  ];
  assert.deepEqual(tallyConsensus(votes, 2), { confirms: 2, revises: 1, reached: true });
});

test("tallyConsensus: below threshold does not reach", () => {
  const votes = [
    { specialistId: "a", verdict: "confirm" as const },
    { specialistId: "b", verdict: "revise" as const },
  ];
  assert.deepEqual(tallyConsensus(votes, 2), { confirms: 1, revises: 1, reached: false });
});

test("advanceRockinRobin: two confirms out of three reaches consensus and ends", () => {
  let s = contributeAll(fresh());
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c" });
  s = reviewAll(s, ["confirm", "revise", "confirm"]);
  assert.equal(s.phase, "DONE");
  assert.equal(s.status, "consensus");
  assert.equal(s.round, 1);
});

// --- independence invariant: votes attributed to the specialist whose turn it is ---

test("advanceRockinRobin: each vote is attributed to the reviewing specialist in turn order", () => {
  let s = contributeAll(fresh());
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c" });
  s = advanceRockinRobin(s, { kind: "review", verdict: "confirm", note: "seccomp ok" });
  s = advanceRockinRobin(s, { kind: "review", verdict: "revise", note: "landlock gap" });
  assert.deepEqual(s.votes, [
    { specialistId: "seccomp", verdict: "confirm", note: "seccomp ok" },
    { specialistId: "landlock", verdict: "revise", note: "landlock gap" },
  ]);
});

// --- bounded rounds ---------------------------------------------------------

test("advanceRockinRobin: no consensus starts a fresh round and clears per-round state", () => {
  let s = fresh();
  s = contributeAll(s);
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c1" });
  s = reviewAll(s, ["revise", "revise", "revise"]);
  assert.equal(s.phase, "CONTRIBUTE");
  assert.equal(s.round, 2);
  assert.deepEqual(s.votes, []);
  assert.deepEqual(s.contributions, {});
  assert.equal(s.candidate, null);
  assert.equal(s.status, "in_progress");
});

test("advanceRockinRobin: exhausts after maxRounds without consensus", () => {
  let s = fresh({ maxRounds: 2 });
  for (let round = 0; round < 2; round++) {
    s = contributeAll(s);
    s = advanceRockinRobin(s, { kind: "synthesize", candidate: `c${round}` });
    s = reviewAll(s, ["revise", "revise", "revise"]);
  }
  assert.equal(s.phase, "DONE");
  assert.equal(s.status, "exhausted");
  assert.equal(s.round, 2);
});

test("advanceRockinRobin: consensus in a later round still ends as consensus", () => {
  let s = fresh({ maxRounds: 3 });
  // Round 1: fails.
  s = contributeAll(s);
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c1" });
  s = reviewAll(s, ["revise", "revise", "revise"]);
  assert.equal(s.round, 2);
  // Round 2: passes.
  s = contributeAll(s);
  s = advanceRockinRobin(s, { kind: "synthesize", candidate: "c2" });
  s = reviewAll(s, ["confirm", "confirm", "revise"]);
  assert.equal(s.phase, "DONE");
  assert.equal(s.status, "consensus");
  assert.equal(s.round, 2);
});

// --- purity -----------------------------------------------------------------

test("advanceRockinRobin: does not mutate the input state", () => {
  const s0 = fresh();
  const s1 = advanceRockinRobin(s0, { kind: "contribute", text: "a" });
  assert.equal(s0.turnIndex, 0);
  assert.deepEqual(s0.contributions, {});
  assert.notEqual(s1, s0);
});


// rockin-robin#3 — these pin the CURRENT, INTENTIONAL behaviour so a future change is deliberate
// rather than accidental. They are not an endorsement: at 2-of-6 a panel majority can be overruled
// (ATF S-1: 4 confirm / 2 revise declared consensus with two sourced objections standing).
// Changing it is an AARM WG policy decision, not a refactor.
test("tallyConsensus: dissent is recorded but does NOT block — current intentional behaviour", () => {
  const votes = [
    { specialistId: "a", verdict: "confirm" as const },
    { specialistId: "b", verdict: "confirm" as const },
    { specialistId: "c", verdict: "revise" as const, note: "sourced objection" },
    { specialistId: "d", verdict: "revise" as const, note: "sourced objection" },
  ];
  const t = tallyConsensus(votes, 2);
  assert.equal(t.confirms, 2);
  assert.equal(t.revises, 2, "revises MUST stay visible in the tally even though they do not block");
  assert.equal(t.reached, true, "documents today's behaviour — see rockin-robin#3 before changing");
});
