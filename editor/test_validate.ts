// Tests for the editor's /api/validate endpoint. It must call the real validateBlock/
// validateComposition (imported from ../src/index.ts) and return their output verbatim --
// no re-implementation of validation rules on the server or in the browser. Spawns a real
// http server against a temp workflows directory, per this repo's "test via the real running
// thing" convention (see engine tests in the sibling projectMan repo for the same pattern).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEditorServer } from "./server.ts";
import type { WorkflowBlock } from "../src/index.ts";

function block(id: string, opts: Partial<WorkflowBlock> & { requires?: string[] } = {}): WorkflowBlock {
  return {
    id,
    kind: opts.kind ?? "working",
    purpose: opts.purpose ?? `purpose of ${id}`,
    inputs: opts.inputs ?? [{ name: "in/control.json", from: "orchestrator" }],
    outputs: opts.outputs ?? [{ name: "out/status.json", hook: null }],
    requires: opts.requires,
    loop: opts.loop ?? { until: "always", endedBy: "condition" },
    escalation: opts.escalation ?? { on: [], to: "human" },
  };
}

async function withServer(blocks: WorkflowBlock[], fn: (base: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rr-editor-validate-"));
  blocks.forEach((b, i) => writeFileSync(join(dir, `${i}-${b.id}.json`), JSON.stringify(b)));
  const server = createEditorServer(dir);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  try {
    await fn(base);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("/api/validate returns no errors and a resolved order for a valid composition", async () => {
  const blocks = [
    block("a", { outputs: [{ name: "out/x.json", hook: "x-ready" }] }),
    block("b", { requires: ["x-ready"] }),
  ];
  await withServer(blocks, async (base) => {
    const res = await fetch(`${base}/api/validate`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.errors, []);
    assert.deepEqual(body.order, ["a", "b"]);
  });
});

test("/api/validate surfaces a dangling requires exactly as validateComposition reports it", async () => {
  const blocks = [block("b", { requires: ["never-produced"] })];
  await withServer(blocks, async (base) => {
    const res = await fetch(`${base}/api/validate`);
    const body = await res.json();
    assert.equal(body.order.length, 0);
    assert.ok(body.errors.some((e: string) => e.includes('"b" requires hook "never-produced"')));
  });
});

test("/api/validate surfaces a per-block validation failure (missing purpose)", async () => {
  const blocks = [block("a", { purpose: "" })];
  await withServer(blocks, async (base) => {
    const res = await fetch(`${base}/api/validate`);
    const body = await res.json();
    assert.ok(body.errors.some((e: string) => e.includes("purpose is required")));
  });
});
