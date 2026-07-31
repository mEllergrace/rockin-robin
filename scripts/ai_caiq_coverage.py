#!/usr/bin/env python3
# build-ok: fill_ai_caiq.py WRITES a workbook; this READS one back and reports coverage per domain.
# Separate concern, and the reporting must work against a filled workbook from any source, not only
# ours — so it is not an extension point on the filler.
"""Report AI-CAIQ coverage per AICM domain: what is answered, what is still unassessed.

Exists because "fill out the AI-CAIQ" is 247 controls, and the only honest way through is
systematically, domain by domain, with evidence per answer. A bulk auto-fill would be fabrication.

Usage:
    python3 ai_caiq_coverage.py --workbook <filled.xlsx> [--answers <source.yaml>]
"""
from __future__ import annotations

import argparse
import collections
import re
import sys
from pathlib import Path

import openpyxl

SHEET = "AI-CAIQv1.1.0"
CONTROL_ID_RE = re.compile(r"^[A-Z][A-Z&]{1,3}-\d{2}$")


def coverage(workbook: Path):
    ws = openpyxl.load_workbook(workbook)[SHEET]
    per_domain = collections.defaultdict(lambda: {"total": 0, "answered": 0, "answers": collections.Counter()})
    seen = set()
    for r in range(3, ws.max_row + 1):
        qid, question = ws.cell(r, 1).value, ws.cell(r, 2).value
        if not qid or not question:
            continue
        control = str(qid).rsplit(".", 1)[0].strip()
        if not CONTROL_ID_RE.match(control) or control in seen:
            continue
        seen.add(control)
        domain = control.split("-")[0]
        d = per_domain[domain]
        d["total"] += 1
        answer = ws.cell(r, 3).value
        if answer:
            d["answered"] += 1
            d["answers"][str(answer).strip()] += 1
    return per_domain


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--workbook", required=True, type=Path)
    args = ap.parse_args()

    per_domain = coverage(args.workbook)
    total = sum(d["total"] for d in per_domain.values())
    answered = sum(d["answered"] for d in per_domain.values())

    print(f"{args.workbook.name}")
    print(f"{'domain':8} {'answered':>10} {'total':>6}   breakdown")
    print("-" * 58)
    for domain in sorted(per_domain):
        d = per_domain[domain]
        mark = " " if d["answered"] == 0 else ("*" if d["answered"] < d["total"] else "#")
        brk = ", ".join(f"{k}={v}" for k, v in sorted(d["answers"].items())) or "-"
        print(f"{mark}{domain:7} {d['answered']:>10} {d['total']:>6}   {brk}")
    print("-" * 58)
    pct = answered / total * 100 if total else 0
    print(f"  TOTAL  {answered:>10} {total:>6}   ({pct:.1f}%)")
    print(f"\n  {total - answered} controls unassessed — left EMPTY by design, not answered 'No'.")
    print("  '#' fully assessed  '*' partial  ' ' untouched")
    return 0


if __name__ == "__main__":
    sys.exit(main())
