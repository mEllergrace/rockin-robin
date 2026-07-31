// Tests for the editor's validated save path: POST /api/blocks/:filename must refuse an
// invalid save (never write a bad file to disk) and must validate the CANDIDATE against the
// rest of the real composition, not in isolation -- a save that only checks the one block
// being edited would happily create a duplicate hook or a dangling requires against its
// siblings on disk.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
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

async function withServer(blocks: { filename: string; block: WorkflowBlock }[], fn: (base: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rr-editor-save-"));
  blocks.forEach(({ filename, block: b }) => writeFileSync(join(dir, filename), JSON.stringify(b)));
  const server = createEditorServer(dir);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  try {
    await fn(base, dir);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("POST /api/blocks/:filename saves a valid edit and persists it to disk", async () => {
  const blocks = [{ filename: "a.json", block: block("a", { purpose: "old purpose" }) }];
  await withServer(blocks, async (base, dir) => {
    const edited = block("a", { purpose: "new purpose" });
    const res = await fetch(`${base}/api/blocks/a.json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(edited),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.errors, []);
    const onDisk = JSON.parse(readFileSync(join(dir, "a.json"), "utf8"));
    assert.equal(onDisk.purpose, "new purpose");
  });
});

test("POST /api/blocks/:filename refuses an invalid edit and does not touch the file on disk", async () => {
  const original = block("a", { purpose: "old purpose" });
  const blocks = [{ filename: "a.json", block: original }];
  await withServer(blocks, async (base, dir) => {
    const broken = block("a", { purpose: "" }); // fails validateBlock: purpose required
    const res = await fetch(`${base}/api/blocks/a.json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(broken),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.ok(body.errors.some((e: string) => e.includes("purpose is required")));
    const onDisk = JSON.parse(readFileSync(join(dir, "a.json"), "utf8"));
    assert.equal(onDisk.purpose, "old purpose"); // untouched
  });
});

test("POST /api/blocks/:filename validates the candidate against its real siblings, not in isolation", async () => {
  const blocks = [
    { filename: "a.json", block: block("a", { outputs: [{ name: "out/x.json", hook: "x-ready" }] }) },
    { filename: "b.json", block: block("b", { requires: ["x-ready"] }) },
  ];
  await withServer(blocks, async (base, dir) => {
    // Editing "a" to no longer satisfy x-ready must be refused: "b" would wait forever.
    const edited = block("a", { outputs: [{ name: "out/x.json", hook: null }] });
    const res = await fetch(`${base}/api/blocks/a.json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(edited),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.ok(body.errors.some((e: string) => e.includes('requires hook "x-ready"')));
    const onDisk = JSON.parse(readFileSync(join(dir, "a.json"), "utf8"));
    assert.equal(onDisk.outputs[0].hook, "x-ready"); // untouched
  });
});

test("POST /api/blocks/:filename rejects a path-traversal filename", async () => {
  const blocks = [{ filename: "a.json", block: block("a") }];
  await withServer(blocks, async (base) => {
    const res = await fetch(`${base}/api/blocks/..%2F..%2Fetc%2Fpasswd`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(block("a")),
    });
    assert.equal(res.status, 400);
  });
});
