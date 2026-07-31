# Rockin-Robin

**A file-driven contract for multi-agent orchestration.** Any agent, any CLI, any
model, any script, any human can fill the same slot — because the entire contract is:
read your inputs, write your outputs.

```
in/task.json    ─┐                      ┌─ out/result.json
in/control.json ─┴──▶   PARTICIPANT   ──┴─ out/status.json
```

A participant is anything that can read files and write files. The orchestrator never
learns how it ran, what its session looks like, or how to resume it — only what it read
and wrote. Proven, not assumed: a plain `sh` loop using `sed` has been a first-class
participant in a passing acceptance run, and the orchestration layer couldn't tell the
difference.

Composition works the same way. A block declares what it `requires` and what it
`satisfies`; the engine resolves a legal execution order from those declarations —
or refuses, with a reason, before anything is dispatched.

## What you get

- **Vendor-agnostic** — swap the model or tool behind a slot without touching the workflow
- **Governed** — every dispatch is bound to a nonce the participant must echo back;
  credentials are references a launcher resolves at exec time, never values the
  orchestrator sees
- **Independent by design** — reviewers sharing an account, model, or image are
  reported as correlated, not silently counted as independent confirmation
- **Audited** — an append-only, chained ledger records what was asked and what came back
- **Composable, not hand-wired** — hooks resolve execution order; cycles, missing
  producers, and duplicate producers are refused before dispatch, not discovered at runtime

Mapped to CSA AICM v1.1.0, including `IAM-18`, `AIS-11`, `AIS-13`, and `DSP-20`.

## Quick start

```bash
npm test                    # 166 tests — no host, no network, no agent required
npm run validate-workflows  # resolve the checked-in workflow blocks, check invariants
```

Two acceptance runners exercise this against real participants: `scripts/rr_acceptance_run.ts`
(three shell participants, zero agent tokens) and `scripts/rr_agentic_run.ts` (two real
agents, a genuine handoff). Both are covered in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Learn more

| | |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Engine internals, the full script inventory, the workflow block library |
| [`docs/ai-caiq/`](docs/ai-caiq/) | Two AI-CAIQ v1.1.0 self-assessments, plus the tooling that fills them |
| [`docs/PER_CONTAINER_ACCESS_SETUP.md`](docs/PER_CONTAINER_ACCESS_SETUP.md) | Per-container SSH access setup — generate your own keys, nothing here ships one |
| [`docs/spend-ledger.md`](docs/spend-ledger.md) | Measured per-dispatch costs |

MIT licensed.
