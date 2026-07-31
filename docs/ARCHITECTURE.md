# Architecture

The deep reference — engine internals, the full script inventory, and the workflow block
library in detail. Start with [`README.md`](../README.md) if you're new here; come back to
this once you need to know how a specific piece actually works.

## The engine (`src/`)

| File | Role |
|---|---|
| `rockinRobin.ts` | The core CONTRIBUTE → SYNTHESIZE → REVIEW state machine for one specialist/mapper round |
| `rockinRobinContext.ts` | Computes what data crosses between a specialist and the mapper for a given turn |
| `rockinRobinSupervisor.ts` | Bounded intervention when a remote agent gets stuck, before escalating to a human |
| `rockinRobinOrchestrator.ts` | Ties the state machine, context and supervisor together into one engine tick |
| `rockinRobinWorkflow.ts` | The file-driven workflow layer — the input/output contract, participant dispatch, isolation validation |
| `rockinRobinBlocks.ts` | Declarative workflow block definitions/loader — the composable loops in `workflows/` |
| `rockinRobinAudit.ts` | Append-only, chained audit trail with alerting (AICM `LOG-03`) |
| `rockinRobinAuditSink.ts` | File-backed persistence for the audit trail |

## The workflow block mechanism

The core, generic to any project: a block declares inputs, outputs, the hooks it requires and
satisfies, gates, a loop condition and an escalation target — any number of inputs/outputs, in
any order. Ordering is not documentation: a block declares hooks, and composition either
resolves into a legal order or is refused (`validateComposition` in `rockinRobinBlocks.ts`).

**What's actually checked into `workflows/` right now is a different thing: examples, not a
reference library.** Every block's own `source` field names where it came from, and checking
all of them shows 25 of the current 26 are application-specific — built for AKCM
(`akcm-emit`, `expert-counter`, `expert-verify`, `mapping-consensus`, `ssm-mapping-run`,
`ztaf-harden`), for the projectMan dogfooder (`deploy`, `fix-apply`, `issue-claim`,
`issue-close`, `issue-file`, `live-verify`, `regression-test`, `queue-tick`, `step-verify`,
`ui-finding-triage`, `ui-smoke`, `ui-test-sweep`, `vision-to-plan`, `playtest-refine`), or for
two other, unrelated projects (`agent-comms-relay` → `memory: project_rtl_sdr`,
`atpsiege-devloop` → `memory: project_atpsiege_devloop`). Only `rr-round` (source:
`packages/core/src/rockinRobin.ts` — Rockin-Robin's own engine) is genuinely core. This repo is
meant to be portable to any project; these are left over from projects that used it, not a
recommended starting set — treat them as worked examples of the mechanism, not as Rockin-Robin's
own building blocks.

```
$ npm run validate-workflows
loaded 26 blocks from workflows
all 26 blocks valid; composition resolves
invariants:
  deploy(21) before live-verify(22): HELD
  issue-claim(18) before fix-apply(20): HELD
```

Neither ordering is written down as a sequence. `live-verify` requires the `deployed` hook
that only `deploy` satisfies. Declaring the blocks in the opposite order changes nothing —
which is the point.

## Scripts (`scripts/`)

**Acceptance runners** — drive real participants:

- `rr_acceptance_run.ts` — three shell participants on a remote host. Costs **zero agent
  tokens**; there is a test asserting no `claude` appears in the provisioning path.
- `rr_agentic_run.ts` — two real agents with a genuine handoff. Costs real tokens, bounded
  by a turn ceiling, with no retry loop anywhere in the file.
- `rr_benchmark.ts` — measures orchestration under increasing load (1 → 3 robins). Separate
  from the acceptance runners on purpose: neither proves how the system holds up as tasks
  get harder and participant count grows, and its cost is kept explicit so it's never run
  by accident.

**Expert training**:

- `rr_expert_trainer.ts` — trains a CONTAINER expert's knowledge, since a container expert
  can't weight-train: INGEST the primitive's pinned sources, READ against them, PRUNE
  stale/contradictory/unresolvable content, TEST against an objective standard (does a
  cited anchor actually resolve in the pinned snapshot?), LOOP until the standard is met or
  a round cap hits. `workflows/brain-train.json` is the separate, weight-based (LoRA)
  trainer for experts that *can* be weight-tuned — doesn't apply to the current
  Claude-via-Agent-SDK experts, but stays available for that case.
- `rr_expert_grounding.py` — manages the grounding corpus each expert reads from (creates/
  removes none of the containers themselves — that's `remote_instance_bootstrap.py`'s job,
  kept separate on purpose).

**AICM/AKCM mapping dispatch**:

- `rr_aicm_round.ts` / `rr_aicm_batch.ts` — the CONTRIBUTE/SYNTHESIZE/REVIEW dispatch driver
  keyed to an AICM control, producing the multi-primitive shape a v2 catalog entry needs
  (`_round` = one control; `_batch` = a whole domain in one set of dispatches — 13 per
  domain instead of per control, $3.85 for 35 items vs. $6.12 for a single contested
  control).
- `rr_akcm_round.ts` — the earlier driver this extends: same state machine, keyed to an ATF
  requirement instead, returning a flat single-primitive-family shape; left as-is since
  other callers depend on it.
- `rr_reanchor_citations.ts` — repairs citation anchors on mappings that already exist (a
  different job from creating them); produces the anchors the schema gate and grounding
  audit require.

**Infrastructure**:

- `remote_instance_bootstrap.py` — bootstraps/authenticates a named remote instance (VPS +
  SSH key + container) and owns its lifecycle: provision, remove, verify, install-gvisor,
  verify-mechanism.

**AI-CAIQ tooling** — see [`../docs/ai-caiq/README.md`](ai-caiq/README.md):

- `fill_ai_caiq.py` / `ai_caiq_coverage.py` / `make_blank_ai_caiq_template.py`
