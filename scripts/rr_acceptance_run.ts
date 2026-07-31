// build-ok: the pure half lives in rr_acceptance_lib.ts, instance lifecycle in
// remote_instance_bootstrap.py, workflow logic in packages/core. This file is only
// the I/O driver that composes them against a real host — it exists because an
// acceptance run has to be re-runnable and reviewable, not typed live at a prompt.
//
// GH #164/#175 acceptance: 1 orchestrator + 2 workers, two inputs and two outputs
// each, passes exchanged in different orders, the orchestrator switching a worker's
// active workflow by writing to that worker's input, a verdict computed from the
// workers' OWN execution logs, then teardown proved by an inventory diff.
//
// Spends ZERO agent tokens: every participant is a shell script in an alpine
// container. Nothing here starts `claude`.

import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  diffExecution, expectedSequence, nextWorkflowFromOutputs, setActiveWorkflow, validateInstanceManifest,
  validateParticipantIsolation, reconcileExecution, issueNonce, authorizeTransition, assessIndependence,
  classifyStatus, type DispatchRecord,
} from "../src/index.ts";
import { loadBlocks } from "./rr_validate_workflows.ts";
import { validateComposition } from "../src/index.ts";
import { ACCEPTANCE_PLAN, ACCEPTANCE_TRANSITIONS, buildWorkerScript, orchestratorManifest, parseExecutedLog, workerManifest } from "./rr_acceptance_lib.ts";

// No default: checked lazily inside ssh()/bootstrap() rather than at module load.
const VPS = process.env.RR_VPS;
const KEY = process.env.RR_SSH_KEY;
function requireHostConfig(): void {
  if (!VPS || !KEY) {
    throw new Error("RR_VPS and RR_SSH_KEY must both be set (no default host is shipped here)");
  }
}
const IMAGE = process.env.RR_IMAGE ?? "alpine:3";
const RUN_ID = process.env.RR_RUN_ID ?? `acc-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const BOOTSTRAP = "scripts/remote_instance_bootstrap.py";

const ORCH = "rr-accept-orchestrator";
const WORKER_A = "rr-accept-worker-a";
const WORKER_B = "rr-accept-worker-b";
const ALL = [ORCH, WORKER_A, WORKER_B];
const ws = (name: string) => `/srv/rr/${RUN_ID}/${name}`;

const evidence: string[] = [];
function note(line: string): void {
  console.log(line);
  evidence.push(line);
}

function ssh(remote: string): string {
  requireHostConfig();
  return execFileSync("ssh", ["-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", VPS, remote], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
}

/** Every lifecycle action goes through the system's own tool, never raw docker —
 * the owner's requirement that removal be done "with the system's own functions",
 * and the only way the teardown guard is actually in the path. */
function bootstrap(args: string[]): string {
  requireHostConfig();
  return execFileSync("python3", [BOOTSTRAP, ...args, "--vps", VPS, "--ssh-key", KEY], {
    encoding: "utf8",
    timeout: 180_000,
  }).trim();
}

function writeRemoteFile(path: string, content: string): void {
  // base64 avoids every quoting hazard for JSON and shell scripts alike.
  const b64 = Buffer.from(content, "utf8").toString("base64");
  ssh(`mkdir -p $(dirname ${path}) && printf %s '${b64}' | base64 -d > ${path}`);
}

function main(): void {
  note(`# Rockin-Robin file-driven acceptance run`);
  note(`run id: ${RUN_ID}`);
  note(`host:   ${VPS}`);
  note("");

  // ---- 0. manifests validate before anything remote happens ----------------
  const participants = [
    { id: ORCH, manifest: orchestratorManifest(ORCH, ws(ORCH)) },
    { id: WORKER_A, manifest: workerManifest(WORKER_A, ws(WORKER_A)) },
    { id: WORKER_B, manifest: workerManifest(WORKER_B, ws(WORKER_B)) },
  ];
  for (const p of participants) {
    const errs = validateInstanceManifest(p.manifest);
    if (errs.length) throw new Error(`manifest invalid for ${p.id}: ${errs.join("; ")}`);
  }
  note(`## 1. Manifests validated (2 inputs + 2 outputs per workflow, no path escapes)`);
  for (const p of participants) {
    const w = p.manifest.workflows.map((x) => `${x.name}(${x.inputs.length}in/${x.outputs.length}out)`).join(", ");
    note(`- ${p.id} [${p.manifest.role}] workflows: ${w}`);
  }

  // GH #176: isolation is validated BEFORE anything is provisioned, because a
  // participant that can reach a peer's workspace makes independent review fiction.
  const isolationErrors = validateParticipantIsolation(participants.map((p) => ({ id: p.id, container: p.id, workspace: ws(p.id) })));
  if (isolationErrors.length) throw new Error(`isolation invalid, refusing to provision: ${isolationErrors.join("; ")}`);
  note(`- **Isolation validated**: distinct containers, non-overlapping workspaces (no shared, nested or duplicate roots)`);

  // The panel states its own correlation rather than letting a vote count imply
  // more independence than exists.
  const independence = assessIndependence([
    { id: WORKER_A, account: "local", model: "shell", image: IMAGE },
    { id: WORKER_B, account: "local", model: "shell", image: IMAGE },
  ]);
  note(`- **Reviewer independence**: ${independence.caveat}`);
  note("");

  // ---- 1. inventory BEFORE ------------------------------------------------
  const before = ssh(`docker ps -a --format '{{.Names}}' | sort`).split("\n").filter(Boolean);
  note(`## 2. Host inventory before provisioning: ${before.length} containers`);
  note(`- protected specialists present: ${before.filter((n) => n.startsWith("expert-")).join(", ") || "none"}`);
  note("");

  // ---- 2. provision --------------------------------------------------------
  note(`## 3. Provisioned via the system's own tool (${BOOTSTRAP})`);
  for (const name of ALL) {
    const out = bootstrap(["provision", "--container", name, "--image", IMAGE, "--workspace", ws(name), "--run-id", RUN_ID]);
    note(`- ${out}`);
  }
  const labelled = bootstrap(["list-run", "--run-id", RUN_ID]).split("\n").filter(Boolean).sort();
  note(`- provenance label \`projectman.rr.run=${RUN_ID}\` claims: ${labelled.join(", ")}`);
  if (labelled.length !== ALL.length) throw new Error(`expected ${ALL.length} labelled containers, got ${labelled.length}`);
  note("");

  // ---- 3. seed each instance with its manifest + worker --------------------
  for (const p of participants) {
    writeRemoteFile(`${ws(p.id)}/rockin-robin.instance.json`, JSON.stringify(p.manifest, null, 2) + "\n");
    if (p.manifest.role === "worker") {
      writeRemoteFile(`${ws(p.id)}/run-pass.sh`, buildWorkerScript());
      ssh(`chmod +x ${ws(p.id)}/run-pass.sh`);
    }
  }
  note(`## 4. Each instance seeded with its own manifest; workers seeded with a shell-only pass runner (no agent)`);
  note("");

  // ---- 4. run the plan ------------------------------------------------------
  note(`## 5. Executing the predefined process`);
  const manifests = new Map(participants.map((p) => [p.id, p.manifest]));
  const orchestratorDecisions: string[] = [];

  // GH #176 gap 1: the orchestrator's OWN record of what it sent. This is the
  // source of truth for the verdict; the participants' logs corroborate it.
  const ledger: DispatchRecord[] = [];
  const authDecisions: string[] = [];

  ACCEPTANCE_PLAN.forEach((pass, seq) => {
    const target = pass.instanceId;
    const current = manifests.get(target)!;

    // The orchestrator changes a participant's behaviour by WRITING TO ITS INPUT —
    // but only where the plan AUTHORIZES that transition (gap 3, default-deny).
    if (current.activeWorkflow !== pass.workflow) {
      const initiator = target === WORKER_A ? WORKER_B : WORKER_A;
      const auth = authorizeTransition(ACCEPTANCE_TRANSITIONS, initiator, target, pass.workflow);
      authDecisions.push(`seq ${seq}: ${initiator} → ${target} (${pass.workflow}): ${auth.allowed ? "ALLOWED" : "REFUSED"} — ${auth.reason}`);
      if (!auth.allowed) throw new Error(`unauthorized transition at seq ${seq}: ${auth.reason}`);

      const switched = setActiveWorkflow(current, pass.workflow);
      manifests.set(target, switched);
      writeRemoteFile(`${ws(target)}/in/control.json`, JSON.stringify({ activeWorkflow: pass.workflow, by: ORCH, seq }) + "\n");
      orchestratorDecisions.push(`seq ${seq}: orchestrator wrote ${target}/in/control.json → activeWorkflow=${pass.workflow} (authorized: ${auth.reason})`);
      note(`- seq ${seq}: orchestrator switched **${target}** to \`${pass.workflow}\` by writing its control input — transition authorized`);
    } else {
      writeRemoteFile(`${ws(target)}/in/control.json`, JSON.stringify({ activeWorkflow: pass.workflow, by: ORCH, seq }) + "\n");
    }

    // gap 2: a nonce the participant must echo back, binding its report to THIS dispatch.
    const nonce = issueNonce(target, seq);
    ledger.push({ seq, instanceId: target, workflow: pass.workflow, nonce, at: new Date().toISOString() });
    writeRemoteFile(`${ws(target)}/in/task.json`, JSON.stringify({ seq, issuedBy: ORCH, nonce }) + "\n");

    // run one pass inside the container
    ssh(`docker exec -e RR_ID=${target} ${target} sh /work/run-pass.sh`);

    // orchestrator READS the participant's output and decides what happens next
    const status = JSON.parse(ssh(`cat ${ws(target)}/out/status.json`));
    const decision = classifyStatus(status);
    const other = target === WORKER_A ? WORKER_B : WORKER_A;
    const decided = nextWorkflowFromOutputs(other, { "out/status.json": status }, manifests.get(other)!);
    note(`  - ${target} reported state=\`${status.state}\` after \`${status.workflow}\` → disposition \`${decision.disposition}\`` + (decided ? `; ${other} would move to \`${decided}\`` : ""));
    if (decision.signals.length) note(`    - out-of-band signals carried: ${decision.signals.join("; ")}`);
    if (decision.disposition === "escalate") throw new Error(`participant escalated at seq ${seq}: ${decision.reason}`);
  });
  note("");
  note(`### Transition authorization (GH #176 gap 3 — default-deny)`);
  authDecisions.forEach((d) => note(`- ${d}`));
  note("");

  // ---- 5. the verdict, computed from the workers' own logs -----------------
  const actual = [WORKER_A, WORKER_B]
    .flatMap((w) => parseExecutedLog(ssh(`cat ${ws(w)}/out/executed.log 2>/dev/null || true`)))
    .sort((a, b) => a.seq - b.seq)
    .map((r) => ({ ...r, inputsRead: ["in/task.json", "in/control.json"], outputsWritten: ["out/finding.json", "out/status.json"] }));

  // GH #176 gap 1+2: reconcile the orchestrator's ledger against the participants'
  // corroborating reports, including the per-dispatch nonces. A rewritten log, a
  // fabricated pass, a stolen attribution or an unreported dispatch all fail here.
  const reconciliation = reconcileExecution(ledger, actual.map((r) => ({ seq: r.seq, instanceId: r.instanceId, workflow: r.workflow, nonce: (r as { nonce?: string }).nonce })));

  const verdict = diffExecution(expectedSequence(ACCEPTANCE_PLAN), actual);
  note(`## 6. Verdict — expected vs. what the participants themselves logged`);
  note("");
  note("| # | expected | actually executed |");
  note("|---|----------|-------------------|");
  ACCEPTANCE_PLAN.forEach((p, i) => {
    const a = actual[i];
    note(`| ${i} | ${p.instanceId} / ${p.workflow} | ${a ? `${a.instanceId} / ${a.workflow}` : "— missing —"} |`);
  });
  note("");
  note(verdict.matches ? "**MATCH** — every workflow ran on the expected participant, in the expected order." : `**MISMATCH**\n${verdict.mismatches.map((m) => `- ${m}`).join("\n")}`);
  note("");
  note(`### Evidence reconciliation (GH #176 gaps 1 & 2)`);
  note("");
  note("The orchestrator's own dispatch ledger is the source of truth; each participant's");
  note("log is corroboration, and every report must echo the nonce issued at dispatch.");
  note("");
  note("| # | dispatched to | nonce issued | report echoes |");
  note("|---|---------------|--------------|----------------|");
  ledger.forEach((d) => {
    const r = actual.find((a) => a.seq === d.seq) as { nonce?: string } | undefined;
    note(`| ${d.seq} | ${d.instanceId} / ${d.workflow} | \`${d.nonce}\` | ${r?.nonce === d.nonce ? "✅ match" : `❌ ${r?.nonce ?? "absent"}`} |`);
  });
  note("");
  note(reconciliation.verified
    ? "**RECONCILED** — no fabricated pass, no wrong or missing nonce, no stolen attribution, no unreported dispatch."
    : `**RECONCILIATION FAILED**\n${reconciliation.findings.map((f) => `- ${f}`).join("\n")}`);
  note("");

  // orchestrator's own two outputs
  writeRemoteFile(`${ws(ORCH)}/out/ledger.json`, JSON.stringify(actual, null, 2) + "\n");
  writeRemoteFile(`${ws(ORCH)}/out/verdict.json`, JSON.stringify(verdict, null, 2) + "\n");
  note(`- orchestrator wrote its own two outputs: out/ledger.json, out/verdict.json`);
  note(`- orchestrator decisions recorded: ${orchestratorDecisions.length}`);
  orchestratorDecisions.forEach((d) => note(`  - ${d}`));
  note("");

  // ---- 6. teardown, through the system's own functions ---------------------
  note(`## 7. Teardown`);
  for (const name of ALL) {
    note(`- ${bootstrap(["remove", "--container", name])}`);
  }
  const stillLabelled = bootstrap(["list-run", "--run-id", RUN_ID]).split("\n").filter(Boolean);
  note(`- containers still carrying this run's label: ${stillLabelled.length === 0 ? "none" : stillLabelled.join(", ")}`);

  const after = ssh(`docker ps -a --format '{{.Names}}' | sort`).split("\n").filter(Boolean);
  const removed = before.filter((n) => !after.includes(n));
  const added = after.filter((n) => !before.includes(n));
  note(`- inventory diff vs. before: removed=[${removed.join(", ") || "none"}] added=[${added.join(", ") || "none"}]`);
  const clean = stillLabelled.length === 0 && removed.length === 0 && added.length === 0;
  note(clean
    ? "- **Host returned to its exact prior state.** Nothing outside this run was touched."
    : "- **INVENTORY DRIFT** — investigate before trusting automated teardown.");
  note("");

  // ---- 7b. the workflow block library (GH #175) ---------------------------
  const blocks = loadBlocks();
  const comp = validateComposition(blocks);
  note(`## 8. Workflow block library (GH #175)`);
  note("");
  note(`${blocks.length} loops that previously existed only as prose, shell scripts or an agent's`);
  note(`memory are now declarative blocks with explicit inputs, outputs, hooks, gates, loop`);
  note(`conditions and escalation targets. Composition ${comp.errors.length ? "FAILED" : "resolves cleanly"}.`);
  note("");
  const wk = blocks.filter((b) => b.kind === "working").length;
  note(`- working loops: ${wk} · testing loops: ${blocks.length - wk}`);
  note(`- blocks whose loop may only be ended by the OWNER (never the agent): ${blocks.filter((b) => b.loop.endedBy === "owner").map((b) => b.id).join(", ")}`);
  note("");
  const di = comp.order.indexOf("deploy"), vi = comp.order.indexOf("live-verify");
  const ci = comp.order.indexOf("issue-claim"), fi = comp.order.indexOf("fix-apply");
  note("### Ordering invariants — the test GH #175 sets for the model");
  note("");
  note("> \"If a block can be composed in a way that runs the verify step before the deploy step,");
  note("> the model is wrong.\"");
  note("");
  note("| invariant | resolved order | holds |");
  note("|-----------|----------------|-------|");
  note(`| deploy before live-verify | ${di + 1} → ${vi + 1} | ${di < vi ? "✅" : "❌"} |`);
  note(`| claim before fix | ${ci + 1} → ${fi + 1} | ${ci < fi ? "✅" : "❌"} |`);
  note("");
  note("Neither ordering is written down anywhere as a sequence. Both fall out of the hook graph:");
  note("`live-verify` requires the `deployed` hook that only `deploy` satisfies, and `fix-apply`");
  note("requires `issue-claimed` that only `issue-claim` satisfies. Declaring the blocks in the");
  note("opposite order changes nothing, which is the property being claimed.");
  note("");
  if (comp.errors.length || di >= vi || ci >= fi) throw new Error(`workflow block library failed validation: ${comp.errors.join("; ")}`);

  note(`## 9. Governance controls exercised (GH #176)`);
  note("");
  note("| Gap | Control | Evidence in this run |");
  note("|-----|---------|----------------------|");
  note("| 1 | Orchestrator-held dispatch ledger; participant log is corroboration only | reconciliation section above |");
  note("| 2 | Per-dispatch nonce echoed back, binding a report to its dispatch | nonce table above |");
  note("| 3 | Transition authorization, default-deny | authorization decisions above |");
  note("| 4 | Capabilities dropped, no-new-privileges, network denied by default | provisioning command |");
  note("| 5 | Credential-shaped env vars refused at provision time | enforced in build_provision_argv |");
  note("| 6 | Reviewer independence stated, not implied | independence caveat in section 1 |");
  note("");

  const outDir = join(process.cwd(), "docs", "acceptance");
  mkdirSync(outDir, { recursive: true });
  const docPath = join(outDir, `rockin-robin-file-driven-${RUN_ID}.md`);
  writeFileSync(docPath, evidence.join("\n") + "\n");
  console.log(`\nwrote ${docPath}`);

  if (!verdict.matches || !clean || !reconciliation.verified) process.exit(1);
}

main();
