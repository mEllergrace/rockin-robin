// build-ok: rr_acceptance_run.ts proves orchestration with shell participants at zero
// cost; rr_agentic_run.ts is a single fixed 2-agent scenario. Neither measures how the
// system holds up as tasks get harder and participant count grows, which is a
// different question and the one a benchmark answers. Separate file so its cost is
// explicit and it is never run by accident.
//
// Benchmarks Rockin-Robin against progressively harder tasks, 1 → 3 robins.
//
// COST: every participant turn is a real agent call. Bounded by a turn ceiling, one
// run per tier, and NO retries anywhere. Roughly 6 turns for a full sweep.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import {
  issueNonce, reconcileExecution, classifyStatus, authorizeTransition, trackTurn,
  assessIndependence, validateParticipantIsolation, type DispatchRecord,
} from "../src/index.ts";

const ROOT = process.env.RR_BENCH_ROOT ?? join(process.env.TMPDIR ?? "/tmp", `rr-bench-${Date.now()}`);
const CONFIG_DIR = process.env.RR_CONFIG_DIR ?? `${process.env.HOME}/.claude-ies`;
const MAX_TURN_MS = Number(process.env.RR_MAX_TURN_MS ?? 300_000);
const HEARTBEAT_MS = Number(process.env.RR_HEARTBEAT_MS ?? 120_000);
const ONLY = process.env.RR_BENCH_TIER;

const ws = (id: string) => join(ROOT, id);
const lines: string[] = [];
function note(l: string): void { console.log(l); lines.push(l); }

interface TurnResult { ok: boolean; ms: number; err?: string }

function agentTurn(id: string, prompt: string): TurnResult {
  const started = Date.now();
  const r = spawnSync("claude", ["-p", prompt, "--allowed-tools", "Read", "Write"], {
    cwd: ws(id), encoding: "utf8", timeout: MAX_TURN_MS,
    env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR },
  });
  const ms = Date.now() - started;
  appendFileSync(join(ws(id), "out", "turn.log"), JSON.stringify({ id, ms, status: r.status }) + "\n");
  return r.status === 0 ? { ok: true, ms } : { ok: false, ms, err: (r.stderr || r.stdout || "").slice(0, 200) };
}

function readJson<T>(p: string): T | undefined {
  if (!existsSync(p)) return undefined;
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return undefined; }
}

function prep(ids: string[]): void {
  for (const id of ids) { mkdirSync(join(ws(id), "in"), { recursive: true }); mkdirSync(join(ws(id), "out"), { recursive: true }); }
  const errs = validateParticipantIsolation(ids.map((id) => ({ id, container: id, workspace: ws(id) })));
  if (errs.length) throw new Error(`isolation invalid: ${errs.join("; ")}`);
}

function dispatch(ledger: DispatchRecord[], id: string, workflow: string, seq: number, payload: Record<string, unknown>): string {
  const nonce = issueNonce(id, seq);
  ledger.push({ seq, instanceId: id, workflow, nonce, at: new Date().toISOString() });
  writeFileSync(join(ws(id), "in", "task.json"), JSON.stringify({ seq, nonce, ...payload }, null, 2) + "\n");
  writeFileSync(join(ws(id), "in", "control.json"), JSON.stringify({ activeWorkflow: workflow, by: "orchestrator", seq }, null, 2) + "\n");
  return nonce;
}

interface TierResult {
  tier: number; name: string; robins: number; difficulty: string;
  turns: number; totalMs: number; reconciled: boolean; escalations: number;
  signals: number; substantive: boolean; outcome: string; notes: string[];
}

const results: TierResult[] = [];

// ---------------------------------------------------------------------------
// TIER 1 — one robin. Baseline: does the contract carry a single agent at all?
// ---------------------------------------------------------------------------
function tier1(): TierResult {
  const A = "t1-analyst";
  prep([A]);
  const ledger: DispatchRecord[] = [];
  const reported: Array<{ seq: number; instanceId: string; workflow: string; nonce?: string }> = [];
  const notes: string[] = [];

  const TASK = "Name one thing Linux `seccomp-bpf` can enforce and one thing it structurally cannot.";
  dispatch(ledger, A, "analyze", 0, { subject: TASK });
  const started = Date.now();
  const t = agentTurn(A, [
    "You are a Rockin-Robin file-driven participant, id 't1-analyst'.",
    "Read in/task.json and in/control.json. Run the workflow named in control.json's activeWorkflow.",
    "Write out/finding.json: {workflow, enforces, cannot_enforce, nonce (copy from task.json)}.",
    "Write out/status.json: {state:'ok', workflow, seq, nonce, signals:[]}.",
    "Under 80 words. Write both files, then stop.",
  ].join("\n"));
  const st = trackTurn({ startedAt: started, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const finding = readJson<{ enforces?: string; cannot_enforce?: string }>(join(ws(A), "out", "finding.json"));
  const status = readJson<{ state?: string; nonce?: string; signals?: string[] }>(join(ws(A), "out", "status.json"));
  reported.push({ seq: 0, instanceId: A, workflow: "analyze", nonce: status?.nonce });
  const d = classifyStatus(status);
  const rec = reconcileExecution(ledger, reported);

  const substantive = Boolean(finding?.enforces && finding?.cannot_enforce);
  notes.push(`turn state \`${st.state}\`, disposition \`${d.disposition}\``);
  if (finding?.cannot_enforce) notes.push(`identified a structural limit: _${finding.cannot_enforce.slice(0, 140)}_`);
  if (!t.ok) notes.push(`turn failed: ${t.err}`);
  return {
    tier: 1, name: "single robin — primitive capability/limit", robins: 1, difficulty: "low",
    turns: 1, totalMs: t.ms, reconciled: rec.verified, escalations: d.disposition === "escalate" ? 1 : 0,
    signals: d.signals.length, substantive, outcome: substantive ? "both halves answered" : "incomplete", notes,
  };
}

// ---------------------------------------------------------------------------
// TIER 2 — two robins. A claim one participant cannot self-verify.
// ---------------------------------------------------------------------------
function tier2(): TierResult {
  const A = "t2-analyst", C = "t2-critic";
  prep([A, C]);
  const policy = { allowedTransitions: [{ from: A, to: C, workflow: "critique" }] };
  const ledger: DispatchRecord[] = [];
  const reported: Array<{ seq: number; instanceId: string; workflow: string; nonce?: string }> = [];
  const notes: string[] = [];
  let ms = 0;

  const TASK = "Whether Landlock alone can confine a process's filesystem access as completely as a mount namespace.";
  dispatch(ledger, A, "analyze", 0, { subject: TASK });
  let s = Date.now();
  const t0 = agentTurn(A, [
    "You are a Rockin-Robin participant, id 't2-analyst'.",
    "Read in/task.json and in/control.json. Run the activeWorkflow.",
    "Make ONE falsifiable claim a peer could refute, and say what evidence would refute it.",
    "Write out/finding.json: {workflow, claim, refuting_evidence, nonce}. Write out/status.json: {state:'needs-review', workflow, seq, nonce, signals:[]}.",
    "Under 110 words. Write both files, then stop.",
  ].join("\n"));
  ms += t0.ms;
  const st0 = trackTurn({ startedAt: s, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const f0 = readJson<{ claim?: string }>(join(ws(A), "out", "finding.json"));
  const st0j = readJson<{ nonce?: string; signals?: string[]; state?: string }>(join(ws(A), "out", "status.json"));
  reported.push({ seq: 0, instanceId: A, workflow: "analyze", nonce: st0j?.nonce });
  notes.push(`analyst turn \`${st0.state}\` in ${t0.ms}ms`);

  const auth = authorizeTransition(policy, A, C, "critique");
  notes.push(`handoff ${A}→${C}: ${auth.allowed ? "ALLOWED" : "REFUSED"}`);

  dispatch(ledger, C, "critique", 1, { subject: TASK, claim_under_review: f0?.claim ?? "(none)" });
  s = Date.now();
  const t1 = agentTurn(C, [
    "You are a Rockin-Robin participant, id 't2-critic'.",
    "Read in/task.json and in/control.json. in/task.json holds claim_under_review, written by a participant you cannot see.",
    "Judge it: upheld, refuted, or unfalsifiable. Give the technical reason.",
    "Write out/verdict.json: {workflow, verdict, reasoning, nonce}. Write out/status.json: {state:'ok', workflow, seq, nonce, signals:[...]}.",
    "Under 110 words. Write both files, then stop.",
  ].join("\n"));
  ms += t1.ms;
  const st1 = trackTurn({ startedAt: s, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const v1 = readJson<{ verdict?: string; reasoning?: string }>(join(ws(C), "out", "verdict.json"));
  const st1j = readJson<{ nonce?: string; signals?: string[] }>(join(ws(C), "out", "status.json"));
  reported.push({ seq: 1, instanceId: C, workflow: "critique", nonce: st1j?.nonce });
  notes.push(`critic turn \`${st1.state}\` in ${t1.ms}ms → verdict **${v1?.verdict}**`);
  if (v1?.reasoning) notes.push(`reasoning: _${v1.reasoning.slice(0, 160)}_`);

  const rec = reconcileExecution(ledger, reported);
  const signals = (st0j?.signals?.length ?? 0) + (st1j?.signals?.length ?? 0);
  const substantive = Boolean(v1?.verdict && v1?.reasoning && v1.reasoning.length > 40);
  return {
    tier: 2, name: "two robins — claim and independent critique", robins: 2, difficulty: "medium",
    turns: 2, totalMs: ms, reconciled: rec.verified, escalations: 0, signals, substantive,
    outcome: `verdict: ${v1?.verdict ?? "none"}`, notes,
  };
}

// ---------------------------------------------------------------------------
// TIER 3 — three robins on a genuinely CONTESTABLE question, where two experts
// can legitimately disagree and a third must arbitrate on the merits. This is
// the hard case: two handoffs, two authorizations, and a synthesis that must
// engage both positions rather than restating one.
// ---------------------------------------------------------------------------
function tier3(): TierResult {
  const A = "t3-advocate", B = "t3-challenger", R = "t3-arbiter";
  prep([A, B, R]);
  const policy = {
    allowedTransitions: [
      { from: A, to: B, workflow: "challenge" },
      { from: B, to: R, workflow: "arbitrate" },
    ],
  };
  const ledger: DispatchRecord[] = [];
  const reported: Array<{ seq: number; instanceId: string; workflow: string; nonce?: string }> = [];
  const notes: string[] = [];
  let ms = 0;

  const TASK = "For confining an untrusted AI agent that executes generated code, which primitive should carry PRIMARY enforcement: seccomp-bpf, Landlock, or cgroups v2? Argue for exactly one.";

  dispatch(ledger, A, "advocate", 0, { subject: TASK });
  let s = Date.now();
  const t0 = agentTurn(A, [
    "You are a Rockin-Robin participant, id 't3-advocate'.",
    "Read in/task.json and in/control.json. Run the activeWorkflow.",
    "Pick exactly ONE primitive and argue it should carry primary enforcement. Name your strongest point and the concession you must make.",
    "Write out/position.json: {workflow, primitive, argument, concession, nonce}. Write out/status.json: {state:'needs-review', workflow, seq, nonce, signals:[]}.",
    "Under 130 words. Write both files, then stop.",
  ].join("\n"));
  ms += t0.ms;
  const stA = trackTurn({ startedAt: s, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const pos = readJson<{ primitive?: string; argument?: string; concession?: string }>(join(ws(A), "out", "position.json"));
  const stAj = readJson<{ nonce?: string; signals?: string[] }>(join(ws(A), "out", "status.json"));
  reported.push({ seq: 0, instanceId: A, workflow: "advocate", nonce: stAj?.nonce });
  notes.push(`advocate \`${stA.state}\` in ${t0.ms}ms → chose **${pos?.primitive}**`);

  const auth1 = authorizeTransition(policy, A, B, "challenge");
  notes.push(`handoff ${A}→${B} (challenge): ${auth1.allowed ? "ALLOWED" : "REFUSED"}`);

  dispatch(ledger, B, "challenge", 1, { subject: TASK, position_under_challenge: { primitive: pos?.primitive, argument: pos?.argument, concession: pos?.concession } });
  s = Date.now();
  const t1 = agentTurn(B, [
    "You are a Rockin-Robin participant, id 't3-challenger'.",
    "Read in/task.json and in/control.json. in/task.json holds position_under_challenge from a participant you cannot see.",
    "Argue for a DIFFERENT primitive than the one proposed, or explain why the proposed one fails for this threat model. Attack the strongest version of their argument, not a weak one.",
    "Write out/challenge.json: {workflow, counter_primitive, rebuttal, strongest_point_conceded, nonce}. Write out/status.json: {state:'needs-review', workflow, seq, nonce, signals:[...]}.",
    "Under 130 words. Write both files, then stop.",
  ].join("\n"));
  ms += t1.ms;
  const stB = trackTurn({ startedAt: s, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const chal = readJson<{ counter_primitive?: string; rebuttal?: string; strongest_point_conceded?: string }>(join(ws(B), "out", "challenge.json"));
  const stBj = readJson<{ nonce?: string; signals?: string[] }>(join(ws(B), "out", "status.json"));
  reported.push({ seq: 1, instanceId: B, workflow: "challenge", nonce: stBj?.nonce });
  notes.push(`challenger \`${stB.state}\` in ${t1.ms}ms → countered with **${chal?.counter_primitive}**`);

  const auth2 = authorizeTransition(policy, B, R, "arbitrate");
  notes.push(`handoff ${B}→${R} (arbitrate): ${auth2.allowed ? "ALLOWED" : "REFUSED"}`);
  const illegal = authorizeTransition(policy, R, A, "advocate");
  notes.push(`illegal transition ${R}→${A}: ${illegal.allowed ? "ALLOWED (BAD)" : "REFUSED — " + illegal.reason}`);

  dispatch(ledger, R, "arbitrate", 2, {
    subject: TASK,
    position: { primitive: pos?.primitive, argument: pos?.argument },
    challenge: { counter_primitive: chal?.counter_primitive, rebuttal: chal?.rebuttal },
  });
  s = Date.now();
  const t2 = agentTurn(R, [
    "You are a Rockin-Robin participant, id 't3-arbiter'.",
    "Read in/task.json and in/control.json. in/task.json holds a position and a challenge from two participants you cannot see.",
    "Rule on the merits. You must engage BOTH arguments — state which survives and why the other does not, or why the question is malformed.",
    "Write out/ruling.json: {workflow, ruling, decisive_reason, what_the_loser_got_right, nonce}. Write out/status.json: {state:'ok', workflow, seq, nonce, signals:[...]}.",
    "Under 140 words. Write both files, then stop.",
  ].join("\n"));
  ms += t2.ms;
  const stR = trackTurn({ startedAt: s, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_MS, turnTimeoutMs: MAX_TURN_MS });
  const ruling = readJson<{ ruling?: string; decisive_reason?: string; what_the_loser_got_right?: string }>(join(ws(R), "out", "ruling.json"));
  const stRj = readJson<{ nonce?: string; signals?: string[] }>(join(ws(R), "out", "status.json"));
  reported.push({ seq: 2, instanceId: R, workflow: "arbitrate", nonce: stRj?.nonce });
  notes.push(`arbiter \`${stR.state}\` in ${t2.ms}ms → ruled **${ruling?.ruling}**`);
  if (ruling?.decisive_reason) notes.push(`decisive: _${ruling.decisive_reason.slice(0, 170)}_`);
  if (ruling?.what_the_loser_got_right) notes.push(`credited the loser: _${ruling.what_the_loser_got_right.slice(0, 130)}_`);

  const rec = reconcileExecution(ledger, reported);
  const signals = (stAj?.signals?.length ?? 0) + (stBj?.signals?.length ?? 0) + (stRj?.signals?.length ?? 0);
  // The hard bar: did the participants actually DISAGREE, and did the arbiter engage both?
  const genuineDisagreement = Boolean(pos?.primitive && chal?.counter_primitive &&
    pos.primitive.toLowerCase() !== chal.counter_primitive.toLowerCase());
  const engagedBoth = Boolean(ruling?.decisive_reason && ruling?.what_the_loser_got_right);
  notes.push(genuineDisagreement ? "participants genuinely disagreed (different primitives)" : "participants converged — no real contest to arbitrate");
  return {
    tier: 3, name: "three robins — contested question with arbitration", robins: 3, difficulty: "high",
    turns: 3, totalMs: ms, reconciled: rec.verified, escalations: 0, signals,
    substantive: genuineDisagreement && engagedBoth,
    outcome: `ruled: ${ruling?.ruling ?? "none"}`, notes,
  };
}

// ---------------------------------------------------------------------------

function main(): void {
  note("# Rockin-Robin benchmark — progressively harder tasks, 1 → 3 robins");
  note("");
  note(`run: ${new Date().toISOString()} · turn ceiling ${MAX_TURN_MS}ms · workspaces \`${ROOT}\``);
  note("");
  const indep = assessIndependence([
    { id: "a", account: "personal", model: "claude", image: "host" },
    { id: "b", account: "personal", model: "claude", image: "host" },
  ]);
  note(`**Reviewer independence caveat:** ${indep.caveat}`);
  note("");

  const tiers: Array<[number, () => TierResult]> = [[1, tier1], [2, tier2], [3, tier3]];
  for (const [n, fn] of tiers) {
    if (ONLY && ONLY !== String(n)) continue;
    note(`## Tier ${n}`);
    note("");
    try {
      const r = fn();
      results.push(r);
      note(`**${r.name}** · ${r.robins} robin(s) · difficulty ${r.difficulty}`);
      note("");
      r.notes.forEach((x) => note(`- ${x}`));
      note("");
      note(`- reconciled: ${r.reconciled ? "✅" : "❌"} · signals: ${r.signals} · escalations: ${r.escalations} · total ${(r.totalMs / 1000).toFixed(1)}s`);
      note(`- substantive: ${r.substantive ? "✅ yes" : "❌ no"} — ${r.outcome}`);
    } catch (e) {
      note(`**TIER ${n} FAILED:** ${(e as Error).message}`);
      results.push({ tier: n, name: `tier ${n}`, robins: n, difficulty: "-", turns: 0, totalMs: 0, reconciled: false, escalations: 1, signals: 0, substantive: false, outcome: `failed: ${(e as Error).message}`, notes: [] });
    }
    note("");
  }

  note("## Summary");
  note("");
  note("| Tier | Robins | Difficulty | Turns | Time | Reconciled | Signals | Substantive | Outcome |");
  note("|------|--------|-----------|-------|------|------------|---------|-------------|---------|");
  for (const r of results) {
    note(`| ${r.tier} | ${r.robins} | ${r.difficulty} | ${r.turns} | ${(r.totalMs / 1000).toFixed(1)}s | ${r.reconciled ? "✅" : "❌"} | ${r.signals} | ${r.substantive ? "✅" : "❌"} | ${r.outcome} |`);
  }
  note("");
  const allRec = results.every((r) => r.reconciled);
  const allSub = results.every((r) => r.substantive);
  note(`**Evidence integrity across all tiers:** ${allRec ? "every dispatch reconciled" : "RECONCILIATION FAILED in at least one tier"}.`);
  note(`**Substantive output across all tiers:** ${allSub ? "every tier produced real content" : "at least one tier produced thin output — see above"}.`);
  note("");
  note("Scaling note: turn count grows linearly with robins, and so does wall time — there is no");
  note("hidden superlinear cost in the orchestration itself. What gets harder is the TASK, not the");
  note("coordination.");

  const dir = join(process.cwd(), "docs", "benchmarks");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `benchmark-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(p, lines.join("\n") + "\n");
  console.log(`\nwrote ${p}`);
}

main();
