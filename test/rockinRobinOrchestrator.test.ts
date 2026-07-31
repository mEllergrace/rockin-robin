import { test } from "node:test";
import assert from "node:assert/strict";
import { initRockinRobin, type Specialist, type RockinRobinState } from "../src/rockinRobin.ts";
import { initSupervisor } from "../src/rockinRobinSupervisor.ts";
import { tickRockinRobin } from "../src/rockinRobinOrchestrator.ts";

const SPECIALISTS: Specialist[] = [
  { id: "seccomp", primitive: "seccomp-bpf" },
  { id: "landlock", primitive: "Landlock" },
];

const CONTROL = "IAM-19: Restrict agent access to tools/plugins per least privilege.";
const TS = "2026-07-28T21:00:00.000Z";

function fresh(): RockinRobinState {
  return initRockinRobin(SPECIALISTS, "factory");
}

test("tickRockinRobin: a successful turn advances the state machine and leaves the supervisor untouched", async () => {
  const state = fresh();
  const supervisor = initSupervisor("seccomp", 3);
  const executeTurn = async () => ({ ok: true as const, turn: { kind: "contribute" as const, text: "seccomp-bpf can filter syscalls" } });

  const result = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS);

  assert.equal(result.state.contributions.seccomp, "seccomp-bpf can filter syscalls");
  assert.equal(result.state.turnIndex, 1);
  assert.deepEqual(result.supervisor.attempts, []);
  assert.equal(result.humanEscalation, undefined);
});

test("tickRockinRobin: a failed turn under the intervention cap records an intervention and leaves the rockin-robin state unchanged (retry expected next tick)", async () => {
  const state = fresh();
  const supervisor = initSupervisor("seccomp", 2);
  const executeTurn = async () => ({
    ok: false as const,
    reason: "failed_turn" as const,
    proposedAction: { kind: "restart_participant" as const, participantId: "seccomp" },
  });

  const result = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS);

  assert.deepEqual(result.state, state, "rockin-robin state does not advance on a failed turn");
  assert.equal(result.supervisor.attempts.length, 1);
  assert.equal(result.supervisor.attempts[0].reason, "failed_turn");
  assert.equal(result.humanEscalation, undefined, "still under the cap -- no human escalation yet");
});

test("tickRockinRobin: a failed turn that exhausts the intervention cap surfaces a RockinRobinEscalatedState (ties into humanDecisions.ts, GH #140)", async () => {
  const state = fresh();
  let supervisor = initSupervisor("seccomp", 1);
  const executeTurn = async () => ({
    ok: false as const,
    reason: "unacceptable_repeat" as const,
    proposedAction: { kind: "restart_participant" as const, participantId: "seccomp" },
  });

  // First tick spends the only attempt.
  const first = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS);
  supervisor = first.supervisor;
  assert.equal(supervisor.attempts.length, 1);
  assert.equal(first.humanEscalation, undefined);

  // Second tick: cap is exhausted -- must escalate, not intervene again.
  const second = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS, "work/kcm");
  assert.ok(second.humanEscalation);
  assert.equal(second.humanEscalation?.projectId, "work/kcm");
  assert.equal(second.humanEscalation?.participantId, "seccomp");
  assert.equal(second.humanEscalation?.reason, "unacceptable_repeat");
  assert.equal(second.humanEscalation?.attempts, 1);
  assert.equal(second.humanEscalation?.maxAttempts, 1);
  assert.equal(second.humanEscalation?.lastAction, "restart_participant");
  // The supervisor's own attempt count must not silently keep climbing past the cap.
  assert.equal(second.supervisor.attempts.length, 1);
});

test("tickRockinRobin: the mapper's SYNTHESIZE turn is dispatched with its own context, not a specialist's", async () => {
  let state = fresh();
  for (const spec of SPECIALISTS) {
    state.contributions[spec.id] = `${spec.primitive} verdict`;
  }
  state = { ...state, phase: "SYNTHESIZE", turnIndex: 0 };
  const supervisor = initSupervisor("factory", 3);
  let seenRole: string | undefined;
  const executeTurn = async (ctx: { role: string }) => {
    seenRole = ctx.role;
    return { ok: true as const, turn: { kind: "synthesize" as const, candidate: "map to seccomp-bpf" } };
  };

  const result = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS);
  assert.equal(seenRole, "mapper");
  assert.equal(result.state.candidate, "map to seccomp-bpf");
  assert.equal(result.state.phase, "REVIEW");
});

test("tickRockinRobin: a DONE state is a no-op (nothing to dispatch)", async () => {
  let state = fresh();
  state = { ...state, phase: "DONE", status: "consensus" };
  const supervisor = initSupervisor("seccomp", 3);
  let called = false;
  const executeTurn = async () => {
    called = true;
    return { ok: true as const, turn: { kind: "contribute" as const, text: "x" } };
  };

  const result = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS);
  assert.equal(called, false, "a finished item must never dispatch another turn");
  assert.deepEqual(result.state, state);
});

// ---- AICM LOG-03: the dispatch path must emit an audit trail --------------------------

test("audit: a dispatch is recorded BEFORE execution, so a turn that never returns still leaves a trace", async () => {
  const events: { kind: string; actor: string }[] = [];
  const state = fresh();
  const supervisor = initSupervisor("seccomp", 3);
  // Simulates a turn that hangs/crashes: it throws, so nothing after it runs.
  const executeTurn = async () => { throw new Error("process died mid-turn"); };

  await assert.rejects(() =>
    tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS, undefined,
      (e) => events.push({ kind: e.kind, actor: e.actor })));

  assert.deepEqual(events.map((e) => e.kind), ["dispatch"],
    "logging only completions would lose exactly the turns worth investigating");
});

test("audit: a successful turn records dispatch then turn-complete", async () => {
  const events: string[] = [];
  const executeTurn = async () => ({ ok: true as const, turn: { kind: "contribute" as const, text: "x" } });

  await tickRockinRobin(fresh(), CONTROL, initSupervisor("seccomp", 3), executeTurn, TS, undefined,
    (e) => events.push(e.kind));

  assert.deepEqual(events, ["dispatch", "turn-complete"]);
});

test("audit: exhausting the intervention cap records an escalation at critical severity", async () => {
  const events: { kind: string; severity: string }[] = [];
  const executeTurn = async () => ({
    ok: false as const, reason: "no-output" as const, proposedAction: { kind: "restart_participant" as const },
  });
  let supervisor = initSupervisor("seccomp", 1);
  const state = fresh();

  // First tick consumes the only attempt; the second exhausts the cap.
  const first = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS, undefined,
    (e) => events.push({ kind: e.kind, severity: e.severity }));
  supervisor = first.supervisor;
  const second = await tickRockinRobin(state, CONTROL, supervisor, executeTurn, TS, "work/akcm",
    (e) => events.push({ kind: e.kind, severity: e.severity }));

  assert.ok(second.humanEscalation, "precondition: the cap should be spent");
  const escalation = events.find((e) => e.kind === "escalation");
  assert.ok(escalation, `expected an escalation event, got ${JSON.stringify(events)}`);
  assert.equal(escalation.severity, "critical");
  assert.ok(events.some((e) => e.kind === "intervention"), "the retry itself must also be in the record");
});

test("audit: a tick with NO sink behaves exactly as before — the hook is optional", async () => {
  const executeTurn = async () => ({ ok: true as const, turn: { kind: "contribute" as const, text: "x" } });
  const result = await tickRockinRobin(fresh(), CONTROL, initSupervisor("seccomp", 3), executeTurn, TS);
  assert.equal(result.state.turnIndex, 1);
});
