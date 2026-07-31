import { test } from "node:test";
import assert from "node:assert/strict";

import {
  validateInstanceManifest,
  setActiveWorkflow,
  expectedSequence,
  diffExecution,
  nextWorkflowFromOutputs,
  classifyStatus,
  validateParticipantIsolation,
  reconcileExecution,
  issueNonce,
  authorizeTransition,
  assessIndependence,
  trackTurn,
  advanceExchange,
  type InstanceManifest,
  type ExecutionRecord,
} from "../src/rockinRobinWorkflow.ts";

// GH #164/#175. The owner's acceptance shape: three participants — one
// orchestrator, two workers — each declaring TWO inputs and TWO outputs per
// workflow, passes exchanged in different orders, and the orchestrator switching
// a worker's active workflow by writing to that worker's input. The point of this
// module is that "the logged workflows match the expected workflows" is a
// computed verdict, not a human reading a log and nodding.

function worker(id: string): InstanceManifest {
  return {
    id,
    role: "worker",
    root: `/srv/rr/${id}`,
    activeWorkflow: "analyze",
    workflows: [
      { name: "analyze", inputs: ["in/task.json", "in/control.json"], outputs: ["out/finding.json", "out/status.json"] },
      { name: "review", inputs: ["in/peer.json", "in/control.json"], outputs: ["out/verdict.json", "out/status.json"] },
    ],
  };
}

// --- manifest validation ----------------------------------------------------

test("a manifest with exactly two inputs and two outputs per workflow validates", () => {
  assert.deepEqual(validateInstanceManifest(worker("w1")), []);
});

test("a workflow with the wrong arity is refused, naming the workflow", () => {
  const m = worker("w1");
  m.workflows[0].inputs = ["in/only.json"];
  const errs = validateInstanceManifest(m);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /analyze/);
  assert.match(errs[0], /2 inputs/);
});

test("activeWorkflow must name a workflow that exists — a typo must not silently run nothing", () => {
  const m = worker("w1");
  m.activeWorkflow = "anaylze";
  const errs = validateInstanceManifest(m);
  assert.match(errs.join(" "), /anaylze/);
});

test("duplicate workflow names are refused (an ambiguous switch target is unrunnable)", () => {
  const m = worker("w1");
  m.workflows.push({ ...m.workflows[0] });
  assert.match(validateInstanceManifest(m).join(" "), /duplicate/i);
});

test("every declared path must stay inside the instance root — a manifest cannot reach the host", () => {
  const m = worker("w1");
  m.workflows[0].outputs[0] = "../../etc/cron.d/pwn";
  const errs = validateInstanceManifest(m);
  assert.match(errs.join(" "), /escape|outside|\.\./i);
});

// --- switching the active workflow -----------------------------------------

test("setActiveWorkflow returns a NEW manifest and leaves the original alone", () => {
  const before = worker("w1");
  const after = setActiveWorkflow(before, "review");
  assert.equal(after.activeWorkflow, "review");
  assert.equal(before.activeWorkflow, "analyze", "the input must not be mutated under the caller");
});

test("setActiveWorkflow refuses a workflow the instance does not declare", () => {
  assert.throws(() => setActiveWorkflow(worker("w1"), "nope"), /nope/);
});

// --- the orchestrator's decision -------------------------------------------

test("nextWorkflowFromOutputs switches a worker based on what it actually produced", () => {
  // This is the owner's "orchestrator reads from the outputs and changes their
  // behaviour by writing to the inputs": a finding that needs peer review moves
  // the OTHER worker to `review`.
  const decision = nextWorkflowFromOutputs("w2", { "out/status.json": { state: "needs-review" } }, worker("w2"));
  assert.equal(decision, "review");
});

test("nextWorkflowFromOutputs leaves a worker alone when its output asks for nothing", () => {
  assert.equal(nextWorkflowFromOutputs("w2", { "out/status.json": { state: "ok" } }, worker("w2")), null);
});

test("nextWorkflowFromOutputs never returns a workflow the instance cannot run", () => {
  const m = worker("w2");
  m.workflows = m.workflows.filter((w) => w.name !== "review");
  assert.equal(nextWorkflowFromOutputs("w2", { "out/status.json": { state: "needs-review" } }, m), null);
});

// --- expected vs actual: the proof ------------------------------------------

const PASSES = [
  { instanceId: "w1", workflow: "analyze" },
  { instanceId: "w2", workflow: "analyze" },
  { instanceId: "w2", workflow: "review" },
  { instanceId: "w1", workflow: "review" },
];

function rec(i: number, instanceId: string, workflow: string): ExecutionRecord {
  return { seq: i, instanceId, workflow, inputsRead: ["in/task.json", "in/control.json"], outputsWritten: ["out/finding.json", "out/status.json"], at: `2026-07-30T00:0${i}:00Z` };
}

test("an execution log matching the plan is reported as matching", () => {
  const actual = PASSES.map((p, i) => rec(i, p.instanceId, p.workflow));
  const d = diffExecution(expectedSequence(PASSES), actual);
  assert.equal(d.matches, true);
  assert.deepEqual(d.mismatches, []);
});

test("a workflow executed in the WRONG ORDER is caught — order is the thing being proven", () => {
  const swapped = [PASSES[1], PASSES[0], PASSES[2], PASSES[3]].map((p, i) => rec(i, p.instanceId, p.workflow));
  const d = diffExecution(expectedSequence(PASSES), swapped);
  assert.equal(d.matches, false);
  assert.equal(d.mismatches.length, 2, "both transposed positions are reported, not just the first");
  assert.match(d.mismatches[0], /position 0/);
});

test("a missing pass is caught rather than passing by prefix match", () => {
  const short = PASSES.slice(0, 3).map((p, i) => rec(i, p.instanceId, p.workflow));
  const d = diffExecution(expectedSequence(PASSES), short);
  assert.equal(d.matches, false);
  assert.match(d.mismatches.join(" "), /missing|expected 4/i);
});

test("an EXTRA unplanned pass is caught — a run that did more than it was asked is not a pass", () => {
  const extra = [...PASSES, { instanceId: "w1", workflow: "analyze" }].map((p, i) => rec(i, p.instanceId, p.workflow));
  const d = diffExecution(expectedSequence(PASSES), extra);
  assert.equal(d.matches, false);
  assert.match(d.mismatches.join(" "), /extra|unexpected/i);
});

test("the right workflow run by the WRONG INSTANCE is caught", () => {
  const wrong = PASSES.map((p, i) => rec(i, i === 2 ? "w1" : p.instanceId, p.workflow));
  const d = diffExecution(expectedSequence(PASSES), wrong);
  assert.equal(d.matches, false);
  assert.match(d.mismatches.join(" "), /w2/);
});

// --- the unhappy paths: what "working" actually requires -------------------
//
// Found by running a real agent against the contract (GH #164, 2026-07-29): a
// thinking participant reports things a shell worker never does. Two gaps:
//
//   1. A participant that FAILED, is BLOCKED, or needs a human is indistinguishable
//      from one with nothing to do — nextWorkflowFromOutputs returns null for all of
//      them, so the orchestrator does nothing and the process silently stalls. That
//      is the same dead-end class as GH #132 and GH #174.
//   2. The agent had an environment problem to report (MCP servers unauthorized)
//      that neither declared output could carry, so it went to stdout and would have
//      been lost.

test("a failed participant escalates — it must never read as 'nothing to do'", () => {
  const d = classifyStatus({ state: "failed", detail: "worktree missing" });
  assert.equal(d.disposition, "escalate");
  assert.match(d.reason, /failed/);
});

test("a blocked participant escalates rather than being silently re-driven", () => {
  assert.equal(classifyStatus({ state: "blocked", detail: "waiting on a lock" }).disposition, "escalate");
});

test("needs-human escalates to a human, distinctly from a failure", () => {
  const d = classifyStatus({ state: "needs-human", detail: "which primitive should win?" });
  assert.equal(d.disposition, "escalate");
  assert.equal(d.escalateTo, "human");
});

test("needs-review advances the round-robin; ok settles it", () => {
  assert.equal(classifyStatus({ state: "needs-review" }).disposition, "switch");
  assert.equal(classifyStatus({ state: "ok" }).disposition, "settle");
});

test("an UNKNOWN state escalates instead of being treated as success", () => {
  // A participant inventing a state it was never told about is exactly when an
  // orchestrator must stop, not guess. Defaulting to 'settle' here would let a
  // confused agent end a round-robin by accident.
  const d = classifyStatus({ state: "mostly-fine-ish" });
  assert.equal(d.disposition, "escalate");
  assert.match(d.reason, /unrecognised|unknown/i);
});

test("a missing status escalates — silence is not consent", () => {
  assert.equal(classifyStatus(undefined).disposition, "escalate");
});

test("out-of-band signals survive into the decision, so they cannot be lost", () => {
  const d = classifyStatus({ state: "ok", signals: ["2 MCP servers unauthorized"] });
  assert.deepEqual(d.signals, ["2 MCP servers unauthorized"]);
  assert.equal(d.disposition, "settle", "a signal reports a condition; it does not by itself change the flow");
});

test("signals on a failing status are carried too — the reason is often IN the signal", () => {
  const d = classifyStatus({ state: "failed", signals: ["disk full on /work"] });
  assert.equal(d.disposition, "escalate");
  assert.deepEqual(d.signals, ["disk full on /work"]);
});

test("nextWorkflowFromOutputs still refuses to switch a participant that failed", () => {
  const m = worker("w2");
  assert.equal(nextWorkflowFromOutputs("w2", { "out/status.json": { state: "failed" } }, m), null,
    "a failed participant must not be handed more work as though nothing happened");
});

// --- governance: participants must not be able to reach each other ---------
//
// Owner requirement (2026-07-29): lifecycle needs governance controls keeping
// processes in SEPARATE containers so one cannot reach another's content or
// controls. This is not only hygiene — the round-robin's integrity depends on it.
// If a specialist can read a peer's output before writing its own, "independent
// review" is fiction. rockinRobinConfig.ts already refuses a specialist and the
// mapper sharing a remote instance for exactly this reason; this is the same
// invariant one layer down, at the workspace.

test("distinct participants with distinct workspaces are accepted", () => {
  const errs = validateParticipantIsolation([
    { id: "w1", container: "c1", workspace: "/srv/rr/run1/w1" },
    { id: "w2", container: "c2", workspace: "/srv/rr/run1/w2" },
  ]);
  assert.deepEqual(errs, []);
});

test("two participants sharing one workspace is refused — each could read the other's outputs", () => {
  const errs = validateParticipantIsolation([
    { id: "w1", container: "c1", workspace: "/srv/rr/run1/shared" },
    { id: "w2", container: "c2", workspace: "/srv/rr/run1/shared" },
  ]);
  assert.match(errs.join(" "), /share|same workspace/i);
});

test("a workspace NESTED inside another is refused — the parent sees the child's files", () => {
  const errs = validateParticipantIsolation([
    { id: "parent", container: "c1", workspace: "/srv/rr/run1" },
    { id: "child", container: "c2", workspace: "/srv/rr/run1/w2" },
  ]);
  assert.match(errs.join(" "), /nested|contains|inside/i);
  assert.match(errs.join(" "), /parent/);
});

test("nesting is caught in EITHER declaration order", () => {
  const errs = validateParticipantIsolation([
    { id: "child", container: "c2", workspace: "/srv/rr/run1/w2" },
    { id: "parent", container: "c1", workspace: "/srv/rr/run1" },
  ]);
  assert.notDeepEqual(errs, [], "order of declaration must not decide whether isolation is enforced");
});

test("two participants sharing one CONTAINER is refused — same process space, same controls", () => {
  const errs = validateParticipantIsolation([
    { id: "w1", container: "shared", workspace: "/srv/rr/run1/w1" },
    { id: "w2", container: "shared", workspace: "/srv/rr/run1/w2" },
  ]);
  assert.match(errs.join(" "), /container/i);
});

test("a sibling path that merely shares a PREFIX is not nesting", () => {
  // /srv/rr/run1/w1 and /srv/rr/run1/w10 share a string prefix but neither
  // contains the other. A naive startsWith() check would wrongly refuse this.
  const errs = validateParticipantIsolation([
    { id: "w1", container: "c1", workspace: "/srv/rr/run1/w1" },
    { id: "w10", container: "c2", workspace: "/srv/rr/run1/w10" },
  ]);
  assert.deepEqual(errs, [], "prefix similarity is not containment");
});

test("duplicate participant ids are refused (the log could not attribute a pass)", () => {
  const errs = validateParticipantIsolation([
    { id: "w1", container: "c1", workspace: "/srv/rr/run1/a" },
    { id: "w1", container: "c2", workspace: "/srv/rr/run1/b" },
  ]);
  assert.match(errs.join(" "), /duplicate/i);
});

// --- GH #176 gaps 1 & 2: the audited party must not own the evidence -------
//
// Gap 1: participants append to a log inside their OWN workspace, and the verdict
// was computed from it. A participant can rewrite that file, so a MATCH proved the
// log agreed with the plan, not that execution did.
// Gap 2: `{"by": "worker-a"}` is self-asserted. Nothing binds an output to the
// participant that produced it, or to the dispatch that asked for it.
//
// Fix: the orchestrator keeps its own dispatch ledger (it already knows what it
// sent) and issues a nonce per dispatch that the participant must echo back. The
// participant's log becomes CORROBORATION, and disagreement is itself a finding.

test("reconcile: matching ledger and report with correct nonces verifies", () => {
  const ledger = [
    { seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" },
    { seq: 1, instanceId: "w2", workflow: "analyze", nonce: "n1", at: "t1" },
  ];
  const reported = [
    { seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0" },
    { seq: 1, instanceId: "w2", workflow: "analyze", nonce: "n1" },
  ];
  const r = reconcileExecution(ledger, reported);
  assert.equal(r.verified, true);
  assert.deepEqual(r.findings, []);
});

test("reconcile: a participant that reports a pass the orchestrator never dispatched is caught", () => {
  const ledger = [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" }];
  const reported = [
    { seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0" },
    { seq: 1, instanceId: "w1", workflow: "review", nonce: "invented" },
  ];
  const r = reconcileExecution(ledger, reported);
  assert.equal(r.verified, false);
  assert.match(r.findings.join(" "), /not dispatched|fabricat/i);
});

test("reconcile: a WRONG NONCE is caught — the defence against a rewritten log", () => {
  // A participant editing its log after the fact cannot produce the nonce the
  // orchestrator issued for a pass it never ran.
  const ledger = [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" }];
  const reported = [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "wrong" }];
  const r = reconcileExecution(ledger, reported);
  assert.equal(r.verified, false);
  assert.match(r.findings.join(" "), /nonce/i);
});

test("reconcile: a dispatch the orchestrator sent but no participant reported is caught", () => {
  const ledger = [
    { seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" },
    { seq: 1, instanceId: "w2", workflow: "analyze", nonce: "n1", at: "t1" },
  ];
  const r = reconcileExecution(ledger, [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0" }]);
  assert.equal(r.verified, false);
  assert.match(r.findings.join(" "), /no report|unreported/i);
});

test("reconcile: a participant claiming ANOTHER participant's pass is caught", () => {
  // Attribution attack: w2 reports the pass that was dispatched to w1, nonce and all.
  const ledger = [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" }];
  const reported = [{ seq: 0, instanceId: "w2", workflow: "analyze", nonce: "n0" }];
  const r = reconcileExecution(ledger, reported);
  assert.equal(r.verified, false);
  assert.match(r.findings.join(" "), /w2|attribut|instance/i);
});

test("reconcile: an empty report set against a non-empty ledger never reads as verified", () => {
  const ledger = [{ seq: 0, instanceId: "w1", workflow: "analyze", nonce: "n0", at: "t0" }];
  const r = reconcileExecution(ledger, []);
  assert.equal(r.verified, false, "silence must not verify");
});

test("issueNonce produces distinct values per dispatch", () => {
  const a = issueNonce("w1", 0);
  const b = issueNonce("w1", 1);
  const c = issueNonce("w2", 0);
  assert.notEqual(a, b, "same participant, different pass must differ");
  assert.notEqual(a, c, "same pass index, different participant must differ");
  assert.match(a, /^[a-f0-9]{16,}$/, "opaque, not guessable from the inputs");
});

// --- GH #176 gap 3: cross-participant influence needs authorization -------
//
// nextWorkflowFromOutputs let participant A's status decide which workflow
// participant B runs next, and `status.next` let A name it directly. That is an
// agent-to-agent influence channel routed through the orchestrator — the
// prompt-injection propagation path. Refusing undeclared workflows was a
// mitigation; it was not authorization. The PLAN must say which transitions are
// legal, and anything outside that set escalates instead of executing.

const POLICY = {
  allowedTransitions: [
    { from: "w1", to: "w2", workflow: "review" },
    { from: "w2", to: "w1", workflow: "review" },
  ],
};

test("a transition the plan declares is authorized", () => {
  const d = authorizeTransition(POLICY, "w1", "w2", "review");
  assert.equal(d.allowed, true);
});

test("a transition the plan does NOT declare is refused, not silently executed", () => {
  const d = authorizeTransition(POLICY, "w1", "w2", "analyze");
  assert.equal(d.allowed, false);
  assert.match(d.reason, /not declared|no rule/i);
});

test("a participant cannot influence one it has no declared relationship with", () => {
  const d = authorizeTransition(POLICY, "w1", "w3", "review");
  assert.equal(d.allowed, false);
  assert.match(d.reason, /w3/);
});

test("a participant cannot drive ITSELF into a new workflow — self-escalation is refused", () => {
  const d = authorizeTransition(POLICY, "w1", "w1", "review");
  assert.equal(d.allowed, false);
  assert.match(d.reason, /itself|self/i);
});

test("an empty policy denies everything — default-deny, not default-allow", () => {
  // The failure mode that matters: a plan that forgot to declare transitions must
  // block, not permit. A permissive default would silently restore the influence
  // channel this exists to close.
  const d = authorizeTransition({ allowedTransitions: [] }, "w1", "w2", "review");
  assert.equal(d.allowed, false);
});

test("a missing policy denies everything", () => {
  assert.equal(authorizeTransition(undefined, "w1", "w2", "review").allowed, false);
});

// --- GH #176 gap 6: a majority of correlated reviewers is not a majority ---
//
// tallyConsensus assumes specialists judge independently. Isolation now guarantees
// they cannot READ each other — it says nothing about whether they are independent
// PRINCIPALS. Same account, same model, same image and same scaffold produce
// correlated judgements, and 2-of-3 among correlated reviewers overstates its own
// confidence. The control is not to forbid it but to make the consensus record
// state what actually varied, so nobody reads it as stronger than it is.

test("reviewers differing in model and account are reported as independent", () => {
  const a = assessIndependence([
    { id: "w1", account: "acct-a", model: "m1", image: "img-1" },
    { id: "w2", account: "acct-b", model: "m2", image: "img-2" },
  ]);
  assert.equal(a.independent, true);
  assert.deepEqual(a.shared, []);
});

test("identical reviewers are flagged, naming every shared dimension", () => {
  const a = assessIndependence([
    { id: "w1", account: "acct-a", model: "m1", image: "img-1" },
    { id: "w2", account: "acct-a", model: "m1", image: "img-1" },
  ]);
  assert.equal(a.independent, false);
  assert.deepEqual(a.shared.sort(), ["account", "image", "model"]);
  assert.match(a.caveat, /correlated/i);
});

test("a partially shared configuration is still flagged — one shared axis is enough to correlate", () => {
  const a = assessIndependence([
    { id: "w1", account: "acct-a", model: "m1", image: "img-1" },
    { id: "w2", account: "acct-a", model: "m2", image: "img-2" },
  ]);
  assert.equal(a.independent, false);
  assert.deepEqual(a.shared, ["account"]);
});

test("a single reviewer is never independent — there is nothing to corroborate", () => {
  const a = assessIndependence([{ id: "w1", account: "a", model: "m", image: "i" }]);
  assert.equal(a.independent, false);
  assert.match(a.caveat, /single|one reviewer/i);
});

test("the caveat is always present, so a consensus record can never omit it", () => {
  const a = assessIndependence([
    { id: "w1", account: "a1", model: "m1", image: "i1" },
    { id: "w2", account: "a2", model: "m2", image: "i2" },
  ]);
  assert.ok(a.caveat.length > 0, "even an independent panel states what varied");
});

// --- the failure modes named as untested after the first agent run ---------
//
// Long turns needing a heartbeat, stalls, needs-human mid-turn, outright failure,
// and multi-turn exchange. The honest expectation was that some would break the
// contract; establishing which requires running them, not asserting it.

test("a heartbeat marks a participant live during a long turn", () => {
  const s = trackTurn({ startedAt: 1000, lastHeartbeatAt: 1500, now: 2000, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000 });
  assert.equal(s.state, "running");
  assert.equal(s.stalled, false);
});

test("a turn with no heartbeat past the timeout is STALLED, distinctly from failed", () => {
  // A stall is not a failure: the participant may be alive and wedged. Conflating
  // them sends the wrong intervention — you reap a stall, you diagnose a failure.
  const s = trackTurn({ startedAt: 1000, lastHeartbeatAt: 1100, now: 5000, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000 });
  assert.equal(s.state, "stalled");
  assert.match(s.reason, /heartbeat/i);
});

test("a long turn that keeps heartbeating is NOT killed for being slow", () => {
  // The failure this prevents: reaping a participant that is working correctly but
  // slowly, which is how a verify/reap cycle that never converges gets started.
  const s = trackTurn({ startedAt: 0, lastHeartbeatAt: 59_000, now: 59_500, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000 });
  assert.equal(s.state, "running", "liveness is heartbeat-based, not duration-based");
});

test("a turn exceeding its hard ceiling is timed out even while heartbeating", () => {
  // A participant can heartbeat forever. The ceiling is what stops an infinite turn
  // from becoming an infinite bill.
  const s = trackTurn({ startedAt: 0, lastHeartbeatAt: 61_000, now: 61_500, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000 });
  assert.equal(s.state, "timed-out");
  assert.match(s.reason, /ceiling|timeout/i);
});

test("needs-human mid-turn is surfaced immediately, not at the end of the turn", () => {
  const s = trackTurn({ startedAt: 0, lastHeartbeatAt: 100, now: 200, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000, reported: "needs-human" });
  assert.equal(s.state, "needs-human");
  assert.equal(s.escalateTo, "human");
});

test("a participant reporting failure mid-turn stops the turn rather than waiting for the ceiling", () => {
  const s = trackTurn({ startedAt: 0, lastHeartbeatAt: 100, now: 200, heartbeatTimeoutMs: 1000, turnTimeoutMs: 60000, reported: "failed" });
  assert.equal(s.state, "failed");
  assert.equal(s.escalateTo, "orchestrator");
});

test("multi-turn: a participant may continue and the exchange is bounded by maxTurns", () => {
  const first = advanceExchange({ turn: 1, maxTurns: 3, reported: "continue" });
  assert.equal(first.action, "continue");
  assert.equal(first.nextTurn, 2);

  const last = advanceExchange({ turn: 3, maxTurns: 3, reported: "continue" });
  assert.equal(last.action, "escalate", "an exchange that will not converge must not run forever");
  assert.match(last.reason, /maxTurns|exhaust/i);
});

test("multi-turn: a done report ends the exchange before the bound", () => {
  const d = advanceExchange({ turn: 2, maxTurns: 5, reported: "ok" });
  assert.equal(d.action, "settle");
});
