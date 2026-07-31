// build-ok: rr_acceptance_run.ts drives the file contract with SHELL participants (free);
// rr_agentic_run.ts drives that same file contract with REAL agents. Neither drives the
// CONTRIBUTE -> SYNTHESIZE -> REVIEW round-robin state machine in rockinRobin.ts — they exercise a
// different contract. This one runs an actual round for one AKCM mapping item, with Kurt's SSM
// factory in the MAPPER role and the six kernel experts as specialists.
//
// Written after a wrong turn worth recording: a previous attempt produced verdicts by fanning six
// independent dispatches out in parallel and cross-reviewing them pairwise. That is not a
// round-robin — no passoff, no turn order, no mapper/specialist separation, no consensus tally. It
// produced output *around* the product instead of *through* it, and was discarded.
//
// COST: every turn is a real billed dispatch. Bounded by maxRounds and a hard loop guard; there is
// no retry anywhere in this file.

import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { initRockinRobin, isDone, type RockinRobinState, type Specialist } from "../src/rockinRobin.ts";
import { tickRockinRobin } from "../src/rockinRobinOrchestrator.ts";
import { initSupervisor } from "../src/rockinRobinSupervisor.ts";
import { assessIndependence } from "../src/index.ts";
import { resolveSpecialistKey } from "./rr_specialist_access.ts";

const execFileAsync = promisify(execFile);

// No default: checked lazily at each call site. VPS is still one shared host (a real
// architecture fix would scope that too, but GH #4's immediate finding is the shared KEY
// reaching every container) -- SSH_KEY is no longer read here at all: resolveSpecialistKey()
// below resolves a distinct key per container, so no dispatch ever falls back to one shared key.
const VPS = process.env.AKCM_VPS;
const MAX_TURNS = Number(process.env.AKCM_MAX_TURNS ?? 12);
function requireHostConfig(): void {
  if (!VPS) {
    throw new Error("AKCM_VPS must be set (no default host is shipped here)");
  }
}

/** Specialist id -> the container owning that primitive. */
const CONTAINERS: Record<string, string> = {
  landlock: "expert-landlock",
  "seccomp-bpf": "expert-seccomp-bpf",
  cgroups: "expert-cgroups",
  capabilities: "expert-capabilities",
  lsm: "expert-lsm",
  "kernel-lockdown": "expert-kernel-lockdown",
};

const SPECIALISTS: Specialist[] = [
  { id: "landlock", primitive: "Landlock" },
  { id: "seccomp-bpf", primitive: "seccomp-bpf" },
  { id: "cgroups", primitive: "cgroups v2" },
  { id: "capabilities", primitive: "POSIX capabilities" },
  { id: "lsm", primitive: "LSM hooks" },
  { id: "kernel-lockdown", primitive: "kernel lockdown" },
];

/**
 * The MAPPER is the SSM factory, and it is deliberately NOT one of the specialists —
 * `initRockinRobin` refuses a mapper that is also a specialist, which is the invariant stopping
 * the author of a mapping from reviewing it. This is the "Rockin-Robin as a hat on the factory"
 * architecture expressed in the state machine rather than in prose.
 */
const MAPPER_ID = "ssm-factory";
const MAPPER_CONTAINER = process.env.AKCM_MAPPER_CONTAINER ?? "rr-accept-ssm-mapper";

const REQUIREMENT = process.argv[2] ?? "S-1";
const REQ_DESC = process.argv[3] ?? "Resource Allowlist — an explicit enumeration of permitted resources";
const FACTS = process.env.AKCM_FACTS ?? "(no measured facts supplied)";

// All four are billed, at different rates. Summing only input+output understates a run badly:
// a single dispatch was observed creating 25,247 cache tokens against 9 output tokens.
const spend = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, dispatches: 0 };

async function dispatch(container: string, prompt: string): Promise<string> {
  requireHostConfig();
  const sshKey = resolveSpecialistKey(container);
  // Prompt goes over STDIN, never as an argv. A SYNTHESIZE turn carries every contribution
  // (~15KB) and exceeded the shell argument limit as an argument; stdin also keeps prompt text
  // out of `ps`/`docker top` on the host.
  const remote =
    `docker exec -i -u isme -w /home/isme -e AKCM_MAX_TURNS=${MAX_TURNS} ${container} ` +
    `node /home/isme/sdk_runner_v2.js -`;
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("ssh", ["-i", sshKey, "-o", "BatchMode=yes", VPS!, remote]);
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("dispatch timed out")); }, 900_000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out) : reject(new Error(`ssh exit ${code}: ${err.slice(-300)}`));
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
  for (const line of stdout.split("\n").reverse()) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const got = JSON.parse(s);
      if (got.event === "final") {
        if (!got.ok) throw new Error(`dispatch failed: ${got.subtype ?? "unknown"}`);
        const u = got.usage ?? {};
        spend.input += u.input_tokens ?? 0;
        spend.output += u.output_tokens ?? 0;
        spend.cacheCreate += u.cache_creation_input_tokens ?? 0;
        spend.cacheRead += u.cache_read_input_tokens ?? 0;
        spend.dispatches += 1;
        return String(got.text ?? "").trim();
      }
    } catch {
      /* not the final line */
    }
  }
  throw new Error("no final event from the runner");
}

// Sources are PINNED into each expert's .grounding-cache/ (gitignored, never vendored into the
// repo). Citing a live page means an anchor can rot: the kernel-lockdown specialist had to scrape
// kernel_lockdown(7) to find its section headings were not what it expected. An anchor against a
// pinned snapshot is checkable by a reader; one against a live page may not be.
const PINNED_SOURCES =
  "Your authoritative sources are PINNED as local snapshots in ~/.grounding-cache/ (see " +
  "PINNED.txt for the snapshot time). Read those files and cite anchors against THEM. Do not " +
  "rely on a live fetch for an anchor — page structure changes and an anchor naming a heading " +
  "that no longer exists cannot be checked by a reader.";

const NO_SELF_PROBE =
  "Do NOT probe your own container: you run under gVisor, which reports a reimplemented kernel " +
  "(4.19.0-gvisor, no cgroup2 in /proc/filesystems, no /sys/kernel/security/lsm). A probe there " +
  "measures the sandbox and returns a false negative for primitives the host fully supports.";

function contributePrompt(primitive: string): string {
  return `Rockin-Robin CONTRIBUTE turn — ATF requirement ${REQUIREMENT}: ${REQ_DESC}
Your primitive: ${primitive}

MEASURED kernel facts (the host's real kernel, taken today):
${FACTS}

${PINNED_SOURCES}

${NO_SELF_PROBE}

State in 4-6 sentences what YOUR primitive can or cannot enforce for this requirement, with a
specific checkable anchor (a man-page section heading or a kernel source file+symbol — never a bare
page URL). A CANNOT is a first-class result, not a failure. Do NOT write the mapping: another
participant synthesizes from all contributions.`;
}

function synthesizePrompt(contributions: Record<string, string>): string {
  const body = Object.entries(contributions)
    .map(([id, text]) => `### ${id}\n${text}`)
    .join("\n\n");
  return `Rockin-Robin SYNTHESIZE turn — ATF requirement ${REQUIREMENT}: ${REQ_DESC}

You are the MAPPER, applying the CSA Security-Standards-Mapping methodology (engine B2 supportive +
CSA gap translation — the standing default). You wrote none of the contributions below and you will
NOT vote on your own candidate.

Specialist contributions:

${body}

MEASURED kernel facts:
${FACTS}

${PINNED_SOURCES}

Synthesize exactly ONE candidate mapping. Per the factory's method, every result carries its
evidence. Produce exactly:

VERDICT: CAN or CANNOT
PRIMITIVE_FAMILY: the single family this maps to
ANCHOR: a specific checkable anchor, never a bare page URL
KERNEL_VERSION_MEASURED: a kernel this was observed on, or the word none
KERNEL_VERSION_MIN: a version, or the literal unverified. Never a version inferred from a
    changelog — an unmeasured version is a fabricated citation.
VERIFICATION: the concrete check that would demonstrate or falsify this claim
RATIONALE: 3-5 sentences, including why the other primitives are NOT the better fit`;
}

function reviewPrompt(candidate: string): string {
  return `Rockin-Robin REVIEW turn — ATF requirement ${REQUIREMENT}.

Your briefing makes you an adversarial reviewer: try to REFUTE this candidate, not confirm it by
default. A refutation must be evidence-backed — disagreement without a demonstration is not one.

--- CANDIDATE ---
${candidate}
--- END CANDIDATE ---

Attack specifically: a stretched requirement; a mechanism that does not actually ENFORCE what is
claimed; a claim your own primitive covers better; an anchor that does not support the verdict when
read; a version or ABI claim exceeding what was measured.

${PINNED_SOURCES}

${NO_SELF_PROBE}

Produce exactly:
VOTE: confirm or revise
NOTE: one or two sentences. If revise, name the specific defect. If confirm, name what you attacked
and why the attack failed.`;
}

/**
 * AICM preflight — re-audited before EVERY mapping run (owner requirement, 2026-07-30).
 *
 * The point is not ceremony. Every control below regressed at least once today: the experts ran on
 * runc until they were moved; the runner shipped with `allowedTools: []` and `bypassPermissions`,
 * which is safe only by accident; container recreation silently deleted the runner; and gVisor's
 * netstack broke API access entirely. A claim of compliance made yesterday is not evidence about
 * today's estate.
 *
 * Restrictions that are self-imposed get lifted; the ones that stop us breaking AICM policy do not.
 * A failure here REFUSES the run rather than warning — a mapping produced by a non-compliant chain
 * is worse than no mapping, because it looks like evidence.
 */
async function preflight(containers: string[]): Promise<void> {
  requireHostConfig();
  const failures: string[] = [];
  const ok = (label: string, detail: string) => console.log(`  PASS  ${label}  ${detail}`);
  const bad = (label: string, detail: string) => {
    console.log(`  FAIL  ${label}  ${detail}`);
    failures.push(`${label}: ${detail}`);
  };

  for (const c of containers) {
    const sshKey = resolveSpecialistKey(c);
    const q = async (cmd: string): Promise<string> => {
      try {
        const { stdout } = await execFileAsync("ssh", ["-i", sshKey, "-o", "BatchMode=yes", VPS!, cmd], {
          timeout: 60_000,
        });
        return stdout.trim();
      } catch {
        return "";
      }
    };

    // AIS-13 — agent-generated code must not execute on a runtime sharing the host kernel.
    const runtime = await q(`docker inspect -f '{{.HostConfig.Runtime}}' ${c}`);
    runtime.startsWith("runsc")
      ? ok("AIS-13 sandbox", `${c} on ${runtime}`)
      : bad("AIS-13 sandbox", `${c} runtime is '${runtime || "unknown"}', not gVisor`);

    // IAM-18 / least privilege — the tool ALLOWLIST is the control. An empty list with
    // bypassPermissions is safe only until someone grants a tool.
    const tools = await q(
      `docker exec -u isme ${c} sh -lc "grep -c 'allowedTools: \\[\"WebFetch\"\\]' /home/isme/sdk_runner_v2.js 2>/dev/null || echo 0"`,
    );
    tools === "1"
      ? ok("IAM-18 tool allowlist", `${c} runner pins WebFetch only`)
      : bad("IAM-18 tool allowlist", `${c} runner missing or not the compliant v2 (grep=${tools || "?"})`);

    // A half-authenticated estate fails mid-round and bills for the turns it did complete.
    const creds = await q(
      `docker exec -u isme ${c} sh -lc "test -s ~/.claude/.credentials.json && echo yes || echo no"`,
    );
    creds === "yes" ? ok("credentials", `${c}`) : bad("credentials", `${c} has none`);

    // Citation integrity — anchors must resolve against a pinned snapshot, not a live page.
    const pinned = await q(
      `docker exec -u isme ${c} sh -lc "ls ~/.grounding-cache/*.html 2>/dev/null | wc -l"`,
    );
    Number(pinned) > 0
      ? ok("pinned sources", `${c} has ${pinned} snapshot(s)`)
      : bad("pinned sources", `${c} has no pinned sources — anchors would cite live pages`);
  }

  if (failures.length) {
    throw new Error(
      `AICM preflight FAILED (${failures.length}) — refusing to dispatch:\n  - ` +
        failures.join("\n  - "),
    );
  }
  console.log("  preflight clean — estate is compliant for this run\n");
}

async function main(): Promise<void> {
  let state: RockinRobinState = initRockinRobin(SPECIALISTS, MAPPER_ID, { threshold: 2, maxRounds: 2 });
  let supervisor = initSupervisor("rr-akcm", 3);
  const outDir = join("docs", "akcm-rounds", REQUIREMENT);
  mkdirSync(outDir, { recursive: true });
  const audit: unknown[] = [];
  const transcript: Record<string, string> = {};

  console.log(`ATF ${REQUIREMENT} — round-robin: ${SPECIALISTS.length} specialists, mapper=${MAPPER_ID}`);
  console.log("AICM preflight (re-audited before every mapping run):");
  await preflight([...Object.values(CONTAINERS), MAPPER_CONTAINER]);

  let guard = 0;
  while (!isDone(state) && guard++ < 40) {
    const before = { phase: state.phase, round: state.round };
    const tick = await tickRockinRobin(
      state,
      `${REQUIREMENT}: ${REQ_DESC}`,
      supervisor,
      async (ctx) => {
        // TurnContext is a FLAT discriminated union — role/phase/specialistId directly on it.
        const who = ctx.role === "mapper" ? ctx.mapperId : ctx.specialistId;
        const container = ctx.role === "mapper" ? MAPPER_CONTAINER : CONTAINERS[ctx.specialistId];
        console.log(`  [${ctx.phase} r${ctx.round}] ${ctx.role}:${who} -> ${container}`);

        if (ctx.phase === "CONTRIBUTE") {
          const text = await dispatch(container, contributePrompt(ctx.primitive));
          transcript[`r${ctx.round}:contribute:${ctx.specialistId}`] = text;
          return { ok: true, turn: { kind: "contribute", text } };
        }
        if (ctx.phase === "SYNTHESIZE") {
          // The mapper receives EVERY specialist's contribution — this is the passoff that a
          // parallel fan-out cannot produce.
          const contributions = Object.fromEntries(
            ctx.contributions.map((c) => [`${c.specialistId} (${c.primitive})`, c.text]),
          );
          const candidate = await dispatch(container, synthesizePrompt(contributions));
          transcript[`r${ctx.round}:synthesize`] = candidate;
          return { ok: true, turn: { kind: "synthesize", candidate } };
        }
        const text = await dispatch(container, reviewPrompt(ctx.candidate));
        transcript[`r${ctx.round}:review:${ctx.specialistId}`] = text;
        const verdict = /VOTE:\s*confirm/i.test(text) ? "confirm" : "revise";
        return { ok: true, turn: { kind: "review", verdict, note: text.slice(0, 400) } };
      },
      new Date().toISOString(),
      "work/akcm",
      (e) => audit.push(e),
    );

    state = tick.state;
    supervisor = tick.supervisor;
    if (tick.humanEscalation) {
      console.log(`  ESCALATED: ${JSON.stringify(tick.humanEscalation)}`);
      break;
    }
    if (state.phase !== before.phase) console.log(`  => phase ${before.phase} -> ${state.phase}`);
  }

  // Independence is STATED, never implied by the vote count.
  const independence = assessIndependence(
    SPECIALISTS.map((s) => ({ id: s.id, account: "shared", model: "shared", image: "expert-base" })),
  );

  writeFileSync(join(outDir, "state.json"), JSON.stringify(state, null, 2));
  writeFileSync(join(outDir, "audit.json"), JSON.stringify(audit, null, 2));
  writeFileSync(join(outDir, "transcript.json"), JSON.stringify(transcript, null, 2));
  writeFileSync(join(outDir, "independence.json"), JSON.stringify(independence, null, 2));

  console.log(`\nstatus : ${state.status}`);
  console.log(`phase  : ${state.phase}   round ${state.round}/${state.maxRounds}`);
  console.log(`votes  : ${state.votes.map((v) => `${v.specialistId}=${v.verdict}`).join(", ") || "none"}`);
  // Rates are a STATED ASSUMPTION, not a measurement — edit RATES if the plan differs.
  const RATES = { input: 5, output: 25, cacheCreate: 6.25, cacheRead: 0.5 }; // USD per 1M tokens
  const usd =
    (spend.input * RATES.input + spend.output * RATES.output +
     spend.cacheCreate * RATES.cacheCreate + spend.cacheRead * RATES.cacheRead) / 1_000_000;
  console.log(
    `spend  : ${spend.dispatches} dispatches | in=${spend.input} out=${spend.output} ` +
      `cache_create=${spend.cacheCreate} cache_read=${spend.cacheRead}`,
  );
  console.log(`cost   : ~$${usd.toFixed(4)} (rates assumed, not measured — see RATES in this script)`);
  writeFileSync(join(outDir, "spend.json"), JSON.stringify({ ...spend, usd, rates: RATES }, null, 2));
  console.log(`written: ${outDir}/`);
  console.log(`\nindependence: ${JSON.stringify(independence)}`);
  if (state.status === "consensus") {
    console.log(
      "NOTE: participants share account, image and model — these confirms are CORRELATED.\n" +
        "Consensus here means 'survived structured adversarial review', NOT independent confirmation.",
    );
  }
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
