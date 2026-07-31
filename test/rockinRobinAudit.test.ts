import { test } from "node:test";
import assert from "node:assert/strict";

import { appendAudit, verifyChain, classifyAlert, alertsFrom, type AuditEntry } from "../src/rockinRobinAudit.ts";

// AICM LOG-03 (Security Monitoring and Alerting) and LOG-10 (Audit Records Protection).
//
// The gap this closes, found by auditing the live estate 2026-07-30: per-run evidence
// documents existed, but nothing collected agent activity continuously and nothing
// alerted. `ls /var/log` on the container host showed no agent-specific logs at all. A
// system that can only tell you what happened when someone opens a document is not
// monitored.
//
// Hash-chaining is what makes the record tamper-EVIDENT rather than merely written down:
// altering an earlier entry breaks every hash after it, so a silent edit is detectable
// without needing write-protected storage.

function entry(over: Partial<AuditEntry> = {}): Omit<AuditEntry, "seq" | "prevHash" | "hash"> {
  return { at: "2026-07-30T00:00:00Z", kind: "turn-complete", actor: "w1", detail: "ok", severity: "info", ...over };
}

// --- the chain ---------------------------------------------------------------

test("the first entry chains from a genesis hash, not from nothing", () => {
  const log = appendAudit([], entry());
  assert.equal(log.length, 1);
  assert.equal(log[0].seq, 0);
  assert.ok(log[0].prevHash, "a genesis link must exist so entry 0 is itself covered");
  assert.ok(log[0].hash);
});

test("each entry chains to the previous one", () => {
  let log: AuditEntry[] = [];
  log = appendAudit(log, entry({ detail: "first" }));
  log = appendAudit(log, entry({ detail: "second" }));
  assert.equal(log[1].prevHash, log[0].hash);
  assert.equal(verifyChain(log).intact, true);
});

test("editing an earlier entry breaks the chain — the whole point", () => {
  let log: AuditEntry[] = [];
  log = appendAudit(log, entry({ detail: "the truth" }));
  log = appendAudit(log, entry({ detail: "later" }));
  const tampered = structuredClone(log);
  tampered[0].detail = "a comfortable fiction";
  const v = verifyChain(tampered);
  assert.equal(v.intact, false);
  assert.equal(v.brokenAt, 0, "the report must name WHERE the record diverges");
});

test("deleting an entry breaks the chain — removal is tampering too", () => {
  let log: AuditEntry[] = [];
  for (const d of ["a", "b", "c"]) log = appendAudit(log, entry({ detail: d }));
  const v = verifyChain([log[0], log[2]]);
  assert.equal(v.intact, false);
});

test("an empty log is intact — vacuously, and must not read as tampered", () => {
  assert.equal(verifyChain([]).intact, true);
});

// --- alerting: the half that makes it MONITORING ------------------------------

test("an escalation alerts — it is the signal a human is needed", () => {
  const a = classifyAlert(entry({ kind: "escalation", detail: "participant needs a human", severity: "warn" }));
  assert.equal(a.alert, true);
  assert.equal(a.wake, "human");
});

test("a refused authorization alerts — an agent tried to steer another", () => {
  // Not an error in the system; a signal that something attempted a transition the
  // plan did not permit. Precisely the event nobody wants discovered a week later.
  const a = classifyAlert(entry({ kind: "authorization-refused", detail: "w2 -> w1 undeclared", severity: "warn" }));
  assert.equal(a.alert, true);
});

test("a reconciliation failure alerts at the highest severity", () => {
  const a = classifyAlert(entry({ kind: "reconciliation-failed", detail: "nonce mismatch at seq 2", severity: "critical" }));
  assert.equal(a.alert, true);
  assert.equal(a.wake, "human");
  assert.match(a.reason, /evidence|reconcil/i);
});

test("routine turn completions do NOT alert — an alert that always fires is ignored", () => {
  assert.equal(classifyAlert(entry({ kind: "turn-complete", severity: "info" })).alert, false);
});

test("an unrecognised event kind alerts rather than being dropped", () => {
  // Same rule as classifyStatus: anything not positively understood escalates. A
  // monitoring system that silently ignores events it does not know is worse than none.
  const a = classifyAlert(entry({ kind: "something-new" as never, severity: "info" }));
  assert.equal(a.alert, true);
  assert.match(a.reason, /unrecognised|unknown/i);
});

test("alertsFrom returns only the entries a human should see, in order", () => {
  let log: AuditEntry[] = [];
  log = appendAudit(log, entry({ kind: "turn-complete" }));
  log = appendAudit(log, entry({ kind: "escalation", severity: "warn" }));
  log = appendAudit(log, entry({ kind: "turn-complete" }));
  log = appendAudit(log, entry({ kind: "reconciliation-failed", severity: "critical" }));
  const alerts = alertsFrom(log);
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts.map((a) => a.entry.kind), ["escalation", "reconciliation-failed"]);
});

test("a broken chain is itself an alert — tampering must not be silent", () => {
  let log: AuditEntry[] = [];
  log = appendAudit(log, entry({ detail: "x" }));
  log = appendAudit(log, entry({ detail: "y" }));
  const tampered = structuredClone(log);
  tampered[0].detail = "edited";
  const alerts = alertsFrom(tampered);
  assert.ok(alerts.some((a) => /chain|tamper/i.test(a.reason)), "a tampered record must raise its own alert");
});

test("an intervention is RECORDED but does not alert — the escalation is what wakes people", () => {
  // A supervisor retrying a stuck participant is normal operation. If every retry alerted,
  // the escalation that actually needs a human would be lost in the noise. It still has to be
  // in the record, because a pattern of retries is exactly what someone reads the log to find.
  const d = classifyAlert({ kind: "intervention", detail: "retry 1 of 3", severity: "info" });
  assert.equal(d.alert, false);
});
