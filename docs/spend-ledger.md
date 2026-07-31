# AKCM run spend ledger

Kept **separate from the mapping outputs** on purpose (owner, 2026-07-30): what a run cost is an
operational record, and burying it inside a mapping document makes it invisible exactly when
someone needs to total it.

## How to read the numbers

**Token counts are measured** — taken from the Agent SDK's own `usage` on each dispatch, summed
across every turn of a round. All four categories are recorded because all four are billed at
different rates, and summing only input+output badly understates a run: one observed dispatch
created **25,247 cache tokens against 9 output tokens**.

**Dollar figures are DERIVED from an assumed rate table, not measured.** They are an estimate for
budgeting, not an invoice. Rates live in `scripts/rr_akcm_round.ts` (`RATES`, USD per 1M tokens) —
if the actual plan differs, change them there and the estimate moves with it.

| rate (USD / 1M) | assumed |
|---|---:|
| input | 5.00 |
| output | 25.00 |
| cache write | 6.25 |
| cache read | 0.50 |

## Runs

| date | item | shape | dispatches | input | output | cache write | cache read | est. USD | outcome |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| 2026-07-30 | six ATF reqs | parallel fan-out (**discarded — not a round-robin**) | 6 | 32 | 19,081 | not captured | not captured | ~$0.48 | verdicts produced, then thrown away: wrong shape, no passoff or consensus |
| 2026-07-30 | S-1 | round-robin, attempt 1 | 6 of 13 | — | — | — | — | — | FAILED at SYNTHESIZE: argument-length limit; contributions lost |
| 2026-07-30 | S-1 | **round-robin, complete** | 13 | 102 | 52,795 | 195,472 | 1,391,213 | **~$3.24** | **consensus r1/2** — 4 confirm, 2 revise |
| 2026-07-30 | 35 failing citations | **citation re-anchor, batched by expert** | 6 | 144 | 57,211 | 170,644 | 2,708,321 | **~$3.85** | **35/35 handled** — 31 anchors all verified to resolve in pinned snapshots, 4 reasoned NONEs |

## Why batching by expert is the whole cost lever

Compare the two completed runs: **13 dispatches for ONE control ($3.24)** versus **6 dispatches for
35 citations across 20 controls ($3.85)**. Nearly the same money for ~20x the work items.

The reason is that cache read dominates — 1.39M and 2.71M tokens respectively, ~26x and ~47x the
output. Each dispatch re-establishes the expert's briefing and pinned sources. So cost tracks **how
many times context is loaded**, not how much thinking happens inside a load. Batch every item that
shares an expert into a single dispatch.

A corollary worth remembering: **15 of those 35 items were initially lost to a parser bug and
recovered for free**, because raw responses are written to disk before parsing. Re-parse, never
re-dispatch.

## What the S-1 run actually cost, and why

13 dispatches: 6 CONTRIBUTE + 1 SYNTHESIZE + 6 REVIEW. The headline number is **cache read:
1,391,213 tokens**, ~26x the output. That is the pinned sources and each expert's briefing being
re-sent on every turn, and it is the dominant cost driver — not the reasoning.

Two consequences worth knowing before scaling to 25 requirements:

- **Cost scales with context carried, not answer length.** At ~$3.24 for one requirement, a full
  sweep of the 25 ATF requirements is on the order of **$80**, dominated by re-reading the same
  snapshots 13 times per requirement.
- **Cache READ is cheap per token but enormous in volume** (assumed $0.50/1M, so ~$0.70 of the
  $3.24). Cache WRITE at 195,472 tokens contributes ~$1.22. Output — the actual verdicts — is
  ~$1.32. So roughly 60% of the run pays to re-establish context the experts already had.

Reducing it means trimming what each turn carries, which is exactly what the consolidation pass is
for: one authoritative snapshot per source, derived notes deduped by content hash.

## Notes

- The first row is recorded even though its output was discarded. A ledger that only lists
  successful runs understates what was actually spent, which defeats the point of keeping one.
- Cache-write tokens dominate small dispatches: each turn re-sends the expert's `CLAUDE.md`
  briefing, so a short answer still carries a few thousand cache tokens. Rounds are therefore
  cheaper per-turn the more turns they run within the cache window.

---

## Session 2026-07-30 (post-restart): zero expert dispatches

Recorded because a ledger that only lists runs *with* dispatches hides the cheapest useful lever.

| work | expert dispatches | $ on experts |
|---|---:|---:|
| rescue artifacts from a volatile temp dir | 0 | $0.00 |
| apply 31 anchors + register them | 0 | $0.00 |
| stale the 18 affected review blocks | 0 | $0.00 |
| build + mount the grounding corpus | 0 | $0.00 |

**The audit went 36 FAIL / 0 REGISTERED → 5 FAIL / 65 REGISTERED for no expert spend at all.**
The expensive part — six experts proposing and verifying anchors against pinned snapshots — was
already paid for at **$3.85** in the prior session. Everything this session did was apply,
register, verify and make durable what that $3.85 bought.

The lesson for the remaining domains: **the dispatch is the cost; the plumbing is free.** Any run
whose output is not immediately written into the catalog, registered, and committed risks having to
be re-dispatched, which is the only way to pay twice for the same answer. Raw responses are written
to disk before parsing for exactly this reason — 15 of the 35 re-anchor items were recovered from
disk after a parser bug, at zero cost.

Cost avoided this session by not re-dispatching: **~$3.85**, twice over — once when the anchors were
recovered from the prior session's scratchpad rather than regenerated, and once when a parser-style
mistake would otherwise have meant a fresh round.

### Unbilled cost that still counted

Recreating the six containers to add the corpus mount destroyed `CONSOLIDATED.md` in five of them —
the experts' accumulated derived notes. Zero dollars, but real: that content was generated by
earlier billed runs and is not recoverable. Filed here rather than only in the commit message,
because "what did we lose" belongs next to "what did we spend".

## LOG-03, first AICM-keyed round (2026-07-30)

| | value |
|---|---:|
| dispatches | 13 |
| output | 91,992 |
| cache create | 309,235 |
| cache read | 3,787,010 |
| **est. cost** | **~$6.12** |

At the ledger's own assumed rates: output ~$2.30, cache-write ~$1.93, cache-read ~$1.89. **Roughly
2x the $3.24 S-1 round** — the prompts now carry the corpus rule and a full JSON schema, and the
reviews came back long because the reviewers actually read sources and quoted line numbers. That is
the cost of the grounding working, not waste.

**The panel rejected the mapping: 1 dissent, 5 revise, 0 concur → `contested`.** Nothing was
locked, and the dissent is recorded rather than dropped. A round that had rubber-stamped a mapping
four of its six contributors called CANNOT would have been the alarming outcome.

Budget note for the 66 unmapped controls: at ~$6/control a full sweep is **~$400**, which is not a
thing to start without a decision. The lever remains batching — one dispatch per expert carrying
many controls, as the re-anchor round did (35 items across 20 controls for $3.85). A per-control
round-robin is the expensive shape and should be reserved for controls where the verdict is
genuinely contested.

## Human Resources, first BATCHED domain (2026-07-30)

| | value |
|---|---:|
| controls | **15** |
| dispatches | 13 (6 contribute + 1 synthesize + 6 review) |
| review-phase spend (measured) | output 19,214 / cacheCreate 118,582 / cacheRead 641,933 → **~$1.54** |
| est. total for the domain | **~$3–4** |
| **per control** | **~$0.20–0.27** |

Compare LOG-03: **13 dispatches for ONE control, $6.12.** Same dispatch count, 15x the controls —
**roughly 20-25x cheaper per control.** This is the §8.3 premise confirmed by measurement, not
argument: cost tracks how often context loads, not how much work happens per load.

Revised estimate for the remaining 51 controls across 4 domains: **~$12–16**, not $400.

### The first attempt exited 4 and cost nothing extra

`parseSynthesis` sliced from the first `{` to the last `}`, which on a JSON **array** drops the
enclosing brackets and leaves comma-separated objects — a syntax error. The mapper's 19,788-byte
synthesis was **valid**; only the parse was wrong. Because raw output is written before parsing, the
fix was a re-parse and the 7 completed dispatches were reused from disk rather than re-sent.

That trap has now cost zero twice (15 of 35 re-anchor items, and this). It is also now mechanical
rather than remembered: `rr_aicm_batch.ts` reuses any raw file already on disk, so a late-phase
failure can never force a re-dispatch of an earlier phase.
