import { test } from "node:test";
import assert from "node:assert/strict";

import { validateInstanceManifest, diffExecution, expectedSequence } from "../src/index.ts";
import {
  buildWorkerScript,
  workerManifest,
  orchestratorManifest,
  ACCEPTANCE_PLAN,
  parseExecutedLog,
} from "../scripts/rr_acceptance_lib.ts";

// The pure half of the acceptance run, tested without a remote host. The live run
// then exercises the same functions against the real VPS, so a green run cannot be
// green for a reason these tests don't cover.

test("every generated manifest passes core validation (2 inputs, 2 outputs, no path escapes)", () => {
  assert.deepEqual(validateInstanceManifest(workerManifest("rr-accept-worker-a", "/srv/rr/a")), []);
  assert.deepEqual(validateInstanceManifest(orchestratorManifest("rr-accept-orchestrator", "/srv/rr/o")), []);
});

test("the worker script starts no agent — token safety, enforced not promised", () => {
  const s = buildWorkerScript();
  assert.doesNotMatch(s, /claude/i, "a file-driven participant must never invoke an agent");
  assert.doesNotMatch(s, /curl|wget/i, "and must not reach the network at all");
});

test("the worker reads BOTH declared inputs and writes BOTH declared outputs", () => {
  const s = buildWorkerScript();
  for (const p of ["/work/in/task.json", "/work/in/control.json", "/work/out/finding.json", "/work/out/status.json"]) {
    assert.ok(s.includes(p), `worker must touch its declared path ${p}`);
  }
});

test("the worker honours the control channel — this is how the orchestrator changes behaviour", () => {
  const s = buildWorkerScript();
  assert.match(s, /activeWorkflow/, "the active workflow comes from control.json, not from a hardcoded default");
});

test("the worker records what it executed itself, rather than trusting the caller's account", () => {
  const s = buildWorkerScript();
  assert.ok(s.includes("/work/out/executed.log"), "the participant writes its own execution record");
  assert.match(s, /"instanceId"/, "and stamps which instance ran it");
});

test("an analyze pass asks for review; a review pass settles — the orchestrator's signal", () => {
  const s = buildWorkerScript();
  assert.match(s, /needs-review/, "analyze must emit the state the orchestrator switches on");
});

test("the plan exercises DIFFERENT orders, so a naive walker would fail the diff", () => {
  const analyzeOrder = ACCEPTANCE_PLAN.filter((p) => p.workflow === "analyze").map((p) => p.instanceId);
  const reviewOrder = ACCEPTANCE_PLAN.filter((p) => p.workflow === "review").map((p) => p.instanceId);
  assert.deepEqual(analyzeOrder, ["rr-accept-worker-a", "rr-accept-worker-b"]);
  assert.deepEqual(reviewOrder, ["rr-accept-worker-b", "rr-accept-worker-a"]);
  assert.notDeepEqual(analyzeOrder, reviewOrder, "the review order must invert the analyze order or order proves nothing");
});

test("parseExecutedLog reads the worker's own log format", () => {
  const rows = parseExecutedLog(
    '{"seq":0,"instanceId":"rr-accept-worker-a","workflow":"analyze","at":"2026-07-30T00:00:00Z"}\n' +
      '{"seq":1,"instanceId":"rr-accept-worker-b","workflow":"analyze","at":"2026-07-30T00:00:01Z"}\n\n',
  );
  assert.equal(rows.length, 2, "blank lines must not become records");
  assert.equal(rows[1].instanceId, "rr-accept-worker-b");
});

test("a log that matches the plan verifies, and a transposed one does not", () => {
  const good = ACCEPTANCE_PLAN.map((p, i) => ({ seq: i, instanceId: p.instanceId, workflow: p.workflow, inputsRead: [], outputsWritten: [], at: `t${i}` }));
  assert.equal(diffExecution(expectedSequence(ACCEPTANCE_PLAN), good).matches, true);

  const swapped = [good[0], good[1], good[3], good[2]].map((r, i) => ({ ...r, seq: i }));
  const d = diffExecution(expectedSequence(ACCEPTANCE_PLAN), swapped);
  assert.equal(d.matches, false, "swapping the two review passes must be caught — that IS the switch being tested");
});
