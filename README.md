# Rockin-Robin

**Round-robin multi-agent orchestration with a file-driven participant contract.**
Vendor-agnostic, governed, and provable.

A participant reads its declared inputs and writes its declared outputs — any number,
in any order. That is the entire contract — which is why a Claude agent, another
vendor's CLI, a local model, a shell script, or a human can each fill the same slot,
and the orchestrator cannot tell the difference.

## Why the contract is this small

The hard problem in multi-agent dispatch is that agentic CLIs share no standard for
launch, resume, poll-status and stop. A file contract sidesteps it: the orchestrator
never learns how a participant ran, what its session ids look like, or how to resume it.

Inputs and outputs aren't fixed in number or shape — a block declares whatever it needs
and hooks wire them together, so composing a new workflow doesn't mean touching the
contract. (The acceptance runs so far all happen to use one task channel and one
control channel each — that's a convention those runs picked, not a limit.)

The proof this isn't a Claude-shaped abstraction in disguise: a `sh` loop using `sed`
to read its control channel has been a first-class participant in a passing acceptance
run. The orchestration layer could not tell.

## What it guarantees

| Property | Mechanism |
|---|---|
| The evidence isn't owned by the audited party | the orchestrator holds a dispatch ledger; a participant's log is corroboration, and disagreement is a finding |
| Outputs are bound to the dispatch that asked for them | a per-dispatch nonce the participant must echo back |
| One participant can't steer another | transition authorization, **default-deny**; self-transitions refused |
| Participants can't reach each other | separate container, non-overlapping workspace, validated before provisioning |
| Failure never reads as "nothing to do" | unknown / failed / blocked / absent status escalates; needs-human routes to a human |
| Loops end | `loop.until` mandatory; `loop.endedBy` may be `owner` or `condition`, **never the agent itself** |
| Consensus states its own weakness | reviewers sharing an account, model or image are reported as correlated |
| Credentials never cross the orchestrator's desk | participants carry secret *references*; a launcher injects values at exec time |

Mapped to CSA AICM v1.1.0 — including `IAM-18 Agent Access Restriction`, `AIS-11 Agents
Security Boundaries`, `AIS-13 AI Sandboxing`, `DSP-20 Data Provenance and Transparency`.

## Quick start

```bash
npm test                    # 166 tests — no host, no network, no agent
npm run validate-workflows  # resolve the workflow blocks currently checked in, check invariants
```

Two acceptance runners exercise this against real participants — `scripts/rr_acceptance_run.ts`
(three shell participants, zero agent tokens) and `scripts/rr_agentic_run.ts` (two real agents,
a genuine handoff). Both are covered in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Learn more

This README is the front door, not the reference. For the rest:

| Doc | What's there |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | The engine (`src/`) file by file, the full workflow block library, and every script in `scripts/` |
| [`docs/ai-caiq/`](docs/ai-caiq/) | The two AI-CAIQ self-assessments (SSM factory, Rockin-Robin itself) and the tooling that fills them |
| [`docs/PER_CONTAINER_ACCESS_SETUP.md`](docs/PER_CONTAINER_ACCESS_SETUP.md) | Full setup for per-specialist-container SSH access (GH #4) — generate your own keys, nothing here ships one |
| [`docs/acceptance/`](docs/acceptance/) | Real acceptance-run records |
| [`docs/spend-ledger.md`](docs/spend-ledger.md) | Measured per-dispatch costs |

`docs/RESTART-HERE.md` and `docs/PASSOFF-2026-07-30*.md` are superseded — see
`AKCM-Mappings/docs/HANDOFF.md` instead (`docs/PIPELINE-CONFORMANCE-GAP.md` explains why).

## Status

Extracted from the projectMan dogfooder (projectMan#177). The pure orchestration core,
the block library and the control plane live here; wiring the dogfooder to call this
service across the boundary is in progress.

MIT.
