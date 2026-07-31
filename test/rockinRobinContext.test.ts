import { test } from "node:test";
import assert from "node:assert/strict";
import { initRockinRobin, advanceRockinRobin, type Specialist, type RockinRobinState } from "../src/rockinRobin.ts";
import { buildTurnContext } from "../src/rockinRobinContext.ts";

const SPECIALISTS: Specialist[] = [
  { id: "seccomp", primitive: "seccomp-bpf" },
  { id: "landlock", primitive: "Landlock" },
  { id: "lsm", primitive: "LSM" },
];

function fresh(): RockinRobinState {
  return initRockinRobin(SPECIALISTS, "factory");
}

const CONTROL = "IAM-19: Restrict agent access to tools/plugins per least privilege.";

test("CONTRIBUTE context: gives the acting specialist only its own identity + the control text, never other specialists' text", () => {
  const state = fresh();
  const ctx = buildTurnContext(state, CONTROL);
  assert.equal(ctx?.role, "specialist");
  assert.equal(ctx?.phase, "CONTRIBUTE");
  if (ctx?.phase !== "CONTRIBUTE") throw new Error("expected CONTRIBUTE");
  assert.equal(ctx.specialistId, "seccomp");
  assert.equal(ctx.primitive, "seccomp-bpf");
  assert.equal(ctx.controlText, CONTROL);
  assert.ok(!("contributions" in ctx), "CONTRIBUTE context must not carry any specialist's contribution text");
});

test("CONTRIBUTE context advances to the next specialist in turn order, still isolated", () => {
  let state = fresh();
  state = advanceRockinRobin(state, { kind: "contribute", text: "seccomp-bpf can filter syscalls" });
  const ctx = buildTurnContext(state, CONTROL);
  if (ctx?.phase !== "CONTRIBUTE") throw new Error("expected CONTRIBUTE");
  assert.equal(ctx.specialistId, "landlock");
  assert.ok(!("contributions" in ctx));
});

test("SYNTHESIZE context: mapper receives every specialist's contribution from this round", () => {
  let state = fresh();
  for (const spec of SPECIALISTS) {
    state = advanceRockinRobin(state, { kind: "contribute", text: `${spec.primitive} says X` });
  }
  const ctx = buildTurnContext(state, CONTROL);
  assert.equal(ctx?.role, "mapper");
  if (ctx?.phase !== "SYNTHESIZE") throw new Error("expected SYNTHESIZE");
  assert.equal(ctx.mapperId, "factory");
  assert.equal(ctx.contributions.length, 3);
  assert.deepEqual(
    ctx.contributions.map((c) => c.specialistId),
    ["seccomp", "landlock", "lsm"],
  );
  assert.equal(ctx.contributions[0].text, "seccomp-bpf says X");
});

test("REVIEW context: a specialist sees the candidate + its OWN prior contribution, but not peers' contributions or votes-so-far", () => {
  let state = fresh();
  for (const spec of SPECIALISTS) {
    state = advanceRockinRobin(state, { kind: "contribute", text: `${spec.primitive} verdict` });
  }
  state = advanceRockinRobin(state, { kind: "synthesize", candidate: "map control to seccomp-bpf" });
  // First reviewer (seccomp) — no votes cast yet.
  let ctx = buildTurnContext(state, CONTROL);
  if (ctx?.phase !== "REVIEW") throw new Error("expected REVIEW");
  assert.equal(ctx.specialistId, "seccomp");
  assert.equal(ctx.candidate, "map control to seccomp-bpf");
  assert.equal(ctx.ownContribution, "seccomp-bpf verdict");
  assert.ok(!("peerContributions" in ctx));
  assert.ok(!("votesSoFar" in ctx));

  // Advance to the second reviewer and confirm it still only sees ITS OWN contribution.
  state = advanceRockinRobin(state, { kind: "review", verdict: "confirm" });
  ctx = buildTurnContext(state, CONTROL);
  if (ctx?.phase !== "REVIEW") throw new Error("expected REVIEW");
  assert.equal(ctx.specialistId, "landlock");
  assert.equal(ctx.ownContribution, "Landlock verdict");
});

test("mapper is never handed as a reviewer context (independence: mapper cannot review its own synthesis)", () => {
  let state = fresh();
  for (const spec of SPECIALISTS) {
    state = advanceRockinRobin(state, { kind: "contribute", text: "x" });
  }
  state = advanceRockinRobin(state, { kind: "synthesize", candidate: "c" });
  const ctx = buildTurnContext(state, CONTROL);
  assert.notEqual(ctx?.role === "mapper" && ctx.phase === "REVIEW", true);
});

test("returns null once the item is DONE", () => {
  let state = fresh();
  for (const spec of SPECIALISTS) state = advanceRockinRobin(state, { kind: "contribute", text: "x" });
  state = advanceRockinRobin(state, { kind: "synthesize", candidate: "c" });
  for (const spec of SPECIALISTS) state = advanceRockinRobin(state, { kind: "review", verdict: "confirm" });
  assert.equal(state.phase, "DONE");
  assert.equal(buildTurnContext(state, CONTROL), null);
});
