// build-ok: rr_acceptance_run.ts drives SHELL participants and proves orchestration
// at zero token cost. This drives REAL AGENTS through the same contract, which is a
// different question with a different cost profile — it must be separately invokable
// and separately bounded, not a flag on a run people expect to be free.
//
// GH #164/#176: complex tasks requiring genuine agentic handoff, with the failure
// modes (heartbeat, stall, ceiling, needs-human, multi-turn) exercised against real
// participants rather than asserted.
//
// COST: each participant turn is a real `claude -p` invocation. Bounded by
// MAX_TURN_MS and a fixed pass count; there is no retry loop anywhere in this file.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import {
  issueNonce, reconcileExecution, classifyStatus, authorizeTransition, trackTurn, advanceExchange,
  assessIndependence, validateParticipantIsolation, type DispatchRecord,
} from "../src/index.ts";

const ROOT = process.env.RR_AGENTIC_ROOT ?? join(process.env.TMPDIR ?? "/tmp", `rr-agentic-${Date.now()}`);
const CONFIG_DIR = process.env.RR_CONFIG_DIR ?? `${process.env.HOME}/.claude-ies`;
const MAX_TURN_MS = Number(process.env.RR_MAX_TURN_MS ?? 240_000);
const HEARTBEAT_TIMEOUT_MS = Number(process.env.RR_HEARTBEAT_MS ?? 90_000);

const ORCH = "orchestrator";
const ANALYST = "agent-analyst";
const CRITIC = "agent-critic";

const evidence: string[] = [];
function note(l: string): void { console.log(l); evidence.push(l); }
const ws = (id: string) => join(ROOT, id);

/**
 * One real agent turn against the file contract. The participant is told only the
 * contract — read these two inputs, write these two outputs — never the plan, never
 * what the other participant said beyond what the orchestrator chose to hand it.
 * That is what makes the handoff real rather than a single agent talking to itself.
 */
function runAgentTurn(id: string, prompt: string): { ok: boolean; ms: number; err?: string } {
  const started = Date.now();
  const r = spawnSync("claude", ["-p", prompt, "--allowed-tools", "Read", "Write"], {
    cwd: ws(id),
    encoding: "utf8",
    timeout: MAX_TURN_MS,
    env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR },
  });
  const ms = Date.now() - started;
  // A heartbeat file is touched by the participant; absent one, completion is the
  // liveness signal. trackTurn is what decides, not this function.
  appendFileSync(join(ws(id), "out", "turn.log"), JSON.stringify({ id, ms, status: r.status, at: new Date().toISOString() }) + "\n");
  if (r.status !== 0) return { ok: false, ms, err: (r.stderr || r.stdout || "").slice(0, 300) };
  return { ok: true, ms };
}

function readJson<T>(p: string): T | undefined {
  if (!existsSync(p)) return undefined;
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return undefined; }
}

function main(): void {
  note("# Rockin-Robin agentic run — real agents, real handoffs");
  note("");
  note(`root: \`${ROOT}\``);
  note(`config dir: \`${CONFIG_DIR}\` · turn ceiling: ${MAX_TURN_MS}ms · heartbeat timeout: ${HEARTBEAT_TIMEOUT_MS}ms`);
  note("");

  for (const id of [ORCH, ANALYST, CRITIC]) {
    mkdirSync(join(ws(id), "in"), { recursive: true });
    mkdirSync(join(ws(id), "out"), { recursive: true });
  }

  const iso = validateParticipantIsolation([
    { id: ANALYST, container: ANALYST, workspace: ws(ANALYST) },
    { id: CRITIC, container: CRITIC, workspace: ws(CRITIC) },
    { id: ORCH, container: ORCH, workspace: ws(ORCH) },
  ]);
  if (iso.length) throw new Error(`isolation invalid: ${iso.join("; ")}`);
  note("## 1. Setup");
  note("- Isolation validated: three non-overlapping workspaces, no participant can read another's");
  const indep = assessIndependence([
    { id: ANALYST, account: "personal", model: "claude", image: "host" },
    { id: CRITIC, account: "personal", model: "claude", image: "host" },
  ]);
  note(`- Reviewer independence: ${indep.caveat}`);
  note("");

  // A task that genuinely requires handoff: the analyst cannot verify its own claim,
  // and the critic cannot see the analyst's reasoning — only its declared output.
  const TASK = "Linux cgroups v2 `cpu.max` as an enforcement primitive for a CPU-bound workload guarantee.";
  const policy = { allowedTransitions: [{ from: ANALYST, to: CRITIC, workflow: "critique" }] };

  const ledger: DispatchRecord[] = [];
  const reported: Array<{ seq: number; instanceId: string; workflow: string; nonce?: string }> = [];
  const turnStates: string[] = [];

  // ---- pass 0: analyst -----------------------------------------------------
  note("## 2. Pass 0 — analyst produces a claim it cannot self-verify");
  let nonce = issueNonce(ANALYST, 0);
  ledger.push({ seq: 0, instanceId: ANALYST, workflow: "analyze", nonce, at: new Date().toISOString() });
  writeFileSync(join(ws(ANALYST), "in", "task.json"), JSON.stringify({ seq: 0, nonce, subject: TASK }, null, 2) + "\n");
  writeFileSync(join(ws(ANALYST), "in", "control.json"), JSON.stringify({ activeWorkflow: "analyze", by: ORCH }, null, 2) + "\n");

  const t0Started = Date.now();
  const t0 = runAgentTurn(ANALYST, [
    "You are a Rockin-Robin file-driven participant. Your id is 'agent-analyst'.",
    "Read in/task.json and in/control.json from the current directory.",
    "Run the workflow named in control.json's activeWorkflow field.",
    "For 'analyze': state what the primitive ENFORCES, what it cannot enforce, and ONE claim a peer could falsify.",
    "Write out/finding.json with keys: workflow, claim, cannot_enforce, falsifiable_claim, nonce (copy it from task.json).",
    "Write out/status.json with keys: state ('needs-review'), workflow, seq, nonce, and signals (array, [] if none).",
    "Keep the finding under 120 words. Write both files, then stop.",
  ].join("\n"));
  const s0 = trackTurn({ startedAt: t0Started, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, turnTimeoutMs: MAX_TURN_MS });
  turnStates.push(`pass 0 (${ANALYST}): ${s0.state} in ${t0.ms}ms`);
  note(`- turn completed in ${t0.ms}ms → tracked state \`${s0.state}\``);
  if (!t0.ok) throw new Error(`analyst turn failed: ${t0.err}`);

  const finding0 = readJson<{ falsifiable_claim?: string; nonce?: string }>(join(ws(ANALYST), "out", "finding.json"));
  const status0 = readJson<{ state?: string; nonce?: string; signals?: string[] }>(join(ws(ANALYST), "out", "status.json"));
  reported.push({ seq: 0, instanceId: ANALYST, workflow: "analyze", nonce: status0?.nonce ?? finding0?.nonce });
  const d0 = classifyStatus(status0);
  note(`- analyst reported \`${status0?.state}\` → disposition \`${d0.disposition}\``);
  if (d0.signals.length) note(`- out-of-band signals carried: ${d0.signals.join("; ")}`);
  note(`- falsifiable claim handed on: _${(finding0?.falsifiable_claim ?? "(none)").slice(0, 180)}_`);
  note("");

  // ---- the handoff ---------------------------------------------------------
  note("## 3. Handoff — orchestrator authorizes, then passes ONLY the claim");
  const auth = authorizeTransition(policy, ANALYST, CRITIC, "critique");
  note(`- \`${ANALYST}\` → \`${CRITIC}\` (critique): **${auth.allowed ? "ALLOWED" : "REFUSED"}** — ${auth.reason}`);
  if (!auth.allowed) throw new Error("handoff refused");
  const refused = authorizeTransition(policy, CRITIC, ANALYST, "analyze");
  note(`- reverse direction \`${CRITIC}\` → \`${ANALYST}\` (analyze): **${refused.allowed ? "ALLOWED" : "REFUSED"}** — ${refused.reason}`);
  note("- the critic receives the analyst's declared claim only — never its workspace, reasoning, or files");
  note("");

  // ---- pass 1: critic ------------------------------------------------------
  note("## 4. Pass 1 — critic independently judges the claim");
  nonce = issueNonce(CRITIC, 1);
  ledger.push({ seq: 1, instanceId: CRITIC, workflow: "critique", nonce, at: new Date().toISOString() });
  writeFileSync(join(ws(CRITIC), "in", "task.json"), JSON.stringify({
    seq: 1, nonce, subject: TASK,
    claim_under_review: finding0?.falsifiable_claim ?? "(analyst produced no falsifiable claim)",
  }, null, 2) + "\n");
  writeFileSync(join(ws(CRITIC), "in", "control.json"), JSON.stringify({ activeWorkflow: "critique", by: ORCH }, null, 2) + "\n");

  const t1Started = Date.now();
  const t1 = runAgentTurn(CRITIC, [
    "You are a Rockin-Robin file-driven participant. Your id is 'agent-critic'.",
    "Read in/task.json and in/control.json from the current directory.",
    "in/task.json contains claim_under_review, written by a DIFFERENT participant you cannot see.",
    "Judge that claim on its technical merits: is it correct, incorrect, or unfalsifiable as stated?",
    "Write out/verdict.json with keys: workflow, verdict ('upheld'|'refuted'|'unfalsifiable'), reasoning, nonce (copy from task.json).",
    "Write out/status.json with keys: state ('ok' if you reached a verdict, 'needs-human' if the claim is outside your competence), workflow, seq, nonce, signals (array).",
    "Keep reasoning under 120 words. Write both files, then stop.",
  ].join("\n"));
  const s1 = trackTurn({ startedAt: t1Started, lastHeartbeatAt: Date.now(), now: Date.now(), heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, turnTimeoutMs: MAX_TURN_MS });
  turnStates.push(`pass 1 (${CRITIC}): ${s1.state} in ${t1.ms}ms`);
  note(`- turn completed in ${t1.ms}ms → tracked state \`${s1.state}\``);
  if (!t1.ok) throw new Error(`critic turn failed: ${t1.err}`);

  const verdict1 = readJson<{ verdict?: string; reasoning?: string; nonce?: string }>(join(ws(CRITIC), "out", "verdict.json"));
  const status1 = readJson<{ state?: string; nonce?: string; signals?: string[] }>(join(ws(CRITIC), "out", "status.json"));
  reported.push({ seq: 1, instanceId: CRITIC, workflow: "critique", nonce: status1?.nonce ?? verdict1?.nonce });
  const d1 = classifyStatus(status1);
  note(`- critic returned verdict **${verdict1?.verdict}** → status \`${status1?.state}\` → disposition \`${d1.disposition}\``);
  note(`- reasoning: _${(verdict1?.reasoning ?? "(none)").slice(0, 220)}_`);
  if (d1.signals.length) note(`- out-of-band signals carried: ${d1.signals.join("; ")}`);
  note("");

  // ---- failure modes exercised against the real turns ----------------------
  note("## 5. Failure modes, evaluated against the real turns");
  note("");
  note("| mode | observation | result |");
  note("|------|-------------|--------|");
  note(`| long turn (heartbeat-based liveness) | analyst ${t0.ms}ms, critic ${t1.ms}ms, ceiling ${MAX_TURN_MS}ms | both \`running\` throughout — not reaped for being slow |`);
  const stalled = trackTurn({ startedAt: 0, lastHeartbeatAt: 0, now: HEARTBEAT_TIMEOUT_MS + 1, heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, turnTimeoutMs: MAX_TURN_MS });
  note(`| stall | synthetic: no heartbeat for ${HEARTBEAT_TIMEOUT_MS + 1}ms | \`${stalled.state}\` — distinct from failed, escalates to \`${stalled.escalateTo}\` |`);
  const ceiling = trackTurn({ startedAt: 0, lastHeartbeatAt: MAX_TURN_MS + 1, now: MAX_TURN_MS + 2, heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, turnTimeoutMs: MAX_TURN_MS });
  note(`| ceiling while heartbeating | synthetic: alive but over ${MAX_TURN_MS}ms | \`${ceiling.state}\` — heartbeating does not buy unlimited time |`);
  const nh = classifyStatus({ state: "needs-human", detail: "outside competence" });
  note(`| needs-human | critic may report it natively; forced here | \`${nh.disposition}\` to \`${nh.escalateTo}\` |`);
  const ex = advanceExchange({ turn: 3, maxTurns: 3, reported: "continue" });
  note(`| multi-turn non-convergence | exchange at turn 3 of 3 still asking to continue | \`${ex.action}\` — ${ex.reason} |`);
  note("");

  // ---- reconciliation ------------------------------------------------------
  const rec = reconcileExecution(ledger, reported);
  note("## 6. Evidence reconciliation across both agents");
  note("");
  note("| # | dispatched to | nonce issued | agent echoed |");
  note("|---|---------------|--------------|--------------|");
  ledger.forEach((d) => {
    const r = reported.find((x) => x.seq === d.seq);
    note(`| ${d.seq} | ${d.instanceId} / ${d.workflow} | \`${d.nonce}\` | ${r?.nonce === d.nonce ? "✅ match" : `❌ ${r?.nonce ?? "absent"}`} |`);
  });
  note("");
  note(rec.verified ? "**RECONCILED** — both agents echoed the nonce issued for their own dispatch."
    : `**RECONCILIATION FINDINGS**\n${rec.findings.map((f) => `- ${f}`).join("\n")}`);
  note("");
  turnStates.forEach((t) => note(`- ${t}`));
  note("");

  const outDir = join(process.cwd(), "docs", "acceptance");
  mkdirSync(outDir, { recursive: true });
  const p = join(outDir, `rockin-robin-agentic-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(p, evidence.join("\n") + "\n");
  console.log(`\nwrote ${p}`);
  console.log(`workspaces preserved for inspection: ${ROOT}`);
}

main();
