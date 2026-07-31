#!/usr/bin/env python3
# build-ok: no existing script fills a questionnaire workbook. The check_*.py scripts here VALIDATE
# catalog/vocabulary YAML; projectMan's aicm_map.py READS the AICM workbook to emit a mapping doc.
# This writes answers INTO a real AI-CAIQ workbook, which neither does and neither extends cleanly.
"""Fill a real AI-CAIQ v1.1.0 workbook from a YAML answers source.

The spreadsheet is the deliverable — it is what anyone is actually handed. The YAML alongside it is
the diffable source, so answers stay reviewable in git instead of buried in a binary.

Two properties this enforces, both learned the hard way:

- **UNASSESSED IS NOT "No".** Controls absent from the answers file are left EMPTY. Writing "No"
  for a control nobody examined manufactures a finding out of silence.
- **An unknown control ID is a hard error.** Fictional IDs are exactly what a questionnaire must
  not contain (AICM v1.1's domain is ``I&S``; ``IVS-*`` does not exist and was invented once).

Usage:
    python3 fill_ai_caiq.py --template <blank.xlsx> --answers <answers.yaml> --out <filled.xlsx>
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
from pathlib import Path

import openpyxl
import yaml

SHEET = "AI-CAIQv1.1.0"
FIRST_DATA_ROW = 3
COL_QUESTION_ID = 1
COL_ANSWER = 3
COL_SSRM = 4
COL_IMPLEMENTATION = 5
COL_CUSTOMER_RESP = 6
COL_CONTROL_ID = 9

VALID_ANSWERS = {"Yes", "No", "NA"}

# Must accept ampersand domains: A&A, I&S. An isalpha() filter silently dropped them once.
CONTROL_ID_RE = re.compile(r"^[A-Z][A-Z&]{1,3}-\d{2}$")


def control_of(question_id: str) -> str:
    """'A&A-01.1' -> 'A&A-01'. Derived from col1 rather than forward-filling col9, which is only
    populated on the first row of each control group."""
    return str(question_id).rsplit(".", 1)[0].strip()


def index_workbook(ws) -> dict[str, list[int]]:
    """control id -> every question row belonging to it.

    The sheet ends with trailer rows ("End of Standard", a copyright notice) that carry text in
    col1 but no question. Without both guards below they parse as two extra "controls" and the
    coverage denominator silently becomes 249 instead of the real 247 — which would understate
    how much of the questionnaire is answered.
    """
    rows: dict[str, list[int]] = {}
    for r in range(FIRST_DATA_ROW, ws.max_row + 1):
        qid = ws.cell(r, COL_QUESTION_ID).value
        if not qid or not ws.cell(r, 2).value:
            continue
        control = control_of(qid)
        if not CONTROL_ID_RE.match(control):
            continue
        rows.setdefault(control, []).append(r)
    return rows


def fill(template: Path, answers_path: Path, out: Path) -> tuple[int, int, int]:
    src = yaml.safe_load(answers_path.read_text()) or {}
    answers = src.get("answers") or []

    # Copy first; the template is never written to.
    shutil.copyfile(template, out)
    wb = openpyxl.load_workbook(out)
    ws = wb[SHEET]
    index = index_workbook(ws)

    unknown = [a["control"] for a in answers if str(a["control"]).strip() not in index]
    if unknown:
        raise SystemExit(
            f"ERROR: control ID(s) not present in this workbook: {', '.join(unknown)}\n"
            f"       The workbook defines {len(index)} controls. A wrong ID means the answer would "
            f"silently land nowhere — check the domain prefix (AICM v1.1 uses I&S, not IVS)."
        )

    bad = [f"{a['control']}={a.get('answer')!r}" for a in answers
           if str(a.get("answer", "")).strip() not in VALID_ANSWERS]
    if bad:
        raise SystemExit(
            f"ERROR: answer must be one of {sorted(VALID_ANSWERS)} — got: {', '.join(bad)}\n"
            f"       A genuine PARTIAL is answered 'No', with the implementation text saying what "
            f"does exist. There is no 'Partial' in the AI-CAIQ vocabulary."
        )

    na_with_ssrm = [a["control"] for a in answers
                    if str(a.get("answer", "")).strip() == "NA" and a.get("ssrm")]
    if na_with_ssrm:
        raise SystemExit(
            f"ERROR: control(s) answered 'NA' with an 'ssrm' value set: {', '.join(na_with_ssrm)}\n"
            f"       Per the template's own Introduction tab, 'NA' means out of scope and SSRM "
            f"Control Ownership must be left blank. Remove 'ssrm' from these answers."
        )

    filled_rows = 0
    for a in answers:
        control = str(a["control"]).strip()
        for r in index[control]:
            ws.cell(r, COL_ANSWER).value = str(a["answer"]).strip()
            if a.get("ssrm"):
                ws.cell(r, COL_SSRM).value = str(a["ssrm"]).strip()
            if a.get("implementation"):
                ws.cell(r, COL_IMPLEMENTATION).value = " ".join(str(a["implementation"]).split())
            if a.get("customer_responsibilities"):
                ws.cell(r, COL_CUSTOMER_RESP).value = " ".join(
                    str(a["customer_responsibilities"]).split())
            filled_rows += 1

    wb.save(out)
    return len(answers), len(index), filled_rows


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--template", required=True, type=Path)
    ap.add_argument("--answers", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()

    answered, total, rows = fill(args.template, args.answers, args.out)
    pct = (answered / total * 100) if total else 0.0
    print(f"filled {args.out}")
    print(f"  controls answered : {answered} of {total} ({pct:.1f}%)")
    print(f"  question rows set : {rows}")
    print(f"  remaining {total - answered} controls left EMPTY — unassessed, not 'No'.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
