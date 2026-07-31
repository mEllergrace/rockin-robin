// build-ok: rr_aicm_round.ts does ONE control per round — 13 dispatches, measured at $6.12 for
// LOG-03. That shape is right for a contested control and wrong for a sweep. This is the batched
// shape the re-anchor round proved ($3.85 for 35 items): 13 dispatches for a WHOLE DOMAIN, because
// each expert's context and pinned sources load once instead of once per control. Every pure
// function it needs (parseSources, parseSynthesis, parseVerdict, parseNote, tally,
// buildReviewsJson, withIndependenceNote) is imported from rr_aicm_round.ts and already tested —
// nothing is reimplemented here.
//
// COST: 6 CONTRIBUTE + 1 SYNTHESIZE + 6 REVIEW = 13 dispatches per DOMAIN. No retries. Raw
// responses hit disk before parsing.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CONTAINER,
  MAPPER_CONTAINER,
  PILLARS,
  PRIMITIVES,
  buildReviewsJson,
  parseNote,
  parseSources,
  parseSynthesis,
  parseVerdict,
  tally,
  withIndependenceNote,
  type ControlIdentity,
  type Verdict,
} from "./rr_aicm_round.ts";
import { resolveSpecialistKey } from "./rr_specialist_access.ts";

// No default, checked lazily inside dispatch(). SSH_KEY is resolved per-container by
// resolveSpecialistKey(), not read as one shared constant (GH #4).
const VPS = process.env.AKCM_VPS;
const CORPUS = "/home/isme/.grounding-corpus";

const CORPUS_RULE =
  `Your pinned sources are under ${CORPUS}/<primitive>/ — EVERY primitive's, not just your own. ` +
  `An anchor you have not seen in a snapshot is a fabricated citation: write NONE instead.`;

const NO_SELF_PROBE =
  "Do NOT probe your own container: under gVisor it reports 4.19.0-gvisor with no cgroup2 and no " +
  "/sys/kernel/security/lsm, so a probe measures the sandbox and returns a false negative.";

/** Controls in one AICM domain, in register order. */
export function domainControls(sources: Map<string, ControlIdentity>, domain: string): ControlIdentity[] {
  return [...sources.values()].filter((c) => c.domain.toLowerCase() === domain.toLowerCase());
}

export function batchContributePrompt(primitive: string, controls: ControlIdentity[]): string {
  const list = controls.map((c, i) => `${i + 1}. ${c.id} — "${c.title}"`).join("\n");
  return `Rockin-Robin CONTRIBUTE turn — BATCHED over one AICM domain.

Your primitive: ${primitive}
Domain: ${controls[0].domain}

${CORPUS_RULE}

${NO_SELF_PROBE}

For EACH control below, say whether YOUR primitive can enforce it. **A CANNOT is a first-class
result and is expected to be the common answer in a process/governance domain** — do not stretch
your primitive to manufacture a CAN. A kernel primitive mediates syscalls and kernel objects; it
does not perform screening, training, agreements or policy authorship.

Controls:

${list}

Answer with ONE LINE PER CONTROL and nothing else:

<CONTROL-ID> | CAN or CANNOT | <mechanism, or "no kernel decision point"> | <anchor URL with #fragment, or NONE>`;
}

export function batchSynthesizePrompt(
  controls: ControlIdentity[],
  contributions: Record<string, string>,
): string {
  const body = Object.entries(contributions)
    .map(([id, text]) => `### ${id}\n${text}`)
    .join("\n\n");
  const ids = controls.map((c) => `${c.id} ("${c.title}")`).join(", ");
  return `Rockin-Robin SYNTHESIZE turn — BATCHED over one AICM domain.

Domain: ${controls[0].domain}
Controls: ${ids}

You are the MAPPER. You wrote none of the contributions and will not vote on your own candidates.

Specialist contributions (each specialist answered all controls):

${body}

Produce a STRICT JSON ARRAY — one object per control, in the order listed, and nothing else.

[{
  "aicm_control_id": "<id>",
  "atf_pillar": one of ${JSON.stringify(PILLARS)},
  "kernel_baseline": "6.12",
  "gap": true or false,
  "gap_reason": "<required IFF gap is true — why no kernel primitive mediates this>",
  "primitives": [ {"primitive": one of ${JSON.stringify(PRIMITIVES)}, "mechanism": "...",
                   "role": "primary" or "supporting",
                   "citation": "URL WITH a #fragment from a contribution"} ],
  "rationale": "which CAN/CANNOT boundary this lands on, and the residual not covered at the kernel layer",
  "workflow": "fenced ascii diagram; for a gap, show where a decision point WOULD sit and why the kernel has none",
  "notes": "caveats"
}]

Rules:
- If every specialist said CANNOT, the honest answer is "gap": true with "primitives" OMITTED.
  **A gap is a first-class result, not a failure** — it records the boundary of kernel-enforceable
  governance. In a process/governance domain most controls are expected to be gaps.
- Never emit a citation without a #fragment.
- "workflow" is REQUIRED on every object, gap included.`;
}

export function batchReviewPrompt(controls: ControlIdentity[], candidates: string): string {
  return `Rockin-Robin REVIEW turn — BATCHED over one AICM domain (${controls[0].domain}).

Try to REFUTE these candidates, not confirm them. A refutation must be evidence-backed.

Attack specifically: a gap claimed where your primitive actually CAN enforce something; a mapping
claimed where the mechanism does not really enforce it; a citation whose anchor does not support the
claim when you read it in the snapshot.

--- CANDIDATES ---
${candidates}
--- END CANDIDATES ---

${CORPUS_RULE}

${NO_SELF_PROBE}

Answer with ONE LINE PER CONTROL and nothing else:

<CONTROL-ID> | concur or revise or dissent | <one clause: what you attacked and why it held, or the specific defect>`;
}

/** Parse a batched one-line-per-control answer. Tolerates numbered-list prefixes. */
export function parseBatchLines(raw: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of raw.split("\n")) {
    const s = line.replace(/^\s*\d+[.)]\s*/, "").trim();
    if (!s.includes("|")) continue;
    const parts = s.split("|").map((p) => p.trim());
    const id = parts[0].replace(/^`|`$/g, "");
    if (!/^[A-Z&]{2,4}-\d{2}/.test(id)) continue;
    out.set(id, parts.slice(1));
  }
  return out;
}

const spend = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, dispatches: 0 };

async function dispatch(container: string, prompt: string): Promise<string> {
  if (!VPS) {
    throw new Error("AKCM_VPS must be set (no default host is shipped here)");
  }
  const sshKey = resolveSpecialistKey(container);
  const remote =
    `docker exec -i -u isme -w /home/isme -e AKCM_MAX_TURNS=${process.env.AKCM_MAX_TURNS ?? 24} ` +
    `${container} node /home/isme/sdk_runner_v2.js -`;
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-i", sshKey, "-o", "BatchMode=yes", VPS, remote]);
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timeout"));
    }, 1_500_000);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.on("close", () => {
      clearTimeout(timer);
      for (const line of out.split("\n").reverse()) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try {
          const g = JSON.parse(s);
          if (g.event === "final") {
            spend.input += g.usage?.input_tokens ?? 0;
            spend.output += g.usage?.output_tokens ?? 0;
            spend.cacheCreate += g.usage?.cache_creation_input_tokens ?? 0;
            spend.cacheRead += g.usage?.cache_read_input_tokens ?? 0;
            spend.dispatches += 1;
            return resolve(g.ok ? String(g.text ?? "") : "");
          }
        } catch {
          /* not final */
        }
      }
      resolve("");
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function main(): Promise<void> {
  const domain = process.argv[2];
  const sourcesPath =
    process.argv[3] ?? "/Users/isme/work/CSA/Software/ZTAF-Primitive-Mapping-v2/catalog/sources.md";
  const outRoot = process.env.AKCM_OUT ?? "/Users/isme/Software/rockin-robin/docs/akcm-rounds/aicm-batch";
  if (!domain) {
    console.error('usage: rr_aicm_batch.ts "<AICM domain name>" [sources.md]');
    process.exit(2);
  }
  const sources = parseSources(readFileSync(sourcesPath, "utf8"));
  const controls = domainControls(sources, domain);
  if (controls.length === 0) {
    console.error(
      `no controls found for domain "${domain}". Domain names come from sources.md '### <Domain> (n)' headings.`,
    );
    process.exit(3);
  }
  const dir = join(outRoot, domain.replace(/[^A-Za-z0-9]+/g, "-"));
  mkdirSync(dir, { recursive: true });
  console.log(`\n=== ${domain} — ${controls.length} controls, batched ===`);

  // RESUME, deliberately. A completed dispatch is money already spent; re-sending it because a
  // later phase failed is the one avoidable way to pay twice for the same answer. Any raw file
  // already on disk is reused verbatim.
  const contributions: Record<string, string> = {};
  for (const primitive of PRIMITIVES) {
    const cachePath = join(dir, `contribute-${primitive}.txt`);
    if (existsSync(cachePath)) {
      const cached = readFileSync(cachePath, "utf8");
      contributions[primitive] = cached;
      console.log(`  contribute ${primitive.padEnd(13)} REUSED from disk (${parseBatchLines(cached).size}/${controls.length})`);
      continue;
    }
    const raw = await dispatch(CONTAINER[primitive], batchContributePrompt(primitive, controls));
    writeFileSync(cachePath, raw);
    contributions[primitive] = raw;
    const lines = parseBatchLines(raw);
    const can = [...lines.values()].filter((p) => (p[0] ?? "").toUpperCase().startsWith("CAN") && !(p[0] ?? "").toUpperCase().startsWith("CANNOT")).length;
    console.log(`  contribute ${primitive.padEnd(13)} answered ${lines.size}/${controls.length}  CAN=${can}`);
  }

  const synPath = join(dir, "synthesize.txt");
  const synRaw = existsSync(synPath)
    ? readFileSync(synPath, "utf8")
    : await dispatch(MAPPER_CONTAINER, batchSynthesizePrompt(controls, contributions));
  if (!existsSync(synPath)) writeFileSync(synPath, synRaw);
  else console.log("  synthesize            REUSED from disk");
  const parsed = parseSynthesis(synRaw);
  const arr: Record<string, unknown>[] = Array.isArray(parsed)
    ? (parsed as Record<string, unknown>[])
    : parsed
      ? [parsed]
      : [];
  if (arr.length === 0) {
    console.error("  SYNTHESIZE returned nothing parseable — raw saved, RE-PARSE, do not re-dispatch");
    process.exit(4);
  }
  const withNotes = arr.map((s) => withIndependenceNote(s, [...PRIMITIVES]));
  writeFileSync(join(dir, "synthesis.json"), JSON.stringify(withNotes, null, 2) + "\n");
  const gaps = withNotes.filter((s) => s.gap === true).length;
  console.log(`  synthesize            ${withNotes.length} entries, ${gaps} gap / ${withNotes.length - gaps} mapped`);

  const perControl = new Map<string, Verdict[]>();
  for (const primitive of PRIMITIVES) {
    const rPath = join(dir, `review-${primitive}.txt`);
    const raw = existsSync(rPath)
      ? readFileSync(rPath, "utf8")
      : await dispatch(CONTAINER[primitive], batchReviewPrompt(controls, JSON.stringify(withNotes, null, 2)));
    if (!existsSync(rPath)) writeFileSync(rPath, raw);
    const lines = parseBatchLines(raw);
    let counted = 0;
    for (const [id, parts] of lines) {
      const verdict = parseVerdict(`VERDICT: ${parts[0]}`);
      if (!verdict) continue;
      if (!perControl.has(id)) perControl.set(id, []);
      perControl.get(id)!.push({ reviewer: primitive, verdict, note: parts[1] ?? parseNote(raw) });
      counted += 1;
    }
    console.log(`  review ${primitive.padEnd(16)} ${counted}/${controls.length} verdicts`);
  }

  const reviews: Record<string, unknown> = {};
  const summary: string[] = [];
  for (const c of controls) {
    const vs = perControl.get(c.id) ?? [];
    Object.assign(reviews, buildReviewsJson(c.id, vs, new Date().toISOString().slice(0, 10)));
    summary.push(`  ${c.id.padEnd(8)} ${tally(vs).consensus.padEnd(10)} (${vs.length} verdicts)`);
  }
  writeFileSync(join(dir, "reviews.json"), JSON.stringify(reviews, null, 2) + "\n");
  console.log("\n" + summary.join("\n"));
  console.log(`\n  spend: ${JSON.stringify(spend)}`);
  console.log(
    `\n  next:\n` +
      `    emit_entry.py --synthesis ${join(dir, "synthesis.json")} --catalog <v2>/catalog --check\n` +
      `    apply_reviews.py ${join(dir, "reviews.json")} <v2>/catalog`,
  );
}

if (process.argv[1] && process.argv[1].endsWith("rr_aicm_batch.ts")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
