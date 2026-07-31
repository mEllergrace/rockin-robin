/**
 * Workflow blocks: the loops we already run, made declarative and composable
 * (GH #175).
 *
 * Every loop in this system currently lives in one of three fragile places — prose
 * in a CLAUDE.md, a hand-written shell script, or an agent's memory of how a previous
 * session ran it. None of those compose, and none survive the session that invented
 * them. A block is the same loop written down: what it consumes, what it produces,
 * what it waits for, what its outputs unblock, when it stops, and who may say so.
 *
 * The design constraint the issue states, and the one worth getting right: several of
 * these loops encode orderings learned the hard way — deploy before verify (a check
 * against the wrong build proves nothing, GH #62/#100), claim before work (multiple
 * agent instances share one backlog). **If a block can be composed in a way that runs
 * verify before deploy, the model is wrong.** So ordering is not a description field:
 * a block declares the hooks it REQUIRES and the hooks its outputs SATISFY, and the
 * composition either resolves into a legal order or is refused.
 */

export interface BlockPort {
  name: string;
  /** For an input: where it comes from. */
  from?: string;
  /** For an output: the hook name this output satisfies, if any. */
  hook?: string | null;
}

export interface BlockLoop {
  /** The stop condition, in the loop's own terms. */
  until: string;
  maxRounds?: number;
  intervalMs?: number;
  /**
   * Who may declare the loop finished. Never "self": the standing rule is that an
   * agent does not get to decide the loop is over — "it looks like it's working" is
   * the moment to keep watching, not to stop.
   */
  endedBy: "owner" | "condition";
}

export interface WorkflowBlock {
  id: string;
  /**
   * A working loop produces product change; a testing loop produces findings. They
   * compose differently and they stop differently, so the distinction is declared
   * rather than inferred.
   */
  kind: "working" | "testing";
  purpose: string;
  inputs: BlockPort[];
  outputs: BlockPort[];
  /** Hook names that must be satisfied before this block may run (wait-for). */
  requires?: string[];
  /** Preconditions that must hold — backup taken, issue claimed, deploy fresh. */
  gates?: string[];
  loop: BlockLoop;
  escalation: { on: string[]; to: "human" | "orchestrator" };
}

export interface CompositionResult {
  errors: string[];
  /** A legal execution order, empty when errors is non-empty. */
  order: string[];
}

export function validateBlock(b: WorkflowBlock): string[] {
  const errors: string[] = [];
  if (!b.id) errors.push("block id is required");
  if (b.kind !== "working" && b.kind !== "testing") {
    errors.push(`${b.id}: kind must be "working" or "testing" — they stop differently, so it cannot be inferred`);
  }
  if (!b.purpose) errors.push(`${b.id}: purpose is required`);
  if (!Array.isArray(b.inputs) || b.inputs.length === 0) errors.push(`${b.id}: at least one input must be declared`);
  if (!Array.isArray(b.outputs) || b.outputs.length === 0) errors.push(`${b.id}: at least one output must be declared`);

  if (!b.loop || !b.loop.until) {
    errors.push(`${b.id}: loop.until is required — an unbounded loop is how a token runaway starts`);
  }
  if (!b.loop || (b.loop.endedBy !== "owner" && b.loop.endedBy !== "condition")) {
    errors.push(`${b.id}: loop.endedBy must be "owner" or "condition" — a loop may never end on the agent's own judgement`);
  }
  if (!b.escalation || !b.escalation.to) {
    errors.push(`${b.id}: escalation.to is required — a block with nowhere to escalate stalls silently`);
  }
  return errors;
}

/**
 * Resolve a set of blocks into a legal execution order, or refuse.
 *
 * Refuses: duplicate ids (a hook could not be attributed), two blocks satisfying the
 * same hook (ambiguous ordering), a required hook nothing satisfies (a wait that
 * would never end), and cycles (a deadlock discovered at run time instead of here).
 *
 * Hooks are a flat namespace on purpose, which is what lets one Rockin-Robin
 * instance's output satisfy another instance's requirement — the owner's
 * "outputs to others such as to satisfy a hook of another team robin instance". The
 * block that waits does not care who produces what it waits for.
 */
export function validateComposition(blocks: WorkflowBlock[]): CompositionResult {
  const errors: string[] = [];

  const ids = new Set<string>();
  for (const b of blocks) {
    if (ids.has(b.id)) errors.push(`duplicate block id "${b.id}" — a hook could not be attributed to one block`);
    ids.add(b.id);
    errors.push(...validateBlock(b));
  }

  // hook -> producing block
  const producers = new Map<string, string>();
  for (const b of blocks) {
    for (const o of b.outputs) {
      if (!o.hook) continue;
      const existing = producers.get(o.hook);
      if (existing) {
        errors.push(`hook "${o.hook}" is satisfied by both "${existing}" and "${b.id}" — ordering would be ambiguous`);
      }
      producers.set(o.hook, b.id);
    }
  }

  const edges = new Map<string, string[]>(blocks.map((b) => [b.id, []]));
  for (const b of blocks) {
    for (const hook of b.requires ?? []) {
      const producer = producers.get(hook);
      if (!producer) {
        errors.push(`"${b.id}" requires hook "${hook}" but nothing satisfies it — the block would wait forever`);
        continue;
      }
      if (producer === b.id) {
        errors.push(`"${b.id}" requires a hook it satisfies itself — that is a cycle of one`);
        continue;
      }
      edges.get(producer)!.push(b.id);
    }
  }

  if (errors.length > 0) return { errors, order: [] };

  // Kahn's algorithm: a stable topological order, and a cycle is what is left over.
  const indegree = new Map<string, number>(blocks.map((b) => [b.id, 0]));
  for (const [, targets] of edges) for (const t of targets) indegree.set(t, indegree.get(t)! + 1);

  const ready = blocks.map((b) => b.id).filter((id) => indegree.get(id) === 0).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const t of edges.get(id)!) {
      indegree.set(t, indegree.get(t)! - 1);
      if (indegree.get(t) === 0) {
        ready.push(t);
        ready.sort();
      }
    }
  }

  if (order.length !== blocks.length) {
    const stuck = blocks.map((b) => b.id).filter((id) => !order.includes(id));
    return { errors: [`cycle detected among blocks: ${stuck.sort().join(", ")} — refused rather than deadlocking at run time`], order: [] };
  }
  return { errors: [], order };
}
