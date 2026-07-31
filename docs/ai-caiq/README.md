# AI-CAIQ assessments — two subjects, deliberately never merged

Owner direction, 2026-07-30: *"we need to make sure to keep an AI-CAIQ for both the SSM tools and
the Round Robin"* — and, separately, *"don't confuse them please."* Hence two files, named for their
subjects, each stating its own scope in `meta`.

| File | Subject | Whose system | Role |
|---|---|---|---|
| [`rockin-robin.yaml`](rockin-robin.yaml) | Rockin-Robin orchestration layer | ours | OSP |
| [`ssm-factory.yaml`](ssm-factory.yaml) | Security-Standards-Mapping factory | Kurt Seifried / CSA | assessed as a chain dependency |

**These are an AUDIT TRAIL, not a STAR filing** (owner, 2026-07-30). The point is that a chain
producing agentic-trust controls can evidence its own compliance posture when asked — not a
submission to anyone.

## The actual filled workbooks

The two YAML files above are the diffable source of record; the real deliverable is the CSA
AI-CAIQ v1.1.0 workbook itself, filled from that source:

| File | Subject |
|---|---|
| [`AI-CAIQ-ssm-factory-v1.1.0.xlsx`](AI-CAIQ-ssm-factory-v1.1.0.xlsx) | Security-Standards-Mapping factory |
| [`AI-CAIQ-rockin-robin-v1.1.0.xlsx`](AI-CAIQ-rockin-robin-v1.1.0.xlsx) | Rockin-Robin |

Both are currently 247/247 controls answered (0 unassessed). Regenerate either with:

```bash
python3 scripts/fill_ai_caiq.py --template docs/ai-caiq/reference/AI_CAIQv1.1.0.xlsx \
  --answers <answers.yaml> --out docs/ai-caiq/AI-CAIQ-<subject>-v1.1.0.xlsx
python3 scripts/ai_caiq_coverage.py --workbook docs/ai-caiq/AI-CAIQ-<subject>-v1.1.0.xlsx
```

`<answers.yaml>` is a flattened `{control, answer, ssrm, implementation,
customer_responsibilities}` list derived from the corresponding source YAML above — any `ssrm`
value must already be one of the template's 11 real dropdown strings (`Owned by CSP/MP/OSP/AP/AIC`,
`Shared ...`, `Not Determined`); `fill_ai_caiq.py` hard-errors on anything else, and on an `NA`
answer that also sets `ssrm` (NA means out of scope, so ownership must be blank).

## The reference template

`reference/AI_CAIQv1.1.0.xlsx` is CSA's own published blank template — public reference material,
cited but **never committed** (see `.gitignore`). If it's missing locally, re-copy it from wherever
you keep your CSA downloads before running `fill_ai_caiq.py`.

## Why the chain needs both

The architecture being wired:

```
   AKCM                 the controls matrix — the PRODUCT being built
     ▲                  (a framework, peer of CCM/AICM — NOT an engine)
     │
  ┌──┴───────────────────────────────────────────────┐
  │  Rockin-Robin  ── the HAT: orchestration + QC     │ ← rockin-robin.yaml
  │    └─ remote expert-* harnesses ── the PROCESSORS │
  │       one per kernel primitive; verify AND counter │
  ├──────────────────────────────────────────────────┤
  │  Security-Standards-Mapping factory ── the BASE   │ ← ssm-factory.yaml
  │    7-stage mapping pipeline, engines A–K          │
  └──────────────────────────────────────────────────┘
```

A control can be satisfied by either layer, so assessing only one would let a gap hide in the seam.
Where a control is satisfied by the *other* layer, say so explicitly rather than answering "Yes" on
borrowed evidence.

## Rules for maintaining these

Maintained **as we go**, not written up at the end.

1. **Every answer carries evidence** — the command run, the file that implements it, or the test
   that pins it. An answer a reader cannot check is worth nothing.
2. **"No" is a legitimate answer.** A questionnaire answered "Yes" throughout is a red flag to any
   assessor. A genuine PARTIAL is answered "No", with the implementation text saying what does exist.
3. **Unassessed is not "No".** A control nobody has looked at goes under `unassessed:` with what it
   would take to answer it. Silence must never read as a finding.
4. **Negative findings state their search path.** "Not found at X, having checked X, Y, Z" — never
   "the system cannot do this". A negative that does not say where it looked cannot be falsified by
   a reader.
5. **Name the right control.** Getting the control ID wrong hands away an otherwise sound finding —
   see the LOG-03 note in `ssm-factory.yaml`.
