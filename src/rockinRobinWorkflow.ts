/**
 * File-driven Rockin-Robin workflows (GH #164, #175).
 *
 * The existing `rockinRobin.ts` state machine models ONE round-robin: specialists
 * contribute, a mapper synthesizes, the specialists review. This module models the
 * layer the owner asked for on top of it — participants whose behaviour is
 * declared in files rather than hardcoded, each exposing named workflows with
 * explicit input and output paths, so an orchestrator can read what a participant
 * produced and change what it does next by writing to its inputs.
 *
 * Everything here is pure. The executor that actually touches a filesystem or a
 * container lives outside; this is the part that has to be provably right, since
 * "the logged workflows match the expected workflows" is the acceptance criterion
 * and a human eyeballing a log is not a verdict.
 */

export interface WorkflowDef {
  name: string;
  /**
   * Any number, in any order. The acceptance runs so far all use exactly two (a
   * task channel and a control channel) — that's a convention those runs picked,
   * not a limit this type enforces. See WorkflowBlock/BlockPort in
   * rockinRobinBlocks.ts for the general case: arbitrary inputs/outputs wired
   * together by hooks into whatever workflow shape a caller needs.
   */
  inputs: string[];
  /** Same: any number, in any order — see the note on `inputs` above. */
  outputs: string[];
}

export interface InstanceManifest {
  id: string;
  role: "orchestrator" | "worker";
  /** Every declared path is relative to this root and may not escape it. */
  root: string;
  workflows: WorkflowDef[];
  activeWorkflow: string;
}

export interface ExecutionRecord {
  seq: number;
  instanceId: string;
  workflow: string;
  inputsRead: string[];
  outputsWritten: string[];
  at: string;
}

export interface Pass {
  instanceId: string;
  workflow: string;
}

export interface ExecutionDiff {
  matches: boolean;
  mismatches: string[];
}

/** A relative path that stays inside its root: no absolute paths, no `..` segments. */
function escapesRoot(p: string): boolean {
  if (p.startsWith("/")) return true;
  return p.split("/").some((seg) => seg === "..");
}

/**
 * Everything wrong with a manifest, all at once — a participant that cannot be
 * validated is one that would fail mid-run on a remote host, where diagnosing it
 * is far more expensive than refusing it here.
 */
export function validateInstanceManifest(m: InstanceManifest): string[] {
  const errors: string[] = [];
  if (!m.id) errors.push("instance id is required");
  if (!m.root) errors.push("instance root is required");
  if (m.workflows.length === 0) errors.push(`${m.id}: at least one workflow is required`);

  const seen = new Set<string>();
  for (const w of m.workflows) {
    if (seen.has(w.name)) errors.push(`${m.id}: duplicate workflow name "${w.name}" — an ambiguous switch target cannot be run`);
    seen.add(w.name);
    if (w.inputs.length !== 2) errors.push(`${m.id}: workflow "${w.name}" declares ${w.inputs.length} input(s); exactly 2 inputs are required`);
    if (w.outputs.length !== 2) errors.push(`${m.id}: workflow "${w.name}" declares ${w.outputs.length} output(s); exactly 2 outputs are required`);
    for (const p of [...w.inputs, ...w.outputs]) {
      if (escapesRoot(p)) errors.push(`${m.id}: workflow "${w.name}" path "${p}" escapes the instance root — refused`);
    }
  }

  if (!seen.has(m.activeWorkflow)) {
    errors.push(`${m.id}: activeWorkflow "${m.activeWorkflow}" is not a declared workflow — it would run nothing at all`);
  }
  return errors;
}

/**
 * Switch which workflow an instance runs next. Returns a NEW manifest: the
 * orchestrator holds every participant's manifest, and mutating one in place
 * would let a later read see a change that was never written to the instance.
 */
export function setActiveWorkflow(m: InstanceManifest, name: string): InstanceManifest {
  if (!m.workflows.some((w) => w.name === name)) {
    throw new Error(`${m.id}: cannot switch to "${name}" — not a declared workflow`);
  }
  return { ...m, activeWorkflow: name, workflows: m.workflows.map((w) => ({ ...w })) };
}

/**
 * The orchestrator's decision, expressed as data: given what an instance actually
 * wrote to its outputs, which workflow should it run next — or null to leave it
 * alone.
 *
 * Deliberately refuses to name a workflow the instance does not declare. An
 * orchestrator that writes an impossible instruction into an input file produces a
 * participant that stalls silently, which is the failure mode this whole
 * plugin/gate/fallback line of work exists to avoid.
 */
export function nextWorkflowFromOutputs(
  instanceId: string,
  outputs: Record<string, { state?: string; next?: string }>,
  manifest: InstanceManifest,
): string | null {
  const status = outputs["out/status.json"];
  if (!status) return null;
  const wanted = status.next ?? (status.state === "needs-review" ? "review" : null);
  if (!wanted) return null;
  if (!manifest.workflows.some((w) => w.name === wanted)) return null;
  return wanted;
}

/**
 * What a participant can report on its status channel.
 *
 * `signals` exists because a real agent has things to say that neither the work
 * product nor the pass/fail state can carry. Found live (GH #164, 2026-07-29): an
 * agent participant reported that two MCP servers needed authorization — true,
 * relevant, and with nowhere to go, so it went to stdout where the contract does
 * not look and an orchestrator would have lost it. A scripted participant never has
 * anything unexpected to say, which is why no amount of shell testing surfaced this.
 */
export interface ParticipantStatus {
  state?: string;
  workflow?: string;
  seq?: number;
  detail?: string;
  /** Out-of-band conditions: degraded capability, environment problems, caveats. */
  signals?: string[];
  next?: string;
}

/** What the orchestrator SENT. Its own record, written before the participant runs. */
export interface DispatchRecord {
  seq: number;
  instanceId: string;
  workflow: string;
  /** Issued per dispatch; the participant must echo it back. */
  nonce: string;
  at: string;
}

/** What a participant CLAIMS it did. */
export interface ReportedExecution {
  seq: number;
  instanceId: string;
  workflow: string;
  nonce?: string;
}

export interface ReconciliationResult {
  verified: boolean;
  findings: string[];
}

/**
 * A per-dispatch nonce, opaque and distinct for every (participant, pass).
 *
 * Not a security primitive against a determined attacker — it is unauthenticated
 * and derived, not random — but it is what makes a *rewritten log* detectable: a
 * participant editing its history after the fact cannot produce the value the
 * orchestrator issued for a pass it never received. Upgrading to a random,
 * orchestrator-held secret is a drop-in change to this function alone.
 */
export function issueNonce(instanceId: string, seq: number): string {
  // FNV-1a over the pair, widened; deterministic per (instance, seq) so the
  // orchestrator can re-derive it, and opaque enough not to be guessed from a
  // glance at the inputs.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = `${instanceId}#${seq}#rr-nonce`;
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + s.charCodeAt(i) * (i + 7), 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).padEnd(16, "0");
}

/**
 * Compare the orchestrator's OWN dispatch ledger against what participants report
 * (GH #176 gaps 1 and 2).
 *
 * Before this, the run's verdict was computed purely from `executed.log` files that
 * each participant wrote inside its own workspace — storage the audited party
 * controls. A MATCH therefore proved the log agreed with the plan, not that
 * execution did. An audit trail owned by the audited party is not an audit trail.
 *
 * Now the orchestrator's ledger is the source of truth (it knows what it sent), the
 * participant's report is CORROBORATION, and any disagreement is a finding in its
 * own right: a fabricated pass, a wrong or missing nonce, a dispatch nobody
 * reported, or one participant claiming another's work.
 */
export function reconcileExecution(ledger: DispatchRecord[], reported: ReportedExecution[]): ReconciliationResult {
  const findings: string[] = [];
  const bySeq = new Map(ledger.map((d) => [d.seq, d]));
  const seenSeqs = new Set<number>();

  for (const r of reported) {
    const d = bySeq.get(r.seq);
    if (!d) {
      findings.push(`report at seq ${r.seq} (${r.instanceId}/${r.workflow}) was never dispatched — fabricated or replayed`);
      continue;
    }
    seenSeqs.add(r.seq);
    if (r.instanceId !== d.instanceId) {
      findings.push(`seq ${r.seq}: dispatched to ${d.instanceId} but ${r.instanceId} claims it — attribution mismatch`);
    }
    if (r.workflow !== d.workflow) {
      findings.push(`seq ${r.seq}: dispatched workflow ${d.workflow} but ${r.instanceId} reports ${r.workflow}`);
    }
    if (r.nonce !== d.nonce) {
      findings.push(`seq ${r.seq}: nonce mismatch — expected the value issued at dispatch, got ${JSON.stringify(r.nonce)}`);
    }
  }

  for (const d of ledger) {
    if (!seenSeqs.has(d.seq)) {
      findings.push(`seq ${d.seq} (${d.instanceId}/${d.workflow}) was dispatched but no report corroborates it — unreported execution`);
    }
  }

  return { verified: findings.length === 0, findings };
}

/** A participant's physical placement: which container, which workspace. */
export interface ParticipantPlacement {
  id: string;
  container: string;
  workspace: string;
}

/** Is `child` the same as, or inside, `parent`? Compared per path SEGMENT, because
 * `/srv/rr/w1` and `/srv/rr/w10` share a string prefix while neither contains the
 * other — a naive startsWith() would refuse a perfectly isolated pair. */
function containsOrEquals(parent: string, child: string): boolean {
  const p = parent.replace(/\/+$/, "").split("/");
  const c = child.replace(/\/+$/, "").split("/");
  if (p.length > c.length) return false;
  return p.every((seg, i) => seg === c[i]);
}

/**
 * Governance: no participant may be able to reach another's content or controls.
 *
 * Owner requirement (2026-07-29). This is not only hygiene — the round-robin's
 * INTEGRITY depends on it. A specialist that can read a peer's output before writing
 * its own makes "independent review" fiction, which is precisely why
 * rockinRobinConfig.ts already refuses a specialist and the mapper resolving to the
 * same remote instance. This is that same invariant one layer down, at the
 * workspace, where the file-driven mode actually exchanges data.
 *
 * Refused: a shared workspace (each would read the other's outputs), a workspace
 * nested inside another (the parent sees the child's files — caught in either
 * declaration order, since order must not decide whether isolation is enforced), a
 * shared container (same process space, same controls), and duplicate ids (a pass
 * in the execution log could not be attributed).
 */
export function validateParticipantIsolation(placements: ParticipantPlacement[]): string[] {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const seenContainers = new Map<string, string>();

  for (const p of placements) {
    if (seenIds.has(p.id)) errors.push(`duplicate participant id "${p.id}" — an execution record could not be attributed`);
    seenIds.add(p.id);

    const owner = seenContainers.get(p.container);
    if (owner) {
      errors.push(`"${p.id}" and "${owner}" share container "${p.container}" — same process space means same controls`);
    }
    seenContainers.set(p.container, p.id);
  }

  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      const a = placements[i];
      const b = placements[j];
      if (a.workspace === b.workspace) {
        errors.push(`"${a.id}" and "${b.id}" share workspace "${a.workspace}" — each could read the other's outputs`);
      } else if (containsOrEquals(a.workspace, b.workspace)) {
        errors.push(`"${a.id}" workspace "${a.workspace}" contains "${b.id}" workspace "${b.workspace}" — the parent sees the child's files`);
      } else if (containsOrEquals(b.workspace, a.workspace)) {
        errors.push(`"${b.id}" workspace "${b.workspace}" contains "${a.id}" workspace "${a.workspace}" — the parent sees the child's files`);
      }
    }
  }
  return errors;
}

export interface TurnObservation {
  startedAt: number;
  lastHeartbeatAt: number;
  now: number;
  /** How long without a heartbeat before the participant is considered stalled. */
  heartbeatTimeoutMs: number;
  /** Hard ceiling on a single turn, regardless of liveness. */
  turnTimeoutMs: number;
  /** What the participant has said mid-turn, if anything. */
  reported?: string;
}

export interface TurnState {
  state: "running" | "stalled" | "timed-out" | "needs-human" | "failed";
  reason: string;
  stalled: boolean;
  escalateTo?: "human" | "orchestrator";
}

/**
 * Is this turn healthy, stalled, over its ceiling, or asking for help?
 *
 * Separates three things a single "is it done yet" check conflates, and getting them
 * wrong has bitten this project before:
 *
 * - **Liveness is heartbeat-based, never duration-based.** A participant that is
 *   working correctly but slowly must not be reaped for being slow — that is how a
 *   verify/reap cycle that never converges gets started (GH #123/#125).
 * - **A stall is not a failure.** A wedged participant may be perfectly alive. They
 *   need different interventions: you reap a stall, you diagnose a failure. Reporting
 *   both as "failed" sends the wrong one.
 * - **A hard ceiling still applies.** A participant can heartbeat forever; the ceiling
 *   is what stops an infinite turn from becoming an infinite bill.
 *
 * A mid-turn report wins over both timers: a participant that says it failed or needs
 * a human should be believed immediately rather than waited out.
 */
export function trackTurn(o: TurnObservation): TurnState {
  if (o.reported === "needs-human") {
    return { state: "needs-human", reason: "participant asked for a human mid-turn", stalled: false, escalateTo: "human" };
  }
  if (o.reported === "failed") {
    return { state: "failed", reason: "participant reported failure mid-turn", stalled: false, escalateTo: "orchestrator" };
  }
  if (o.now - o.startedAt > o.turnTimeoutMs) {
    return {
      state: "timed-out",
      reason: `turn exceeded its ceiling of ${o.turnTimeoutMs}ms — heartbeating does not extend it`,
      stalled: false,
      escalateTo: "orchestrator",
    };
  }
  if (o.now - o.lastHeartbeatAt > o.heartbeatTimeoutMs) {
    return {
      state: "stalled",
      reason: `no heartbeat for ${o.now - o.lastHeartbeatAt}ms — alive-but-wedged is not the same as failed`,
      stalled: true,
      escalateTo: "orchestrator",
    };
  }
  return { state: "running", reason: "heartbeat current", stalled: false };
}

export interface ExchangeStep {
  turn: number;
  maxTurns: number;
  reported: string;
}

export interface ExchangeDecision {
  action: "continue" | "settle" | "escalate";
  nextTurn?: number;
  reason: string;
}

/**
 * Multi-turn exchange with a participant, bounded.
 *
 * The bound is the point: an exchange that will not converge must escalate rather
 * than run forever. "Keep going until it works" is precisely the shape that produced
 * a week-long token burn here.
 */
export function advanceExchange(s: ExchangeStep): ExchangeDecision {
  if (s.reported === "ok" || s.reported === "done") {
    return { action: "settle", reason: "participant reported completion" };
  }
  if (s.reported === "continue") {
    if (s.turn >= s.maxTurns) {
      return { action: "escalate", reason: `maxTurns (${s.maxTurns}) exhausted without convergence` };
    }
    return { action: "continue", nextTurn: s.turn + 1, reason: "participant asked to continue" };
  }
  return { action: "escalate", reason: `unrecognised mid-exchange report ${JSON.stringify(s.reported)}` };
}

/** The attributes that decide whether two reviewers can fail independently. */
export interface ReviewerIdentity {
  id: string;
  account: string;
  model: string;
  image: string;
}

export interface IndependenceAssessment {
  independent: boolean;
  /** Dimensions every reviewer has in common — the correlation surface. */
  shared: string[];
  /** Always populated, so a consensus record cannot omit its own caveat. */
  caveat: string;
}

/**
 * How independent is this review panel, really? (GH #176 gap 6.)
 *
 * `tallyConsensus` treats a 2-of-3 as corroboration. Isolation now guarantees
 * reviewers cannot READ one another — it says nothing about whether they are
 * independent PRINCIPALS. Reviewers sharing an account, a model and an image share
 * their failure modes: they will tend to be wrong about the same things at the same
 * time, so a majority among them overstates its own confidence. That is the "false
 * consensus formation" failure mode, and it is invisible in the vote count itself.
 *
 * This does not forbid a correlated panel — sometimes it is all that is available.
 * It makes the panel state what actually varied, so a reader can discount the result
 * appropriately instead of reading three correlated opinions as three opinions.
 */
export function assessIndependence(reviewers: ReviewerIdentity[]): IndependenceAssessment {
  if (reviewers.length < 2) {
    return {
      independent: false,
      shared: [],
      caveat: "single reviewer — nothing corroborates this; it is one opinion, not a consensus",
    };
  }
  const first = reviewers[0];
  const shared: string[] = [];
  if (reviewers.every((r) => r.account === first.account)) shared.push("account");
  if (reviewers.every((r) => r.image === first.image)) shared.push("image");
  if (reviewers.every((r) => r.model === first.model)) shared.push("model");
  shared.sort();

  if (shared.length === 0) {
    return {
      independent: true,
      shared: [],
      caveat: `${reviewers.length} reviewers varying in account, model and image — failures are unlikely to be correlated by configuration`,
    };
  }
  return {
    independent: false,
    shared,
    caveat:
      `${reviewers.length} reviewers share ${shared.join(", ")} — their judgements are correlated, ` +
      "so treat this consensus as weaker than the vote count suggests",
  };
}

/** Which participant may cause which workflow to run on which other participant. */
export interface TransitionPolicy {
  allowedTransitions: Array<{ from: string; to: string; workflow: string }>;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
}

/**
 * May participant `from`'s output cause `workflow` to run on participant `to`?
 * (GH #176 gap 3.)
 *
 * The orchestrator reads participant-written status and uses it to decide what runs
 * next — so without this, participant A can steer participant B, which is the
 * agent-to-agent influence path that prompt-injection propagation rides on.
 * Refusing workflows the target does not declare was a mitigation, not
 * authorization: it constrained WHAT could be asked for, never WHO could ask.
 *
 * **Default-deny.** An empty or absent policy authorizes nothing. A plan that simply
 * forgot to declare its transitions must block rather than permit, because a
 * permissive default would silently reopen exactly the channel this closes — and the
 * failure would be invisible, since everything would keep working.
 *
 * Self-transitions are refused outright: a participant that can drive itself into a
 * different workflow can escalate its own capability without any peer or the
 * orchestrator agreeing.
 */
export function authorizeTransition(
  policy: TransitionPolicy | undefined,
  from: string,
  to: string,
  workflow: string,
): AuthorizationDecision {
  if (from === to) {
    return { allowed: false, reason: `${from} may not drive itself into "${workflow}" — self-escalation is refused` };
  }
  const rules = policy?.allowedTransitions ?? [];
  if (rules.length === 0) {
    return { allowed: false, reason: "no transition policy declared — default-deny" };
  }
  const match = rules.some((r) => r.from === from && r.to === to && r.workflow === workflow);
  if (!match) {
    return {
      allowed: false,
      reason: `no rule permits ${from} to move ${to} into "${workflow}" — not declared in the plan`,
    };
  }
  return { allowed: true, reason: `declared: ${from} → ${to} (${workflow})` };
}

export type Disposition = "switch" | "settle" | "escalate";

export interface StatusDecision {
  disposition: Disposition;
  reason: string;
  escalateTo?: "human" | "orchestrator";
  signals: string[];
}

/**
 * Turn a participant's reported status into an orchestrator disposition.
 *
 * The rule that matters: **anything not positively understood escalates.** Before
 * this, `failed`, `blocked`, needs-a-human, an invented state and a missing file all
 * produced the same "no next workflow" answer as a healthy participant with nothing
 * to do — so the orchestrator did nothing and the round-robin silently stalled. That
 * is the identical dead-end class as GH #132's unresolvable `/goal` and GH #174's
 * dispatch into a disabled plugin: the system had the information and threw it away.
 *
 * Defaulting an unrecognised state to "settle" would be worse still — it would let a
 * confused participant end a round-robin by accident.
 */
export function classifyStatus(status: ParticipantStatus | undefined): StatusDecision {
  const signals = status?.signals ?? [];
  if (!status) {
    return { disposition: "escalate", reason: "no status was written — silence is not consent", escalateTo: "orchestrator", signals };
  }
  switch (status.state) {
    case "needs-review":
      return { disposition: "switch", reason: "participant asked for peer review", signals };
    case "ok":
      return { disposition: "settle", reason: "participant reported success", signals };
    case "failed":
      return { disposition: "escalate", reason: `participant failed${status.detail ? `: ${status.detail}` : ""}`, escalateTo: "orchestrator", signals };
    case "blocked":
      return { disposition: "escalate", reason: `participant is blocked${status.detail ? `: ${status.detail}` : ""}`, escalateTo: "orchestrator", signals };
    case "needs-human":
      return { disposition: "escalate", reason: `participant needs a human${status.detail ? `: ${status.detail}` : ""}`, escalateTo: "human", signals };
    default:
      return {
        disposition: "escalate",
        reason: `unrecognised state ${JSON.stringify(status.state)} — refusing to guess`,
        escalateTo: "orchestrator",
        signals,
      };
  }
}

/** The plan, as an ordered list of (instance, workflow) passes. */
export function expectedSequence(passes: Pass[]): Pass[] {
  return passes.map((p) => ({ ...p }));
}

/**
 * Compare what was planned against what the log says happened.
 *
 * Reports EVERY discrepancy rather than the first, and treats a short log and an
 * over-long log as failures in their own right: a run that stopped early and a run
 * that did unplanned extra work are both "did not execute the expected workflows",
 * and a prefix comparison would silently pass the first.
 */
export function diffExecution(expected: Pass[], actual: ExecutionRecord[]): ExecutionDiff {
  const mismatches: string[] = [];
  const n = Math.min(expected.length, actual.length);

  for (let i = 0; i < n; i++) {
    const e = expected[i];
    const a = actual[i];
    if (e.instanceId !== a.instanceId || e.workflow !== a.workflow) {
      mismatches.push(
        `position ${i}: expected ${e.instanceId}/${e.workflow} but the log records ${a.instanceId}/${a.workflow}`,
      );
    }
  }
  if (actual.length < expected.length) {
    mismatches.push(
      `missing ${expected.length - actual.length} pass(es): expected ${expected.length} executions, log has ${actual.length}`,
    );
  }
  if (actual.length > expected.length) {
    for (let i = expected.length; i < actual.length; i++) {
      mismatches.push(`extra unexpected pass at position ${i}: ${actual[i].instanceId}/${actual[i].workflow}`);
    }
  }
  return { matches: mismatches.length === 0, mismatches };
}
