// build-ok: validateComposition lives in packages/core (pure, tested); the block
// configs live in rockin-robin/workflows/. Nothing loads the one with the other —
// this is that loader, and it is what makes the config set testable as a set rather
// than as 21 files nobody checks together. GH #175.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateComposition, validateBlock, type WorkflowBlock } from "../src/index.ts";

const DIR = process.env.RR_WORKFLOW_DIR ?? "workflows";

export function loadBlocks(dir = DIR): WorkflowBlock[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as WorkflowBlock);
}

if (process.argv[1]?.endsWith("rr_validate_workflows.ts")) {
  const blocks = loadBlocks();
  console.log(`loaded ${blocks.length} blocks from ${DIR}`);

  let bad = 0;
  for (const b of blocks) {
    const errs = validateBlock(b);
    if (errs.length) { bad++; console.log(`  INVALID ${b.id}: ${errs.join("; ")}`); }
  }

  const c = validateComposition(blocks);
  if (c.errors.length) {
    console.log("\nCOMPOSITION ERRORS:");
    c.errors.forEach((e) => console.log(`  - ${e}`));
    process.exit(1);
  }
  console.log(`all ${blocks.length} blocks valid; composition resolves\n`);
  console.log("resolved execution order:");
  c.order.forEach((id, i) => console.log(`  ${String(i + 1).padStart(2)}. ${id}`));

  // The invariant GH #175 says would invalidate the model if gettable wrong.
  const d = c.order.indexOf("deploy"), v = c.order.indexOf("live-verify");
  const cl = c.order.indexOf("issue-claim"), fx = c.order.indexOf("fix-apply");
  console.log(`\ninvariants:`);
  console.log(`  deploy(${d + 1}) before live-verify(${v + 1}): ${d < v ? "HELD" : "VIOLATED"}`);
  console.log(`  issue-claim(${cl + 1}) before fix-apply(${fx + 1}): ${cl < fx ? "HELD" : "VIOLATED"}`);
  if (d >= v || cl >= fx) process.exit(1);
  if (bad) process.exit(1);
}
