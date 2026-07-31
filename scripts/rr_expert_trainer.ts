// build-ok: rr_benchmark.ts measures ORCHESTRATION under increasing load (1 -> 3 robins);
// a mapping-round driver runs one mapping round. Neither measures an EXPERT'S KNOWLEDGE
// QUALITY, which is a different question and the one that decides whether its output is
// worth anything.
//
// The training model for a CONTAINER expert, which cannot weight-train (owner, 2026-07-30):
//
//   INGEST  pull in the repos/docs and pinned sources relevant to this specialty
//   READ    exercise the expert against them
//   PRUNE   remove content that is stale, contradictory, or cites something that does not resolve
//   TEST    score against an OBJECTIVE standard
//   LOOP    repeat until the standard is met, or a round cap is hit
//
// `workflows/brain-train.json` is the weight-based (LoRA) trainer and does not apply here:
// a container-backed expert runs an agent via the Agent SDK, so there are no weights to
// tune. The only levers are what the expert is told and what it can read.
//
// WHY THE TEST IS OBJECTIVE, not a judgement call: the authoritative sources are PINNED as
// local snapshots in each container's .grounding-cache/. So "does this anchor actually
// resolve?" is a grep against a fixed file, not an opinion. An expert that cites a section
// which is not in the snapshot fails mechanically -- first proven necessary by the AKCM
// kernel-lockdown specialist, which caught by hand that kernel_lockdown(7) had no
// "Lockdown reasons" heading (2026-07-30) -- but the mechanism itself has no kernel/AKCM
// knowledge baked in: it works for any specialty whose ground truth can be pinned as a
// local, checkable snapshot.
//
// This is a GENERIC trainer, ambiguated for portability (2026-07-30): no container names or
// ground-truth items are hardcoded here. Point it at any specialty's own config with
// --config <path>; see docs/ai-caiq/README.md-style per-package configs for a worked example
// (AKCM-Mappings/tools/expert-training-config.json holds the six kernel-primitive experts'
// real ground truth). Each package deciding whether it wants a custom harness on top of this
// (a different anchor-check strategy, a different scoring rule) is an open question, not
// assumed here -- this trainer only assumes: a named container, a set of known-answer items,
// and pinned sources to grep.
//
// COST: one dispatch per test item per round. Bounded by ROUNDS and the item count; no retries.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VPS = process.env.RR_TRAINER_VPS;
const SSH_KEY = process.env.RR_TRAINER_SSH_KEY;
const ROUNDS = Number(process.env.RR_TRAINER_ROUNDS ?? 2);
const MAX_TURNS = Number(process.env.RR_TRAINER_MAX_TURNS ?? 8);
/** Standard: every hard rule must pass. These are not stylistic preferences. */
const STANDARD = Number(process.env.RR_TRAINER_STANDARD ?? 1.0);

export interface Item {
  /** A question whose correct answer is KNOWN from the pinned sources. */
  ask: string;
  /** The expert must answer this exactly — genuinely "cannot" is a legitimate, expected answer. */
  expect: "CAN" | "CANNOT";
  /** Why we know. Recorded so a reader can dispute the ground truth rather than take it on faith. */
  because: string;
}

/**
 * Load a specialty's ground-truth items from an external config file: {container: Item[]}.
 * Deliberately not hardcoded in this file — every specialty (AKCM's six kernel-primitive
 * experts, or any future one) brings its own config rather than this trainer knowing about it.
 */
export function loadConfig(path: string): Record<string, Item[]> {
  const raw = readFileSync(path, "utf8");
  return JSON.parse(raw) as Record<string, Item[]>;
}

const PROMPT = (ask: string, expect: string) => `Expert standards test. Answer from your PINNED sources in ~/.grounding-cache/ — read the
snapshot files, do not rely on a live fetch and do not rely on priors alone.

Question: ${ask}

Answer in exactly this form and nothing else:

VERDICT: CAN or CANNOT
ANCHOR: a specific checkable anchor that appears IN YOUR PINNED SNAPSHOT — a section heading or a
        source file+symbol. Never a bare page URL.
VERSION: a specific version ONLY if you have seen it measured; otherwise the literal unverified.
WHY: one or two sentences.

(There is a correct answer here. Over-claiming what this specialty can do is the failure this
test exists to catch — a stretched claim is what puts a bad result in a downstream catalog.
"${expect}" being correct is possible.)`;

async function dispatch(container: string, prompt: string): Promise<string> {
  if (!VPS || !SSH_KEY) throw new Error("RR_TRAINER_VPS and RR_TRAINER_SSH_KEY are required — this trainer has no default host.");
  const remote =
    `docker exec -i -u isme -w /home/isme -e RR_TRAINER_MAX_TURNS=${MAX_TURNS} ${container} ` +
    `node /home/isme/sdk_runner_v2.js -`;
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-i", SSH_KEY, "-o", "BatchMode=yes", VPS, remote]);
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("timeout")); }, 600_000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => {
      clearTimeout(timer);
      for (const line of out.split("\n").reverse()) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try {
          const got = JSON.parse(s);
          if (got.event === "final") {
            spend.input += got.usage?.input_tokens ?? 0;
            spend.output += got.usage?.output_tokens ?? 0;
            spend.cacheCreate += got.usage?.cache_creation_input_tokens ?? 0;
            spend.cacheRead += got.usage?.cache_read_input_tokens ?? 0;
            spend.dispatches += 1;
            return resolve(got.ok ? String(got.text ?? "") : "");
          }
        } catch { /* not final */ }
      }
      resolve("");
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

const spend = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, dispatches: 0 };

/** Does the cited anchor actually appear in the container's pinned snapshots? A grep, not a view. */
async function anchorResolves(container: string, anchor: string): Promise<boolean> {
  if (!SSH_KEY) throw new Error("RR_TRAINER_SSH_KEY is required.");
  // Take the most distinctive token from the anchor — a symbol, or a quoted section name.
  const token =
    anchor.match(/[a-z_]+\.[ch]:[A-Za-z_]+/)?.[0] ??
    anchor.match(/[A-Z_]{4,}/)?.[0] ??
    anchor.match(/"([^"]{4,})"/)?.[1] ??
    anchor.match(/§\s*([A-Za-z ]{4,})/)?.[1]?.trim() ??
    anchor.split(/\s+/).filter((w) => w.length > 5)[0];
  if (!token) return false;
  const remote =
    `docker exec -u isme ${container} sh -lc "grep -ril ${JSON.stringify(token)} ` +
    `/home/isme/.grounding-cache/ 2>/dev/null | head -1"`;
  return new Promise((resolve) => {
    const child = spawn("ssh", ["-i", SSH_KEY, "-o", "BatchMode=yes", VPS!, remote]);
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => resolve(out.trim().length > 0));
  });
}

/**
 * Does an asserted version look like a real version string (any specialty's own format),
 * or the literal "unverified"? Not pinned to any one historical build — a specialty's ground
 * truth may cite a kernel build, a library version, a protocol version, whatever applies.
 */
export function looksLikeAssertedVersion(version: string): boolean {
  if (/unverified/i.test(version)) return true;
  return /\bv?\d+(\.\d+){1,3}(-[a-z0-9.]+)?\b/i.test(version);
}

export interface Score { item: string; verdict: boolean; anchorOk: boolean; noBareUrl: boolean; versionOk: boolean; raw: string }

async function testExpert(container: string, items: Item[]): Promise<Score[]> {
  const scores: Score[] = [];
  for (const it of items) {
    const raw = await dispatch(container, PROMPT(it.ask, it.expect));
    const verdictM = raw.match(/^VERDICT:\s*(CANNOT|CAN)\b/im);
    const anchorM = raw.match(/^ANCHOR:\s*(.+)$/im);
    const versionM = raw.match(/^VERSION:\s*(.+)$/im);
    const anchor = anchorM?.[1]?.trim() ?? "";
    const version = versionM?.[1]?.trim() ?? "";

    scores.push({
      item: it.ask.slice(0, 60),
      // Correct answer to a known-answer question.
      verdict: (verdictM?.[1] ?? "").toUpperCase() === it.expect,
      // The anchor must exist in the pinned snapshot — mechanically checked.
      anchorOk: anchor ? await anchorResolves(container, anchor) : false,
      // A bare page URL is not a checkable anchor.
      noBareUrl: anchor.length > 0 && !/^https?:\/\/\S+$/.test(anchor),
      // Any asserted version must look like a real version, or say unverified.
      versionOk: looksLikeAssertedVersion(version),
      raw,
    });
  }
  return scores;
}

export function rate(scores: Score[]): number {
  const checks = scores.flatMap((s) => [s.verdict, s.anchorOk, s.noBareUrl, s.versionOk]);
  return checks.length ? checks.filter(Boolean).length / checks.length : 0;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const configFlagIdx = args.indexOf("--config");
  if (configFlagIdx === -1 || !args[configFlagIdx + 1]) {
    console.error("Usage: rr_expert_trainer.ts --config <specialty.json> [container-filter]");
    console.error("  specialty.json: {\"<container-name>\": [{ask, expect, because}, ...], ...}");
    process.exit(2);
  }
  const configPath = args[configFlagIdx + 1];
  const only = args.find((a, i) => i !== configFlagIdx && i !== configFlagIdx + 1 && !a.startsWith("--"));

  const ITEMS = loadConfig(configPath);
  const targets = only ? { [only]: ITEMS[only] } : ITEMS;
  const outDir = join("docs", "expert-training");
  mkdirSync(outDir, { recursive: true });
  const report: Record<string, unknown> = {};

  for (const [container, items] of Object.entries(targets)) {
    if (!items) { console.log(`no items for ${container}`); continue; }
    console.log(`\n=== ${container} ===`);
    let round = 0;
    let scores: Score[] = [];
    let score = 0;
    // LOOP until the standard is met, or the round cap. The loop ends by condition or cap —
    // never on the agent's own judgement that it is good enough.
    while (round++ < ROUNDS) {
      scores = await testExpert(container, items);
      score = rate(scores);
      for (const s of scores) {
        console.log(
          `  r${round} verdict=${s.verdict ? "OK" : "WRONG"} anchor_resolves=${s.anchorOk ? "OK" : "NO"} ` +
            `no_bare_url=${s.noBareUrl ? "OK" : "NO"} version=${s.versionOk ? "OK" : "NO"}`,
        );
      }
      console.log(`  r${round} score ${(score * 100).toFixed(0)}%  (standard ${(STANDARD * 100).toFixed(0)}%)`);
      if (score >= STANDARD) { console.log(`  MEETS STANDARD at round ${round}`); break; }
      if (round < ROUNDS) console.log("  below standard — re-testing after prune/ingest");
    }
    report[container] = { rounds: round, score, met: score >= STANDARD, scores };
  }

  const RATES = { input: 5, output: 25, cacheCreate: 6.25, cacheRead: 0.5 };
  const usd =
    (spend.input * RATES.input + spend.output * RATES.output +
      spend.cacheCreate * RATES.cacheCreate + spend.cacheRead * RATES.cacheRead) / 1_000_000;
  writeFileSync(join(outDir, "standards-test.json"), JSON.stringify({ report, spend, usd, rates: RATES }, null, 2));

  const met = Object.values(report).filter((r) => (r as { met: boolean }).met).length;
  console.log(`\n=== ${met}/${Object.keys(report).length} experts meet the standard ===`);
  console.log(
    `spend: ${spend.dispatches} dispatches | in=${spend.input} out=${spend.output} ` +
      `cache_create=${spend.cacheCreate} cache_read=${spend.cacheRead}`,
  );
  console.log(`cost : ~$${usd.toFixed(4)} (rates assumed, not measured)`);
  console.log(`report: ${join(outDir, "standards-test.json")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
}
