// Tests for the AICM-control-keyed round driver's pure logic — prompts, parsing, vote mapping and
// the consensus tally. No dispatch: every one of these would otherwise cost real money to check,
// and the parsing bugs are exactly where money has been lost before (a strict regex once discarded
// a whole expert's correct output).

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  PILLARS,
  PRIMITIVES,
  buildReviewsJson,
  contributePrompt,
  parseNote,
  parseSources,
  parseSynthesis,
  parseVerdict,
  reviewPrompt,
  synthesizePrompt,
  tally,
  independenceNote,
  withIndependenceNote,
  type ControlIdentity,
  type Verdict,
} from "../scripts/rr_aicm_round.ts";

const SOURCES = `# AICM Source Register

## Controls by domain

### Universal Endpoint Management (14)

| Control ID | Title | Source |
| --- | --- | --- |
| \`UEM-10\` | Software Firewall | [AICM v1.0](https://example.invalid/a) |

### Logging and Monitoring (15)

| Control ID | Title | Source |
| --- | --- | --- |
| \`LOG-03\` | Security Monitoring and Alerting | [AICM v1.0](https://example.invalid/a) |
| \`DSP-24\` | Data Differentiation
`;

const C: ControlIdentity = { id: "UEM-10", domain: "Universal Endpoint Management", title: "Software Firewall" };

test("parses control identity with the domain taken from the heading", () => {
  const s = parseSources(SOURCES);
  assert.deepEqual(s.get("UEM-10"), C);
  assert.equal(s.get("LOG-03")?.domain, "Logging and Monitoring");
});

test("a truncated register row is skipped, not half-parsed", () => {
  // sources.md is currently truncated at DSP-24. Half-reading it would put a wrong title into an
  // entry, which is exactly what SCHEMA Invariant 8 exists to prevent.
  const s = parseSources(SOURCES);
  assert.equal(s.has("DSP-24"), false);
});

test("the table header row is not treated as a control", () => {
  assert.equal(parseSources(SOURCES).has("Control ID"), false);
});

test("every prompt is keyed to the AICM control, never an ATF requirement", () => {
  const facts = "kernel 6.12";
  for (const p of [contributePrompt(C, "landlock", facts), synthesizePrompt(C, { landlock: "x" }), reviewPrompt(C, "{}")]) {
    assert.match(p, /AICM control UEM-10/);
    assert.match(p, /Software Firewall/);
    assert.doesNotMatch(p, /ATF requirement/);
  }
});

test("prompts point experts at the shared corpus, not only their own primitive", () => {
  const p = contributePrompt(C, "lsm", "facts");
  assert.match(p, /\.grounding-corpus\/<primitive>\//);
  assert.match(p, /fabricated citation/);
});

test("prompts still forbid self-probing under gVisor", () => {
  assert.match(contributePrompt(C, "cgroups", "f"), /4\.19\.0-gvisor/);
});

test("the synthesize prompt asks for the multi-primitive shape with roles", () => {
  const p = synthesizePrompt(C, { landlock: "a", lsm: "b" });
  assert.match(p, /"primitives": \[/);
  assert.match(p, /"role": "primary" or "supporting"/);
  assert.match(p, /never a bare page URL/);
  for (const pillar of PILLARS) assert.ok(p.includes(pillar), pillar);
  for (const prim of PRIMITIVES) assert.ok(p.includes(prim), prim);
});

test("the synthesize prompt requires workflow even for a gap", () => {
  const p = synthesizePrompt(C, { landlock: "a" });
  assert.match(p, /"workflow" is REQUIRED even for a gap/);
  assert.match(p, /A gap is a first-class result/);
});

test("verdict parsing maps the schema vocabulary", () => {
  assert.equal(parseVerdict("VERDICT: concur\nNOTE: x"), "concur");
  assert.equal(parseVerdict("VERDICT: revise\nNOTE: x"), "revise");
  assert.equal(parseVerdict("VERDICT: dissent\nNOTE: x"), "dissent");
});

test("confirm is accepted as an alias for concur so an old-vocabulary answer is not discarded", () => {
  // rr_akcm_round.ts asks for confirm|revise; the schema requires concur|revise|dissent.
  assert.equal(parseVerdict("VERDICT: confirm\nNOTE: attacked the ABI claim, it held"), "concur");
});

test("an unparseable review is NO verdict, never a silent concur", () => {
  // Defaulting to concur is how an unreviewed mapping reaches consensus.
  assert.equal(parseVerdict("I think this looks fine overall"), null);
  assert.equal(parseVerdict("VERDICT: maybe"), null);
  assert.equal(parseVerdict(""), null);
});

test("verdict parsing tolerates leading whitespace and lowercase keys", () => {
  assert.equal(parseVerdict("   verdict:  Concur \nnote: fine"), "concur");
});

test("notes are extracted and collapsed", () => {
  assert.equal(parseNote("VERDICT: concur\nNOTE: attacked the\n  min_kernel claim"), "attacked the min_kernel claim");
  assert.equal(parseNote("VERDICT: concur"), "(no note returned)");
});

test("synthesis JSON is parsed even when fenced or wrapped in prose", () => {
  const obj = { aicm_control_id: "UEM-10", gap: false };
  assert.deepEqual(parseSynthesis(JSON.stringify(obj)), obj);
  assert.deepEqual(parseSynthesis("```json\n" + JSON.stringify(obj) + "\n```"), obj);
  assert.deepEqual(parseSynthesis("Here you go:\n" + JSON.stringify(obj) + "\nHope that helps."), obj);
});

test("unparseable synthesis returns null rather than a partial object", () => {
  assert.equal(parseSynthesis("no json at all"), null);
  assert.equal(parseSynthesis("{ broken: "), null);
});

test("synthesis parsing keeps a nested primitives list intact", () => {
  const raw = `\`\`\`json
{"aicm_control_id":"UEM-10","gap":false,"primitives":[
  {"primitive":"landlock","role":"primary","citation":"https://x#f"},
  {"primitive":"lsm","role":"supporting","citation":"https://y#g"}]}
\`\`\``;
  const p = parseSynthesis(raw) as { primitives: unknown[] };
  assert.equal(p.primitives.length, 2);
});

const v = (reviewer: string, verdict: Verdict["verdict"]): Verdict => ({ reviewer, verdict, note: "n" });

test("two distinct concurs and nothing outstanding reaches consensus", () => {
  assert.deepEqual(tally([v("landlock", "concur"), v("lsm", "concur")]), { consensus: "consensus", status: "locked" });
});

test("an outstanding revise keeps the entry pending — the mapping is not done", () => {
  // This is the deliberate divergence from rockinRobin.ts's tallyConsensus (rockin-robin#3), which
  // ignores revise votes so 2-of-6 confirms passes while a third of the panel objects.
  const t = tally([v("landlock", "concur"), v("lsm", "concur"), v("cgroups", "revise")]);
  assert.equal(t.consensus, "pending");
  assert.notEqual(t.status, "locked");
});

test("a dissent makes the entry contested and is never silently dropped", () => {
  const t = tally([v("landlock", "concur"), v("lsm", "concur"), v("seccomp", "dissent")]);
  assert.equal(t.consensus, "contested");
  assert.notEqual(t.status, "locked");
});

test("one concur is not consensus however many times it is repeated", () => {
  assert.equal(tally([v("landlock", "concur"), v("landlock", "concur")]).consensus, "pending");
});

test("no verdicts at all is pending, not consensus", () => {
  assert.equal(tally([]).consensus, "pending");
});

test("reviews json is shaped for apply_reviews.py and keyed by file stem", () => {
  const out = buildReviewsJson("I&S-02", [v("landlock", "concur"), v("lsm", "concur")], "2026-07-30") as Record<
    string,
    { consensus: string; status: string; reviewers: { id: string; verdict: string; date: string }[] }
  >;
  assert.ok(out["i-s-02"], "stem should lowercase and replace &");
  const rec = out["i-s-02"];
  assert.equal(rec.consensus, "consensus");
  assert.equal(rec.status, "locked");
  assert.equal(rec.reviewers.length, 2);
  assert.equal(rec.reviewers[0].date, "2026-07-30");
  assert.deepEqual(Object.keys(rec.reviewers[0]).sort(), ["date", "id", "notes", "verdict"]);
});

test("reviewer ids are distinct, as SCHEMA Invariant 6 requires", () => {
  const out = buildReviewsJson("UEM-10", [v("landlock", "concur"), v("lsm", "concur")], "2026-07-30") as Record<
    string,
    { reviewers: { id: string }[] }
  >;
  const ids = out["uem-10"].reviewers.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a contested tally still records every verdict, including the dissent", () => {
  const out = buildReviewsJson(
    "UEM-10",
    [v("landlock", "concur"), v("lsm", "concur"), v("seccomp", "dissent")],
    "2026-07-30",
  ) as Record<string, { consensus: string; reviewers: { verdict: string }[] }>;
  assert.equal(out["uem-10"].consensus, "contested");
  assert.ok(out["uem-10"].reviewers.some((r) => r.verdict === "dissent"));
});

test("the independence correlation is DISCLOSED in the entry, not omitted", () => {
  // The replan's core move: withholding a mapping discloses nothing. Publishing six correlated
  // verdicts as six independent ones is the breach; stating the correlation prevents it.
  const out = withIndependenceNote({ notes: "General packet filtering is out of scope." }, [
    "landlock",
    "lsm",
  ]);
  const notes = String(out.notes);
  assert.match(notes, /General packet filtering is out of scope\./); // original preserved
  assert.match(notes, /correlated/);
  assert.match(notes, /2 other AI SYSTEMS is NOT satisfied/);
  assert.match(notes, /Recorded, not resolved/);
});

test("the disclosure names the shared attributes so it is checkable, not vague", () => {
  const notes = independenceNote(["landlock", "lsm", "seccomp"]);
  assert.match(notes, /Shared attributes: account, image, model/);
});

test("an entry with no prior notes still gets the disclosure", () => {
  const out = withIndependenceNote({ gap: false }, ["landlock", "lsm"]);
  assert.match(String(out.notes), /Reviewer independence:/);
});

test("parseSynthesis handles a JSON ARRAY, not only a single object", () => {
  // The brace-slice took the first `{` and last `}`, dropping the enclosing brackets and leaving
  // comma-separated objects — a syntax error. It silently failed a completed 15-control batch whose
  // synthesis was valid. The dispatch cost was already paid; only the parse was wrong.
  const arr = [
    { aicm_control_id: "HRS-01", gap: true },
    { aicm_control_id: "HRS-02", gap: true },
  ];
  const got = parseSynthesis("```json\n" + JSON.stringify(arr, null, 2) + "\n```");
  assert.ok(Array.isArray(got), "an array payload must parse as an array");
  assert.equal((got as unknown[]).length, 2);
});

test("parseSynthesis still returns a bare object for a single-control round", () => {
  const got = parseSynthesis('{"aicm_control_id":"UEM-10","gap":false}');
  assert.ok(!Array.isArray(got));
  assert.equal((got as Record<string, unknown>).aicm_control_id, "UEM-10");
});

test("parseSynthesis on an unfenced array wrapped in prose", () => {
  const got = parseSynthesis('Here are the entries:\n[{"aicm_control_id":"HRS-03","gap":true}]\nDone.');
  assert.ok(Array.isArray(got));
  assert.equal((got as Record<string, unknown>[])[0].aicm_control_id, "HRS-03");
});
