import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadAuditLog, recordEvent, pendingAlerts } from "../src/rockinRobinAuditSink.ts";

// AICM LOG-03. The pure audit functions could already chain and classify; nothing PERSISTED
// them, so there was no continuous record and nothing to alert on — `ls /var/log` on the
// container host showed no agent-specific logs at all. This is the collector.
//
// src/ is otherwise pure logic with no fs. That is deliberate, so the IO lives here alone
// and the chain/alert logic stays independently testable.

function tmp(): string {
  return join(mkdtempSync(join(tmpdir(), "rr-audit-")), "audit.jsonl");
}

const EV = { at: "2026-07-30T00:00:00Z", kind: "dispatch" as const, actor: "w1", detail: "turn 1", severity: "info" as const };

test("a missing log file is an empty log, not an error — first run must just work", () => {
  const { entries, chain } = loadAuditLog(tmp());
  assert.equal(entries.length, 0);
  assert.equal(chain.intact, true);
});

test("recorded events persist across reload", () => {
  const p = tmp();
  recordEvent(p, EV);
  recordEvent(p, { ...EV, detail: "turn 2" });
  const { entries, chain } = loadAuditLog(p);
  assert.equal(entries.length, 2);
  assert.equal(chain.intact, true);
  assert.equal(entries[1].prevHash, entries[0].hash);
});

test("the on-disk format is one JSON object per line — greppable, appendable, diffable", () => {
  const p = tmp();
  recordEvent(p, EV);
  recordEvent(p, { ...EV, detail: "second" });
  const lines = readFileSync(p, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).detail, "second");
});

test("tampering with the file on disk is detected on load", () => {
  const p = tmp();
  recordEvent(p, { ...EV, detail: "the truth" });
  recordEvent(p, { ...EV, detail: "later" });
  const lines = readFileSync(p, "utf8").trim().split("\n");
  const first = JSON.parse(lines[0]);
  first.detail = "a comfortable fiction";
  writeFileSync(p, [JSON.stringify(first), lines[1]].join("\n") + "\n");
  const { chain } = loadAuditLog(p);
  assert.equal(chain.intact, false);
  assert.equal(chain.brokenAt, 0);
});

test("REFUSES to append onto a broken chain — otherwise new entries launder the tampering", () => {
  // The critical one. If appending were allowed, an edited record would be buried under
  // valid-looking entries and the break would scroll out of view.
  const p = tmp();
  recordEvent(p, { ...EV, detail: "original" });
  const line = JSON.parse(readFileSync(p, "utf8").trim());
  line.detail = "edited";
  writeFileSync(p, JSON.stringify(line) + "\n");
  assert.throws(() => recordEvent(p, { ...EV, detail: "new" }), /chain|tamper/i);
});

test("a truncated final line does not destroy the whole log", () => {
  // Power loss mid-write. Everything before the partial line is still evidence.
  const p = tmp();
  recordEvent(p, EV);
  recordEvent(p, { ...EV, detail: "second" });
  const raw = readFileSync(p, "utf8");
  writeFileSync(p, raw.slice(0, raw.length - 12));
  const { entries, truncated } = loadAuditLog(p);
  assert.equal(entries.length, 1, "the intact prefix must survive");
  assert.equal(truncated, true, "and truncation must be reported, not hidden");
});

test("pendingAlerts surfaces only what a human should see", () => {
  const p = tmp();
  recordEvent(p, EV);
  recordEvent(p, { ...EV, kind: "escalation", severity: "warn", detail: "needs a decision" });
  recordEvent(p, { ...EV, kind: "turn-complete" });
  recordEvent(p, { ...EV, kind: "reconciliation-failed", severity: "critical", detail: "nonce mismatch" });
  const alerts = pendingAlerts(p);
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts.map((a) => a.entry.kind), ["escalation", "reconciliation-failed"]);
});

test("a tampered log raises a tamper alert through pendingAlerts too", () => {
  const p = tmp();
  recordEvent(p, { ...EV, detail: "x" });
  recordEvent(p, { ...EV, detail: "y" });
  const lines = readFileSync(p, "utf8").trim().split("\n");
  const first = JSON.parse(lines[0]);
  first.detail = "edited";
  writeFileSync(p, [JSON.stringify(first), lines[1]].join("\n") + "\n");
  assert.ok(pendingAlerts(p).some((a) => /chain|tamper/i.test(a.reason)));
});

test("concurrent-ish appends do not interleave a partial record", () => {
  // Each record is written whole; a reader must never see half an entry.
  const p = tmp();
  for (let i = 0; i < 25; i++) recordEvent(p, { ...EV, detail: `turn ${i}` });
  const { entries, chain } = loadAuditLog(p);
  assert.equal(entries.length, 25);
  assert.equal(chain.intact, true);
  rmSync(p, { force: true });
});
