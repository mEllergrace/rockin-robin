// build-ok: checked scripts/ first. remote_instance_bootstrap.py owns instance
// lifecycle (provision/remove/verify) and is extended there, not duplicated here;
// packages/core/src/rockinRobinWorkflow.ts owns the pure workflow logic. What has
// no home yet is the glue that composes those two into a file-driven run — the
// pieces below are that glue's pure half, split out so it can be tested without a
// remote host. The runner that performs I/O imports these.
//
// GH #164/#175: standalone file-driven Rockin-Robin.

import type { InstanceManifest, Pass } from "../src/index.ts";

/** One participant in the acceptance topology. */
export interface Participant {
  id: string;
  container: string;
  workspace: string;
  manifest: InstanceManifest;
}

/**
 * The worker that runs INSIDE a container.
 *
 * A plain `sh` loop with no agent in it. That is the point of the standalone
 * file-driven mode: the run proves the ORCHESTRATION — that the right workflow ran
 * on the right participant in the right order, that the orchestrator could change a
 * participant's behaviour by writing to its input, and that teardown is verifiable —
 * without spending a token on inference to prove it. It deliberately does not claim
 * anything about the quality of a real specialist's analysis.
 *
 * Each pass: read the two declared inputs, honour whatever `control.json` says the
 * active workflow is, write the two declared outputs, and append one line to the
 * participant's own execution log. The log is written by the WORKER, not by the
 * orchestrator, so "what actually ran" is recorded by the thing that ran it rather
 * than by the thing that asked.
 */
export function buildWorkerScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    "# One pass. Invoked by the orchestrator once per turn; no daemon, no polling",
    "# loop to leak if the run dies midway.",
    'TASK=$(cat /work/in/task.json 2>/dev/null || echo "{}")',
    'CONTROL=$(cat /work/in/control.json 2>/dev/null || echo "{}")',
    "# active workflow comes from the control channel the orchestrator writes",
    'WF=$(printf "%s" "$CONTROL" | sed -n \'s/.*"activeWorkflow"[ ]*:[ ]*"\\([^"]*\\)".*/\\1/p\')',
    '[ -n "$WF" ] || WF=analyze',
    'SEQ=$(printf "%s" "$TASK" | sed -n \'s/.*"seq"[ ]*:[ ]*\\([0-9]*\\).*/\\1/p\')',
    '[ -n "$SEQ" ] || SEQ=0',
    "mkdir -p /work/out",
    "# the work product",
    'printf \'{"workflow":"%s","seq":%s,"by":"%s"}\\n\' "$WF" "$SEQ" "$RR_ID" > /work/out/finding.json',
    "# the status channel the orchestrator reads to decide what happens next",
    'if [ "$WF" = "analyze" ]; then STATE=needs-review; else STATE=ok; fi',
    'printf \'{"state":"%s","workflow":"%s","seq":%s}\\n\' "$STATE" "$WF" "$SEQ" > /work/out/status.json',
    "# The participant's own record — CORROBORATION only (GH #176 gap 1). The",
    "# orchestrator holds the authoritative ledger; this file lives in storage the",
    "# participant controls, so it can never be the source of truth. The nonce comes",
    "# from the task the orchestrator issued, which is what makes a log rewritten",
    "# after the fact detectable (gap 2).",
    'NONCE=$(printf "%s" "$TASK" | sed -n \'s/.*"nonce"[ ]*:[ ]*"\\([^"]*\\)".*/\\1/p\')',
    'printf \'{"seq":%s,"instanceId":"%s","workflow":"%s","nonce":"%s","at":"%s"}\\n\' "$SEQ" "$RR_ID" "$WF" "$NONCE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> /work/out/executed.log',
  ].join("\n") + "\n";
}

/** A worker's manifest: two inputs and two outputs per workflow, as specified. */
export function workerManifest(id: string, workspace: string): InstanceManifest {
  return {
    id,
    role: "worker",
    root: workspace,
    activeWorkflow: "analyze",
    workflows: [
      { name: "analyze", inputs: ["in/task.json", "in/control.json"], outputs: ["out/finding.json", "out/status.json"] },
      { name: "review", inputs: ["in/task.json", "in/control.json"], outputs: ["out/finding.json", "out/status.json"] },
    ],
  };
}

/** The orchestrator is a participant too — its inputs are the run plan, its
 * outputs are the ledger and the verdict. */
export function orchestratorManifest(id: string, workspace: string): InstanceManifest {
  return {
    id,
    role: "orchestrator",
    root: workspace,
    activeWorkflow: "drive",
    workflows: [
      { name: "drive", inputs: ["in/plan.json", "in/control.json"], outputs: ["out/ledger.json", "out/verdict.json"] },
      { name: "settle", inputs: ["in/plan.json", "in/control.json"], outputs: ["out/ledger.json", "out/verdict.json"] },
    ],
  };
}

/**
 * The predefined process, with the passes deliberately NOT in a uniform order.
 *
 * worker-a and worker-b start on the same workflow but are switched to `review` in
 * the opposite order to the one they analysed in — so a runner that simply walked
 * the participant list would produce a different sequence and fail the diff. The
 * order is the thing being proven.
 */
export const ACCEPTANCE_PLAN: Pass[] = [
  { instanceId: "rr-accept-worker-a", workflow: "analyze" },
  { instanceId: "rr-accept-worker-b", workflow: "analyze" },
  { instanceId: "rr-accept-worker-b", workflow: "review" },
  { instanceId: "rr-accept-worker-a", workflow: "review" },
];

/**
 * Which participant may move which other participant into which workflow
 * (GH #176 gap 3). Declared in the plan, default-deny: a transition absent from this
 * list escalates instead of executing, so one participant's output cannot steer
 * another simply because the orchestrator read it.
 */
export const ACCEPTANCE_TRANSITIONS = {
  allowedTransitions: [
    { from: "rr-accept-worker-a", to: "rr-accept-worker-b", workflow: "review" },
    { from: "rr-accept-worker-b", to: "rr-accept-worker-a", workflow: "review" },
  ],
};

/** Parse the worker-written execution log (one JSON object per line). */
export function parseExecutedLog(text: string): Array<{ seq: number; instanceId: string; workflow: string; nonce?: string; at: string }> {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
