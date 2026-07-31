#!/usr/bin/env python3
# build-ok: no existing script produces a blank AI-CAIQ from a filled one. fill_ai_caiq.py
# fills a blank template; this is the missing step before it -- our only real reference file
# (the user's downloaded CSA example) already has someone else's real answers in it.
"""Clear a filled AI-CAIQ workbook's answer columns (C/D/E/F) to produce a genuinely blank
template, so fill_ai_caiq.py can be pointed at it without a stranger's real answers silently
surviving for any control we don't personally assess.

Only rows 3+ of the AI-CAIQv1.0.2 sheet are touched, and only columns C/D/E/F. Every other
tab, column, style, and embedded drawing is left byte-identical.

Usage:
    python3 make_blank_ai_caiq_template.py --source <filled.xlsx> --out <blank.xlsx>
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

import openpyxl

SHEET = "AI-CAIQv1.0.2"
FIRST_DATA_ROW = 3
ANSWER_COLS = (3, 4, 5, 6)  # C, D, E, F


def make_blank(source: Path, out: Path) -> int:
    shutil.copyfile(source, out)
    wb = openpyxl.load_workbook(out)
    ws = wb[SHEET]

    cleared = 0
    for row in range(FIRST_DATA_ROW, ws.max_row + 1):
        if not ws.cell(row, 1).value:
            continue
        for col in ANSWER_COLS:
            if ws.cell(row, col).value not in (None, ""):
                ws.cell(row, col).value = None
                cleared += 1

    wb.save(out)
    return cleared


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()

    cleared = make_blank(args.source, args.out)
    print(f"wrote {args.out}")
    print(f"  cells cleared: {cleared}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
