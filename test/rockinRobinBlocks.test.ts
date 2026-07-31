import { test } from "node:test";
import assert from "node:assert/strict";

import { validateBlock, validateComposition, type WorkflowBlock } from "../src/rockinRobinBlocks.ts";

// GH #175: the loops we already run — as prose in CLAUDE.md, as shell scripts, as an
// agent's memory of how a previous session did it — become declarative blocks that
// compose. The issue names the bar plainly: "If a block can be composed in a way that
// runs the verify step before the deploy step, the model is wrong."
//
// So ordering is not a comment in a description field. A block declares the hooks it
// REQUIRES and the hooks it SATISFIES, and the composition either resolves into a
// legal order or is refused.

function block(id: string, over: Partial<WorkflowBlock> = {}): WorkflowBlock {
  return {
    id,
    kind: "working",
    purpose: `test block ${id}`,
    inputs: [{ name: "in/task.json", from: "orchestrator" }, { name: "in/control.json", from: "orchestrator" }],
    outputs: [{ name: "out/result.json", hook: null }, { name: "out/status.json", hook: null }],
    loop: { until: "condition-met", endedBy: "condition" },
    escalation: { on: ["failed"], to: "orchestrator" },
    ...over,
  };
}

// --- single block validation ------------------------------------------------

test("a well-formed block validates", () => {
  assert.deepEqual(validateBlock(block("b1")), []);
});

test("a block must declare its kind — working and testing loops stop differently", () => {
  const b = block("b1");
  // @ts-expect-error deliberately invalid
  b.kind = "vibes";
  assert.match(validateBlock(b).join(" "), /kind/);
});

test("a block with no loop-end condition is refused — an unbounded loop is how token runaways start", () => {
  const b = block("b1");
  // @ts-expect-error deliberately invalid
  b.loop = {};
  assert.match(validateBlock(b).join(" "), /until|end/i);
});

test("a block whose loop is ended only by its own judgement is refused", () => {
  // The standing rule: the agent does not get to decide the loop is over. A block
  // may end on a condition or on the owner, never on its own say-so.
  const b = block("b1", { loop: { until: "looks-good", endedBy: "self" as never } });
  assert.match(validateBlock(b).join(" "), /endedBy|self/i);
});

test("a block must declare where escalation goes", () => {
  const b = block("b1");
  // @ts-expect-error deliberately invalid
  b.escalation = { on: ["failed"] };
  assert.match(validateBlock(b).join(" "), /escalat/i);
});

// --- composition: the part that must not be gettable wrong -------------------

test("a composition whose requires are all satisfied resolves to an order", () => {
  const deploy = block("deploy", { outputs: [{ name: "out/sha.json", hook: "deployed" }, { name: "out/status.json", hook: null }] });
  const verify = block("verify", { kind: "testing", requires: ["deployed"] });
  const c = validateComposition([verify, deploy]);
  assert.deepEqual(c.errors, []);
  assert.ok(c.order.indexOf("deploy") < c.order.indexOf("verify"), "deploy must be ordered before verify");
});

test("VERIFY BEFORE DEPLOY is impossible to express — the invariant #175 names", () => {
  // Declared in the wrong order on purpose. The resolver must still place deploy
  // first, because verify requires a hook only deploy satisfies. There is no
  // ordering of these two blocks in which verify runs first.
  const verify = block("verify", { kind: "testing", requires: ["deployed"] });
  const deploy = block("deploy", { outputs: [{ name: "out/sha.json", hook: "deployed" }, { name: "out/status.json", hook: null }] });
  for (const arrangement of [[verify, deploy], [deploy, verify]]) {
    const c = validateComposition(arrangement);
    assert.deepEqual(c.errors, []);
    assert.ok(c.order.indexOf("deploy") < c.order.indexOf("verify"), "declaration order must not change the result");
  }
});

test("a required hook nothing satisfies is refused, naming the hook", () => {
  const verify = block("verify", { kind: "testing", requires: ["deployed"] });
  const c = validateComposition([verify]);
  assert.match(c.errors.join(" "), /deployed/);
  assert.match(c.errors.join(" "), /nothing satisfies|unsatisfied/i);
});

test("a cycle is refused rather than deadlocking at run time", () => {
  const a = block("a", { requires: ["hb"], outputs: [{ name: "out/x.json", hook: "ha" }, { name: "out/status.json", hook: null }] });
  const b = block("b", { requires: ["ha"], outputs: [{ name: "out/y.json", hook: "hb" }, { name: "out/status.json", hook: null }] });
  const c = validateComposition([a, b]);
  assert.match(c.errors.join(" "), /cycle/i);
});

test("duplicate block ids are refused — a hook could not be attributed", () => {
  assert.match(validateComposition([block("dup"), block("dup")]).errors.join(" "), /duplicate/i);
});

test("two blocks satisfying the SAME hook is refused — ambiguous ordering", () => {
  const a = block("a", { outputs: [{ name: "out/x.json", hook: "ready" }, { name: "out/status.json", hook: null }] });
  const b = block("b", { outputs: [{ name: "out/y.json", hook: "ready" }, { name: "out/status.json", hook: null }] });
  assert.match(validateComposition([a, b]).errors.join(" "), /ready/);
});

test("a cross-instance hook resolves like any other — a block may satisfy another instance's requirement", () => {
  // The owner's "outputs to others such as to satisfy a hook of another team robin
  // instance". A hook is a name in a shared namespace; who produces it is irrelevant
  // to the block that waits on it.
  const producer = block("robin-a/map", { outputs: [{ name: "out/mapping.json", hook: "mapping-ready" }, { name: "out/status.json", hook: null }] });
  const consumer = block("robin-b/review", { kind: "testing", requires: ["mapping-ready"] });
  const c = validateComposition([consumer, producer]);
  assert.deepEqual(c.errors, []);
  assert.ok(c.order.indexOf("robin-a/map") < c.order.indexOf("robin-b/review"));
});

test("an independent block is not forced into a false ordering", () => {
  const c = validateComposition([block("solo-a"), block("solo-b")]);
  assert.deepEqual(c.errors, []);
  assert.equal(c.order.length, 2);
});
