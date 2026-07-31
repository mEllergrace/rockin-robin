// build-ok: rr_akcm_round.ts runs a full CONTRIBUTE/SYNTHESIZE/REVIEW round to CREATE a mapping.
// This does not create mappings — it repairs the CITATIONS on mappings that already exist, which
// is a different job with a different cost profile and a different acceptance test. AKCM-v2 already
// owns the audit (scripts/proof_of_grounding_audit.py) and the schema gate
// (scripts/validate_catalog.py); this only produces the anchors those tools demand.
//
// The problem, measured with AKCM-v2's own audit: 70 citations, **36 FAIL, 0 VERIFIED**. A FAIL is
// a bare page-level URL — nothing proving the CAN/CANNOT verdict came from reading the source. That
// is precisely what HANDOFF-expert-grounding-2026-07-26.md was raised about:
//
//   "are the experts on each linux primitive actually downloading and reading the code they are
//    supposed to be experts on? ... it's correlation... not proof."
//
// COST CONTROL: batched ONE DISPATCH PER EXPERT carrying all of that expert's failing controls, not
// one dispatch per citation. 6 dispatches instead of 35, and each expert's context/cache loads once.
// No retries anywhere.
//
// ACCEPTANCE, applied inline: a returned anchor is only accepted if it RESOLVES in that expert's
// pinned snapshot. An anchor that cannot be found is dropped, not written — otherwise this would
// swap an honest bare URL for a plausible-looking fabrication, which is strictly worse.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveSpecialistKey } from "./rr_specialist_access.ts";

// No default, checked lazily at each call site. SSH_KEY is resolved per-container by
// resolveSpecialistKey(), not read as one shared constant (GH #4).
const VPS = process.env.AKCM_VPS;
function requireHost(): string {
  if (!VPS) {
    throw new Error("AKCM_VPS must be set (no default host is shipped here)");
  }
  return VPS;
}
const WORK = process.env.AKCM_WORK ?? "/private/tmp/claude-501/-Users-isme-Software-projectMan/22c98245-81ca-4618-bac7-74cdf51e5338/scratchpad/reanchor_work.json";
const OUT = process.env.AKCM_OUT ?? "/private/tmp/claude-501/-Users-isme-Software-projectMan/22c98245-81ca-4618-bac7-74cdf51e5338/scratchpad/reanchor_out";

/** primitive name in the catalog -> the container that owns it. */
const CONTAINER: Record<string, string> = {
  landlock: "expert-landlock",
  seccomp: "expert-seccomp-bpf",
  cgroups: "expert-cgroups",
  capabilities: "expert-capabilities",
  lsm: "expert-lsm",
  lockdown: "expert-kernel-lockdown",
};

const spend = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, dispatches: 0 };

async function dispatch(container: string, prompt: string): Promise<string> {
  const vps = requireHost();
  const sshKey = resolveSpecialistKey(container);
  const remote =
    `docker exec -i -u isme -w /home/isme -e AKCM_MAX_TURNS=20 ${container} ` +
    `node /home/isme/sdk_runner_v2.js -`;
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-i", sshKey, "-o", "BatchMode=yes", vps, remote]);
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("timeout")); }, 900_000);
    child.stdout.on("data", (d) => { out += d; });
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
        } catch { /* not final */ }
      }
      resolve("");
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/** Does this anchor actually appear in the expert's pinned snapshot? A grep, not a judgement. */
async function resolves(container: string, anchor: string): Promise<boolean> {
  const token =
    anchor.match(/[\w/]+\.[ch]:[A-Za-z_]\w+/)?.[0] ??            // source file:symbol
    anchor.match(/#([\w-]{4,})/)?.[1] ??                          // url fragment
    anchor.match(/[A-Z][A-Z_]{4,}/)?.[0] ??                       // CONSTANT
    anchor.split(/\s+/).filter((w) => w.length > 6)[0];
  if (!token) return false;
  const vps = requireHost();
  const sshKey = resolveSpecialistKey(container);
  const remote =
    `docker exec -u isme ${container} sh -lc "grep -ril ${JSON.stringify(token)} ` +
    `/home/isme/.grounding-cache/ 2>/dev/null | head -1"`;
  return new Promise((res) => {
    const c = spawn("ssh", ["-i", sshKey, "-o", "BatchMode=yes", vps, remote]);
    let o = "";
    c.stdout.on("data", (d) => { o += d; });
    c.on("close", () => res(o.trim().length > 0));
  });
}

interface Job { control: string; stem: string; title: string; pillar: string; mechanism: string }

function prompt(primitive: string, jobs: Job[]): string {
  const body = jobs
    .map((j, i) => `${i + 1}. ${j.control} — "${j.title}" (pillar: ${j.pillar})\n   claimed mechanism: ${j.mechanism}`)
    .join("\n\n");
  return `You are the ${primitive} specialist. Each mapping below currently cites a BARE PAGE URL,
which proves nothing about where the verdict came from. Replace each with a SPECIFIC, CHECKABLE
anchor.

Read your PINNED snapshots in ~/.grounding-cache/ and take the anchor FROM THEM. Do not rely on a
live fetch and do not rely on priors — an anchor naming a section that is not in the snapshot cannot
be checked by a reader, and will be rejected.

An acceptable anchor is one of:
  * a URL with a real fragment that exists in the snapshot, e.g.
    https://docs.kernel.org/userspace-api/landlock.html#ipc-scoping
  * a kernel source file+symbol, e.g. security/landlock/fs.c:landlock_add_fs_rule

NOT acceptable: a bare page URL; a fragment you have not seen in the snapshot; a generic
whole-page anchor used for every control regardless of the claim.

The anchor must support THIS control's specific claim, not the primitive in general.

Controls:

${body}

Answer with one line per control and nothing else:

<CONTROL-ID> | <anchor> | <one clause on what that anchor says that supports this claim>

If you cannot find a specific anchor in your snapshot for a control, write:
<CONTROL-ID> | NONE | <why the snapshot does not support a specific anchor here>
A NONE is a legitimate answer and far better than inventing one.`;
}

async function main(): Promise<void> {
  const work: Record<string, Job[]> = JSON.parse(readFileSync(WORK, "utf8"));
  mkdirSync(OUT, { recursive: true });
  const accepted: Record<string, { control: string; anchor: string; why: string }[]> = {};
  let acceptedN = 0, droppedN = 0, noneN = 0;

  for (const [primitive, jobs] of Object.entries(work)) {
    const container = CONTAINER[primitive];
    if (!container) { console.log(`no container for ${primitive}`); continue; }
    console.log(`\n--- ${primitive} (${jobs.length} controls) -> ${container} ---`);
    const raw = await dispatch(container, prompt(primitive, jobs));
    writeFileSync(join(OUT, `${primitive}.txt`), raw);
    accepted[primitive] = [];

    for (const line of raw.split("\n")) {
      // Tolerate leading list numbering ("4. TVM-11 | ..."), bullets, and bold markers. The
      // experts answer correctly but format as a numbered list; rejecting that was a parser bug
      // that silently discarded good work.
      const m = line.match(/^\s*(?:[-*]\s*)?(?:\d+[.)]\s*)?\**\s*([A-Z][A-Z&]{1,3}-\d{2})\**\s*\|\s*(.+?)\s*\|\s*(.*)$/);
      if (!m) continue;
      const [, control, anchor, why] = m;
      if (/^NONE$/i.test(anchor)) {
        console.log(`  ${control}: NONE — ${why.slice(0, 80)}`);
        noneN++;
        continue;
      }
      const ok = await resolves(container, anchor);
      if (ok) {
        accepted[primitive].push({ control, anchor, why });
        acceptedN++;
        console.log(`  ${control}: ACCEPTED  ${anchor.slice(0, 78)}`);
      } else {
        droppedN++;
        console.log(`  ${control}: DROPPED (anchor not found in pinned snapshot)  ${anchor.slice(0, 60)}`);
      }
    }
  }

  writeFileSync(join(OUT, "accepted.json"), JSON.stringify(accepted, null, 2));
  const RATES = { input: 5, output: 25, cacheCreate: 6.25, cacheRead: 0.5 };
  const usd = (spend.input * RATES.input + spend.output * RATES.output +
    spend.cacheCreate * RATES.cacheCreate + spend.cacheRead * RATES.cacheRead) / 1_000_000;
  writeFileSync(join(OUT, "spend.json"), JSON.stringify({ ...spend, usd, rates: RATES }, null, 2));

  console.log(`\n=== accepted ${acceptedN} | dropped ${droppedN} (anchor unresolvable) | NONE ${noneN} ===`);
  console.log(`spend: ${spend.dispatches} dispatches in=${spend.input} out=${spend.output} ` +
    `cache_create=${spend.cacheCreate} cache_read=${spend.cacheRead}`);
  console.log(`cost : ~$${usd.toFixed(4)} (rates assumed)`);
  console.log(`out  : ${OUT}/accepted.json`);
}

main().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
