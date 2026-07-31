import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initSupervisor,
  decide,
  recordIntervention,
  assertInfrastructureOnly,
  type SupervisorState,
} from "../src/rockinRobinSupervisor.ts";

const TS = "2026-07-28T20:00:00.000Z";

function fresh(maxAttempts = 3): SupervisorState {
  return initSupervisor("seccomp", maxAttempts);
}

test("initSupervisor: starts with zero attempts and the given cap", () => {
  const s = fresh(3);
  assert.equal(s.participantId, "seccomp");
  assert.deepEqual(s.attempts, []);
  assert.equal(s.maxAttempts, 3);
});

test("decide: intervenes while under the attempt cap", () => {
  const s = fresh(2);
  const d = decide(s, "stuck", { kind: "restart_participant", participantId: "seccomp" });
  assert.equal(d.kind, "intervene");
  if (d.kind !== "intervene") throw new Error("expected intervene");
  assert.equal(d.attempt, 1);
});

test("decide: escalates to human once attempts are exhausted, never loops unbounded", () => {
  let s = fresh(2);
  s = recordIntervention(s, "stuck", { kind: "restart_participant", participantId: "seccomp" }, TS);
  s = recordIntervention(s, "failed_turn", { kind: "restart_participant", participantId: "seccomp" }, TS);
  const d = decide(s, "unacceptable_repeat", { kind: "restart_participant", participantId: "seccomp" });
  assert.equal(d.kind, "escalate_to_human");
  if (d.kind !== "escalate_to_human") throw new Error("expected escalate_to_human");
  assert.match(d.reason, /2\/2/);
});

test("recordIntervention: appends an audited record with attempt number, reason, action, timestamp", () => {
  let s = fresh(3);
  s = recordIntervention(s, "stuck", { kind: "grant_access", participantId: "seccomp", resource: "network egress" }, TS);
  assert.equal(s.attempts.length, 1);
  assert.deepEqual(s.attempts[0], {
    attempt: 1,
    reason: "stuck",
    action: { kind: "grant_access", participantId: "seccomp", resource: "network egress" },
    timestamp: TS,
  });
});

test("recordIntervention: refuses to record past the cap instead of silently over-attempting", () => {
  let s = fresh(1);
  s = recordIntervention(s, "stuck", { kind: "restart_participant", participantId: "seccomp" }, TS);
  assert.throws(
    () => recordIntervention(s, "stuck", { kind: "restart_participant", participantId: "seccomp" }, TS),
    /exhausted|cap|max/i,
  );
});

test("assertInfrastructureOnly: accepts the two documented infra actions", () => {
  assert.doesNotThrow(() => assertInfrastructureOnly({ kind: "restart_participant", participantId: "x" }));
  assert.doesNotThrow(() => assertInfrastructureOnly({ kind: "grant_access", participantId: "x", resource: "y" }));
});

test("assertInfrastructureOnly: rejects a content-shaped action even if constructed from untrusted input (independence guardrail)", () => {
  // Simulates a value arriving from JSON (e.g. an API body) rather than a
  // trusted TS call site, where the discriminated union can't protect us at
  // compile time -- this is the runtime backstop for guardrail #1 (the
  // intervenor must never touch mapping content).
  const untrusted = JSON.parse('{"kind":"contribute","text":"seccomp can enforce this"}');
  assert.throws(() => assertInfrastructureOnly(untrusted), /infrastructure-only|not an infrastructure action/i);
});

test("assertInfrastructureOnly: rejects a synthesize/vote-shaped action too", () => {
  assert.throws(() => assertInfrastructureOnly(JSON.parse('{"kind":"synthesize","candidate":"x"}')));
  assert.throws(() => assertInfrastructureOnly(JSON.parse('{"kind":"review","verdict":"confirm"}')));
});
