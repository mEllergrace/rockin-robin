// Tests for the pure graph-derivation logic the editor's viewer and (later) drag-to-connect
// UI both depend on. An "edge" is never stored directly in a block -- only outputs[].hook and
// requires[] exist -- so this walks the same producer-map relationship validateComposition
// builds internally, but for DISPLAY, not validation. Kept separate from validateComposition
// itself (imported from ../src/index.ts) rather than re-deriving that logic differently.
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { deriveEdges, loadBlocks } from "./server.ts";
import type { WorkflowBlock } from "../src/index.ts";

function block(id: string, opts: Partial<WorkflowBlock> & { requires?: string[] } = {}): WorkflowBlock {
  return {
    id,
    kind: "working",
    purpose: `purpose of ${id}`,
    inputs: opts.inputs ?? [{ name: "in/control.json", from: "orchestrator" }],
    outputs: opts.outputs ?? [{ name: "out/status.json", hook: null }],
    requires: opts.requires,
    loop: { until: "always", endedBy: "condition" },
    escalation: { on: [], to: "human" },
  };
}

test("deriveEdges connects a producing output to every block requiring its hook", () => {
  const blocks: WorkflowBlock[] = [
    block("a", { outputs: [{ name: "out/x.json", hook: "x-ready" }] }),
    block("b", { requires: ["x-ready"] }),
  ];
  const edges = deriveEdges(blocks);
  assert.deepEqual(edges, [{ from: "a", to: "b", hook: "x-ready" }]);
});

test("deriveEdges produces one edge per consumer when several blocks require the same hook", () => {
  const blocks: WorkflowBlock[] = [
    block("a", { outputs: [{ name: "out/x.json", hook: "x-ready" }] }),
    block("b", { requires: ["x-ready"] }),
    block("c", { requires: ["x-ready"] }),
  ];
  const edges = deriveEdges(blocks);
  assert.equal(edges.length, 2);
  assert.ok(edges.some((e) => e.to === "b"));
  assert.ok(edges.some((e) => e.to === "c"));
});

test("deriveEdges omits a requires with no producer, rather than throwing", () => {
  // validateComposition would flag this as an error; the viewer must still render something
  // (a dangling requirement) rather than crash -- it's a display concern, not a validator.
  const blocks: WorkflowBlock[] = [block("b", { requires: ["never-produced"] })];
  const edges = deriveEdges(blocks);
  assert.deepEqual(edges, []);
});

test("deriveEdges ignores outputs with hook: null (internal-only outputs)", () => {
  const blocks: WorkflowBlock[] = [
    block("a", { outputs: [{ name: "out/status.json", hook: null }] }),
  ];
  assert.deepEqual(deriveEdges(blocks), []);
});

test("deriveEdges on the real 5-block AKCM chain produces the 4 expected edges in order", () => {
  const chain: WorkflowBlock[] = [
    block("ssm-mapping-run", { outputs: [{ name: "out/mapping_candidate.json", hook: "mapping-candidate" }] }),
    block("expert-verify", {
      requires: ["mapping-candidate"],
      outputs: [{ name: "out/verification.json", hook: "mapping-verified" }],
    }),
    block("expert-counter", {
      requires: ["mapping-verified"],
      outputs: [{ name: "out/counter.json", hook: "mapping-countered" }],
    }),
    block("mapping-consensus", {
      requires: ["mapping-countered"],
      outputs: [{ name: "out/consensus.json", hook: "mapping-consensus-reached" }],
    }),
    block("akcm-emit", { requires: ["mapping-consensus-reached"] }),
  ];
  const edges = deriveEdges(chain);
  assert.deepEqual(edges, [
    { from: "ssm-mapping-run", to: "expert-verify", hook: "mapping-candidate" },
    { from: "expert-verify", to: "expert-counter", hook: "mapping-verified" },
    { from: "expert-counter", to: "mapping-consensus", hook: "mapping-countered" },
    { from: "mapping-consensus", to: "akcm-emit", hook: "mapping-consensus-reached" },
  ]);
});

test("loadBlocks reads every *.json file in a directory and returns block+filename pairs", async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "rr-editor-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify(block("a")));
  writeFileSync(join(dir, "b.json"), JSON.stringify(block("b")));
  writeFileSync(join(dir, "not-json.txt"), "ignore me");
  const loaded = loadBlocks(dir);
  assert.equal(loaded.length, 2);
  assert.deepEqual(loaded.map((l) => l.filename).sort(), ["a.json", "b.json"]);
  rmSync(dir, { recursive: true, force: true });
});
