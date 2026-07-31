// build-ok: no existing script serves workflows/*.json over HTTP for a browser to render.
// GH issue #1 (moonsoup/rockin-robin): a visual editor for arranging/operating Rockin-Robin
// workflows. This is the server half -- localhost-only, zero new package.json dependencies
// (this repo has none today; introducing a framework/bundler for one GUI feature would be
// the biggest toolchain shift in its history), importing the real validation/independence
// logic directly rather than duplicating it, since Node runs .ts natively already.
//
// v1 scope: read-only viewer (render the real workflows/*.json + derived edges). Validation,
// editing/save, hook generation, the .model field and templates are later steps -- see the
// plan this was built from.

import { createServer } from "node:http";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { validateComposition, type WorkflowBlock } from "../src/index.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = join(HERE, "..");
const PORT = Number(process.env.RR_EDITOR_PORT ?? 4400);

/** Every *.json file in a directory, parsed as a WorkflowBlock, paired with its filename. */
export function loadBlocks(dir: string): { block: WorkflowBlock; filename: string }[] {
  return readdirSync(dir)
    .filter((f) => extname(f) === ".json")
    .map((filename) => ({
      filename,
      block: JSON.parse(readFileSync(join(dir, filename), "utf8")) as WorkflowBlock,
    }));
}

export interface Edge { from: string; to: string; hook: string }

/**
 * Derive display edges from outputs[].hook / requires[] -- the only relationship that
 * actually exists in the data (there is no block-to-block edge stored anywhere). This is
 * NOT validation: a dangling requires (nothing produces that hook) is just omitted here,
 * where validateComposition would instead report it as an error. Display and validation
 * are deliberately two different concerns reading the same underlying relationship.
 */
export function deriveEdges(blocks: WorkflowBlock[]): Edge[] {
  const producerOf = new Map<string, string>();
  for (const b of blocks) {
    for (const o of b.outputs) {
      if (o.hook) producerOf.set(o.hook, b.id);
    }
  }
  const edges: Edge[] = [];
  for (const b of blocks) {
    for (const hook of b.requires ?? []) {
      const producer = producerOf.get(hook);
      if (producer) edges.push({ from: producer, to: b.id, hook });
    }
  }
  return edges;
}

/** A safe *.json filename directly under workflowsDir -- no slashes, no dotdot, no leading dot. */
export function isSafeBlockFilename(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name) && !name.includes("..");
}

/**
 * Validate `candidate` against the REST of the real composition on disk (every other file in
 * workflowsDir, unchanged) and write it only if that full set passes validateComposition.
 * Validating the candidate in isolation would miss exactly the failures that matter here: a
 * hook it used to satisfy now unsatisfied, a duplicate hook introduced against a sibling, etc.
 */
export function saveBlock(dir: string, filename: string, candidate: WorkflowBlock): CompositionResultLike {
  const others = loadBlocks(dir)
    .filter((l) => l.filename !== filename)
    .map((l) => l.block);
  const result = validateComposition([...others, candidate]);
  if (result.errors.length === 0) {
    writeFileSync(join(dir, filename), JSON.stringify(candidate, null, 2) + "\n");
  }
  return result;
}

type CompositionResultLike = ReturnType<typeof validateComposition>;

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function contentType(path: string): string {
  switch (extname(path)) {
    case ".html": return "text/html; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    default: return "application/octet-stream";
  }
}

const PUBLIC_DIR = join(HERE, "public");

function serveStatic(urlPath: string): { body: Buffer; type: string } | null {
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  // No dotdot, no absolute escape -- the static root is small and fixed, but this is a
  // localhost server accepting a URL path, so it gets the same discipline as any other.
  if (rel.includes("..")) return null;
  const full = join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) return null;
  try {
    return { body: readFileSync(full), type: contentType(full) };
  } catch {
    return null;
  }
}

export function createEditorServer(workflowsDir: string) {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/api/blocks") {
      const loaded = loadBlocks(workflowsDir);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(loaded));
      return;
    }

    if (url.pathname === "/api/graph") {
      const loaded = loadBlocks(workflowsDir);
      const edges = deriveEdges(loaded.map((l) => l.block));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ edges }));
      return;
    }

    if (url.pathname === "/api/validate") {
      const loaded = loadBlocks(workflowsDir);
      const result = validateComposition(loaded.map((l) => l.block));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (url.pathname.startsWith("/api/blocks/") && req.method === "POST") {
      const filename = decodeURIComponent(url.pathname.slice("/api/blocks/".length));
      if (!isSafeBlockFilename(filename)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: [`invalid filename "${filename}"`], order: [] }));
        return;
      }
      readBody(req)
        .then((raw) => {
          const candidate = JSON.parse(raw) as WorkflowBlock;
          const result = saveBlock(workflowsDir, filename, candidate);
          res.writeHead(result.errors.length === 0 ? 200 : 400, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        })
        .catch((exc) => {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ errors: [`bad request: ${(exc as Error).message}`], order: [] }));
        });
      return;
    }

    const asset = serveStatic(url.pathname);
    if (asset) {
      res.writeHead(200, { "content-type": asset.type });
      res.end(asset.body);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] ?? join(REPO_ROOT, "workflows");
  const server = createEditorServer(dir);
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Rockin-Robin editor: http://127.0.0.1:${PORT}  (workflows: ${dir})`);
  });
}
