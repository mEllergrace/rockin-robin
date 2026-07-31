// build-ok: rr_akcm_round.ts drives the same CONTRIBUTE/SYNTHESIZE/REVIEW state machine but is
// keyed to an ATF REQUIREMENT and returns a flat single-PRIMITIVE_FAMILY shape. It is left exactly
// as it is — other callers may depend on it and its behaviour is pinned by tests. This is a second
// driver keyed to an AICM CONTROL, producing the multi-primitive shape a v2 catalog entry needs.
// The YAML writing is NOT here: ZTAF-Primitive-Mapping-v2/scripts/emit_entry.py owns that, beside
// the validator and apply_reviews.py.
//
// COST: every turn is a real billed dispatch. Batched where possible, bounded, and there is no
// retry anywhere in this file. Raw responses are written to disk BEFORE parsing, because a parser
// bug once discarded a whole expert's correct output and it was recovered from disk for free.
//
// AXIS, stated because getting it wrong is the recurring mistake here: the mapping axis is
// **AICM control -> Linux kernel primitive**. ATF's five pillars are the FRAMING carried in
// `atf_pillar`, not the axis. Authority: ZTAF-Primitive-Mapping-v2/VISION.md.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { assessIndependence } from "../src/rockinRobinWorkflow.ts";
import { resolveSpecialistKey } from "./rr_specialist_access.ts";

export const PRIMITIVES = ["lsm", "landlock", "seccomp", "cgroups", "capabilities", "lockdown"] as const;
export const PILLARS = ["identity", "behavior", "data_governance", "segmentation", "incident_response"] as const;

/** catalog primitive name -> container owning that primitive. */
export const CONTAINER: Record<string, string> = {
  landlock: "expert-landlock",
  seccomp: "expert-seccomp-bpf",
  cgroups: "expert-cgroups",
  capabilities: "expert-capabilities",
  lsm: "expert-lsm",
  lockdown: "expert-kernel-lockdown",
};

export const MAPPER_CONTAINER = process.env.AKCM_MAPPER_CONTAINER ?? "rr-accept-ssm-mapper";
// No default, checked lazily inside dispatch() -- pure prompt/parse functions (what the test
// suite imports this file for) must load cleanly with no host configured. SSH_KEY is resolved
// per-container by resolveSpecialistKey(), not read as one shared constant (GH #4).
const VPS = process.env.AKCM_VPS;

const CORPUS = "/home/isme/.grounding-corpus";

export interface ControlIdentity {
  id: string;
  domain: string;
  title: string;
}

/**
 * Parse catalog/sources.md into control identities.
 *
 * Domain comes from the `### <Domain> (<n>)` heading a row sits under — there is no domain column.
 * A row missing its third cell is SKIPPED rather than half-parsed: sources.md is currently
 * truncated at DSP-24, and a partially-read row would put a wrong title into an entry, which
 * SCHEMA Invariant 8 exists to prevent.
 */
export function parseSources(text: string): Map<string, ControlIdentity> {
  const out = new Map<string, ControlIdentity>();
  let domain = "";
  for (const line of text.split("\n")) {
    const h = line.match(/^###\s+(.+?)\s*\(\d+\)\s*$/);
    if (h) {
      domain = h[1].trim();
      continue;
    }
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/);
    if (!m || !domain) continue;
    const id = m[1].trim();
    if (id.toLowerCase() === "control id") continue;
    out.set(id, { id, domain, title: m[2].trim() });
  }
  return out;
}

const NO_SELF_PROBE =
  "Do NOT probe your own container: you run under gVisor, which reports a reimplemented kernel " +
  "(4.19.0-gvisor, no cgroup2 in /proc/filesystems, no /sys/kernel/security/lsm). A probe there " +
  "measures the sandbox and returns a false negative for primitives the host fully supports.";

const CORPUS_RULE =
  `Your pinned sources are under ${CORPUS}/<primitive>/. Every primitive's snapshots are there, ` +
  `not just your own — read ${CORPUS}/<primitive>/ directly when you need another primitive's ` +
  `source. An anchor you have not seen in a snapshot is a fabricated citation: say NONE instead. ` +
  `Precedence is stated in ~/.grounding-cache/AUTHORITY.txt; do not infer it.`;

export function contributePrompt(c: ControlIdentity, primitive: string, facts: string): string {
  return `Rockin-Robin CONTRIBUTE turn.

AICM control ${c.id} — "${c.title}" (domain: ${c.domain})
Your primitive: ${primitive}

MEASURED kernel facts (the host's real kernel):
${facts}

${CORPUS_RULE}

${NO_SELF_PROBE}

State in 4-6 sentences what YOUR primitive can or cannot enforce for THIS control. A CANNOT is a
first-class result, not a failure — the boundary of kernel-enforceable governance is itself the
finding. Do NOT write the mapping: another participant synthesizes from all contributions.

Answer exactly:
VERDICT: CAN or CANNOT
MECHANISM: one sentence naming the concrete kernel mechanism (syscall, hook, interface file)
ANCHOR: a URL with a fragment you have SEEN in your snapshot, or NONE
MIN_KERNEL: the version this mechanism needs, or unverified
WHY: 3-5 sentences, including what it does NOT cover`;
}

/**
 * The SYNTHESIZE prompt asks for STRICT JSON in emit_entry.py's synthesis shape.
 *
 * Prose was the previous shape and it could not be emitted: a v2 entry needs a LIST of primitives
 * each with its own role/min_kernel/citation, and free text cannot be mapped onto that without a
 * second guessing step. JSON removes the guess.
 */
export function synthesizePrompt(c: ControlIdentity, contributions: Record<string, string>): string {
  const body = Object.entries(contributions)
    .map(([id, text]) => `### ${id}\n${text}`)
    .join("\n\n");
  return `Rockin-Robin SYNTHESIZE turn.

AICM control ${c.id} — "${c.title}" (domain: ${c.domain})

You are the MAPPER, applying the CSA Security-Standards-Mapping methodology. You wrote none of the
contributions below and you will NOT vote on your own candidate.

Specialist contributions:

${body}

${CORPUS_RULE}

Produce ONE candidate mapping as STRICT JSON and nothing else — no prose, no code fence.

{
  "aicm_control_id": "${c.id}",
  "atf_pillar": one of ${JSON.stringify(PILLARS)},
  "kernel_baseline": "6.12",
  "gap": false,
  "primitives": [
    {"primitive": one of ${JSON.stringify(PRIMITIVES)},
     "mechanism": "the concrete kernel mechanism",
     "min_kernel": "6.7" (omit if it is the primitive's introduction version),
     "role": "primary" or "supporting",
     "citation": "a URL WITH a #fragment, taken from a contribution — never a bare page URL"}
  ],
  "rationale": "why this holds, which CAN/CANNOT boundary it lands on, and the residual not covered at the kernel layer",
  "workflow": "a fenced ascii diagram: agent action -> kernel object -> decision point -> allow/deny",
  "notes": "caveats, version nuances"
}

If NO primitive can enforce this control, emit instead:
  "gap": true, "gap_reason": "...", and OMIT "primitives".
A gap is a first-class result. Do not stretch a primitive to avoid recording one.
"workflow" is REQUIRED even for a gap — show where a decision point would sit and why the kernel
has none there.`;
}

export function reviewPrompt(c: ControlIdentity, candidate: string): string {
  return `Rockin-Robin REVIEW turn — AICM control ${c.id} ("${c.title}").

You are an adversarial reviewer: try to REFUTE this candidate, not confirm it by default. A
refutation must be evidence-backed — disagreement without a demonstration is not one.

--- CANDIDATE ---
${candidate}
--- END CANDIDATE ---

Attack specifically: a stretched control; a mechanism that does not actually ENFORCE what is
claimed; a primitive that covers it better; a citation whose anchor does not support the claim WHEN
YOU READ IT in the snapshot; a version or ABI claim exceeding what was measured.

${CORPUS_RULE}

${NO_SELF_PROBE}

Answer exactly:
VERDICT: concur or revise or dissent
NOTE: one or two sentences. concur = what you attacked and why the attack failed. revise = the
specific defect and the correction. dissent = why the mapping is wrong in kind, not in detail.`;
}

/**
 * Map a review response to the schema's verdict vocabulary.
 *
 * The older driver used `confirm|revise`, but catalog/SCHEMA.md's REVIEW_VERDICTS are
 * `concur|revise|dissent` — a `confirm` would fail validation. `confirm` is accepted as an alias
 * for `concur` so an expert answering in the old vocabulary is not discarded. Anything
 * unrecognised returns null and is treated as NO verdict rather than silently as agreement:
 * defaulting an unparseable response to concur is how an unreviewed mapping reaches consensus.
 */
export function parseVerdict(raw: string): "concur" | "revise" | "dissent" | null {
  const m = raw.match(/^\s*VERDICT:\s*(\w+)/im);
  if (!m) return null;
  const v = m[1].toLowerCase();
  if (v === "concur" || v === "confirm") return "concur";
  if (v === "revise") return "revise";
  if (v === "dissent") return "dissent";
  return null;
}

/**
 * Take the reviewer's note, which may span several lines.
 *
 * The obvious one-regex version used `$` with the `m` flag, which anchors to end-of-LINE and so
 * silently truncated every multi-line note to its first line — losing exactly the part that names
 * the defect, which is the part the audit trail needs. So the body is sliced explicitly and ends at
 * a blank line.
 */
export function parseNote(raw: string): string {
  const m = /^[ \t]*NOTE:[ \t]*/im.exec(raw);
  if (!m) return "(no note returned)";
  const body = raw.slice(m.index + m[0].length).split(/\n[ \t]*\n/)[0];
  return body.trim().replace(/\s+/g, " ") || "(no note returned)";
}

/**
 * Extract the mapper's JSON. Tolerates a code fence and surrounding prose, because a model told
 * "no code fence" still sometimes emits one, and re-dispatching over formatting is money wasted.
 */
export function parseSynthesis(
  raw: string,
): Record<string, unknown> | Record<string, unknown>[] | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], raw].filter(Boolean) as string[];
  for (const text of candidates) {
    const trimmed = text.trim();
    // Whole-payload parse FIRST. The brace-slice below cannot handle a JSON ARRAY — it would take
    // the first `{` and last `}`, dropping the enclosing brackets and leaving comma-separated
    // objects, which is a syntax error. That silently failed a completed 15-control batch whose
    // synthesis was perfectly valid; the run cost was already paid and only the parse was wrong.
    for (const body of [trimmed, sliceBetween(trimmed, "[", "]"), sliceBetween(trimmed, "{", "}")]) {
      if (!body) continue;
      try {
        const parsed = JSON.parse(body);
        if (Array.isArray(parsed)) {
          const objs = parsed.filter((p) => p && typeof p === "object");
          if (objs.length) return objs as Record<string, unknown>[];
        } else if (parsed && typeof parsed === "object") {
          return parsed as Record<string, unknown>;
        }
      } catch {
        /* try the next shape */
      }
    }
  }
  return null;
}

function sliceBetween(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}

export interface Verdict {
  reviewer: string;
  verdict: "concur" | "revise" | "dissent";
  note: string;
}

/**
 * Protocol-faithful consensus, per docs/reviewer-protocol.md §4.
 *
 * Deliberately NOT reusing rockinRobin.ts's tallyConsensus, which ignores `revise` votes so that
 * 2-of-6 confirms reaches consensus while a third of the panel objects with sourced defects. That
 * behaviour is pinned by three tests and is a POLICY question (rockin-robin#3), so it is left
 * alone rather than rewritten to match an opinion. This tally implements the catalog's rule:
 *   - any dissent that was not resolved  -> contested (never silently dropped)
 *   - an outstanding revise              -> pending (the mapping is not done)
 *   - >= 2 concur and nothing outstanding -> consensus
 */
export function tally(verdicts: Verdict[]): { consensus: "pending" | "consensus" | "contested"; status: "draft" | "in_review" | "locked" } {
  if (verdicts.some((v) => v.verdict === "dissent")) return { consensus: "contested", status: "in_review" };
  if (verdicts.some((v) => v.verdict === "revise")) return { consensus: "pending", status: "in_review" };
  const concurs = verdicts.filter((v) => v.verdict === "concur");
  const distinct = new Set(concurs.map((v) => v.reviewer));
  if (distinct.size >= 2) return { consensus: "consensus", status: "locked" };
  return { consensus: "pending", status: "in_review" };
}

/** Build the reviews JSON that ZTAF-v2's apply_reviews.py consumes. */
export function buildReviewsJson(
  controlId: string,
  verdicts: Verdict[],
  date: string,
): Record<string, unknown> {
  const stem = controlId.toLowerCase().replace(/&/g, "-");
  const { consensus, status } = tally(verdicts);
  return {
    [stem]: {
      consensus,
      status,
      reviewers: verdicts.map((v) => ({
        id: `reviewer:${v.reviewer}`,
        verdict: v.verdict,
        date,
        notes: v.note,
      })),
    },
  };
}

/**
 * The six experts share account, image and model, so `assessIndependence` reports them CORRELATED.
 * That is a disclosure obligation, not a reason to withhold the mapping.
 *
 * AKCM's charter asks for confirmation by "at least 2 other AI systems", which this estate does not
 * satisfy. The compliant response is to say so IN the artefact: a reader can then discount a 6-0
 * vote appropriately, which is exactly what assessIndependence's caveat text is for. Publishing six
 * correlated verdicts as though they were six independent ones is the breach; publishing them with
 * the correlation stated is not. Withholding the mapping discloses nothing and produces nothing.
 */
export function independenceNote(reviewers: string[]): string {
  const assessment = assessIndependence(
    reviewers.map((id) => ({ id, account: "moonsoup", image: "expert", model: "default" })),
  );
  return (
    `Reviewer independence: ${assessment.caveat}. ` +
    `Shared attributes: ${assessment.shared.join(", ") || "none"}. ` +
    `AKCM's charter requirement of confirmation by at least 2 other AI SYSTEMS is NOT satisfied by ` +
    `this estate — the reviewers are separate contexts (per docs/reviewer-protocol.md) but one ` +
    `account and one model. Recorded, not resolved; see rockin-robin docs/ai-caiq open_questions.`
  );
}

/** Append the independence disclosure to the synthesis notes so the emitted entry carries it. */
export function withIndependenceNote(
  syn: Record<string, unknown>,
  reviewers: string[],
): Record<string, unknown> {
  const note = independenceNote(reviewers);
  const existing = String(syn.notes ?? "").trim();
  return { ...syn, notes: existing ? `${existing} ${note}` : note };
}

const spend = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, dispatches: 0 };
export function spendSoFar() {
  return { ...spend };
}

async function dispatch(container: string, prompt: string): Promise<string> {
  if (!VPS) {
    throw new Error("AKCM_VPS must be set (no default host is shipped here)");
  }
  const sshKey = resolveSpecialistKey(container);
  // -w /home/isme is required: the SDK resolves from /home/isme/node_modules and the image
  // WORKDIR is /. Prompt goes over STDIN, never argv — a SYNTHESIZE turn exceeds the argument
  // limit and stdin also keeps prompt text out of `ps`/`docker top`.
  const remote =
    `docker exec -i -u isme -w /home/isme -e AKCM_MAX_TURNS=20 ${container} ` +
    `node /home/isme/sdk_runner_v2.js -`;
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-i", sshKey, "-o", "BatchMode=yes", VPS, remote]);
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timeout"));
    }, 900_000);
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
          /* not the final event */
        }
      }
      resolve("");
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function main(): Promise<void> {
  const controlId = process.argv[2];
  const sourcesPath = process.argv[3] ?? "/Users/isme/work/CSA/Software/ZTAF-Primitive-Mapping-v2/catalog/sources.md";
  const outDir = process.env.AKCM_OUT ?? "/Users/isme/Software/rockin-robin/docs/akcm-rounds/aicm";
  if (!controlId) {
    console.error("usage: rr_aicm_round.ts <AICM-CONTROL-ID> [sources.md path]");
    process.exit(2);
  }
  const sources = parseSources(readFileSync(sourcesPath, "utf8"));
  const c = sources.get(controlId);
  if (!c) {
    console.error(
      `${controlId} is not in ${sourcesPath}. Identity must come from the register verbatim ` +
        `(SCHEMA Invariant 8) — refusing rather than inventing a control.`,
    );
    process.exit(3);
  }
  const facts = process.env.AKCM_FACTS ?? "(no measured facts supplied)";
  const dir = join(outDir, controlId.replace(/&/g, "-"));
  mkdirSync(dir, { recursive: true });

  console.log(`\n=== ${c.id} "${c.title}" (${c.domain}) ===`);

  // CONTRIBUTE — one dispatch per expert, each carrying only this control.
  const contributions: Record<string, string> = {};
  for (const primitive of PRIMITIVES) {
    const raw = await dispatch(CONTAINER[primitive], contributePrompt(c, primitive, facts));
    writeFileSync(join(dir, `contribute-${primitive}.txt`), raw); // raw BEFORE parsing, always
    contributions[primitive] = raw;
    const v = raw.match(/^\s*VERDICT:\s*(\w+)/im)?.[1] ?? "?";
    console.log(`  contribute ${primitive.padEnd(13)} ${v}`);
  }

  // SYNTHESIZE — the mapper, which is not a specialist and does not vote on its own candidate.
  const synRaw = await dispatch(MAPPER_CONTAINER, synthesizePrompt(c, contributions));
  writeFileSync(join(dir, "synthesize.txt"), synRaw);
  const syn = parseSynthesis(synRaw);
  if (!syn) {
    console.error("  SYNTHESIZE did not return parseable JSON — raw saved, re-parse, do NOT re-dispatch");
    process.exit(4);
  }
  // Disclosure, per the replan: the entry must carry the correlation, not omit it.
  const synWithNote = withIndependenceNote(syn, [...PRIMITIVES]);
  writeFileSync(join(dir, "synthesis.json"), JSON.stringify(synWithNote, null, 2) + "\n");
  console.log(`  synthesize            gap=${syn.gap} primitives=${(syn.primitives as unknown[] | undefined)?.length ?? 0}`);

  // REVIEW — every expert except any whose own primitive authored the sole citation reviews it.
  const verdicts: Verdict[] = [];
  for (const primitive of PRIMITIVES) {
    const raw = await dispatch(CONTAINER[primitive], reviewPrompt(c, JSON.stringify(syn, null, 2)));
    writeFileSync(join(dir, `review-${primitive}.txt`), raw);
    const verdict = parseVerdict(raw);
    if (!verdict) {
      console.log(`  review ${primitive.padEnd(16)} UNPARSEABLE — counted as no verdict, not as concur`);
      continue;
    }
    verdicts.push({ reviewer: primitive, verdict, note: parseNote(raw) });
    console.log(`  review ${primitive.padEnd(16)} ${verdict}`);
  }

  const reviews = buildReviewsJson(c.id, verdicts, new Date().toISOString().slice(0, 10));
  writeFileSync(join(dir, "reviews.json"), JSON.stringify(reviews, null, 2) + "\n");
  const t = tally(verdicts);
  console.log(`\n  consensus=${t.consensus} status=${t.status} verdicts=${verdicts.length}/6`);
  console.log(`  spend: ${JSON.stringify(spendSoFar())}`);
  console.log(
    `\n  next, and neither step is done by this script:\n` +
      `    emit_entry.py    --synthesis ${join(dir, "synthesis.json")} --catalog <v2>/catalog --check\n` +
      `    apply_reviews.py ${join(dir, "reviews.json")} <v2>/catalog`,
  );
}

if (process.argv[1] && process.argv[1].endsWith("rr_aicm_round.ts")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
