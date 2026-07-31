"""Tests for fill_ai_caiq.py — filling a real AI-CAIQ v1.1.0 workbook from an answers source.

The rules being pinned, all of which came from getting them wrong first:

- One control fans out to SEVERAL question rows (A&A-01 -> A&A-01.1, A&A-01.2). Every row of the
  group must be filled, or the questionnaire reads as half-answered.
- **UNASSESSED IS NOT "No".** A control nobody assessed must leave its cells EMPTY. Writing "No"
  for something never looked at manufactures a finding, which is the same class of error as
  writing evidence for a search that was never run.
- An answer naming a control ID that does not exist in the workbook is a hard ERROR, not a silent
  skip. This is the guard that caught fictional `IVS-*` IDs before (AICM v1.1 has `I&S`, not `IVS`).
- The template must never be modified in place; output is always a copy.
"""

import os
import subprocess
import sys
from pathlib import Path

import openpyxl
import pytest

REPO = Path(__file__).resolve().parent.parent

# The real CSA workbook lives in this repo's own docs/ai-caiq/reference/, not in the
# retracted ZTAF-Primitive-Mapping repo. Override with AI_CAIQ_TEMPLATE if it lives elsewhere.
TEMPLATE = Path(os.environ.get(
    "AI_CAIQ_TEMPLATE",
    REPO / "docs" / "ai-caiq" / "reference" / "AI_CAIQv1.1.0.xlsx",
))
SCRIPT = REPO / "scripts" / "fill_ai_caiq.py"
SHEET = "AI-CAIQv1.1.0"

pytestmark = pytest.mark.skipif(not TEMPLATE.exists(), reason="AI-CAIQ template workbook not present")


def _answers_yaml(tmp_path, body):
    p = tmp_path / "answers.yaml"
    p.write_text(body)
    return p


def _run(tmp_path, answers, out_name="out.xlsx", extra=()):
    out = tmp_path / out_name
    r = subprocess.run(
        [sys.executable, str(SCRIPT), "--template", str(TEMPLATE), "--answers", str(answers),
         "--out", str(out), *extra],
        capture_output=True, text=True,
    )
    return r, out


def _rows_for(ws, control):
    """Every question row belonging to a control, by col1 prefix."""
    out = []
    for r in range(3, ws.max_row + 1):
        qid = ws.cell(r, 1).value
        if qid and str(qid).rsplit(".", 1)[0] == control:
            out.append(r)
    return out


BASIC = """
meta:
  subject: "Test subject"
answers:
  - control: LOG-12
    answer: "No"
    ssrm: "OSP"
    implementation: "No run record exists."
"""


def test_fills_every_question_row_of_a_control(tmp_path):
    r, out = _run(tmp_path, _answers_yaml(tmp_path, BASIC))
    assert r.returncode == 0, r.stderr
    ws = openpyxl.load_workbook(out)[SHEET]
    rows = _rows_for(ws, "LOG-12")
    assert len(rows) >= 1
    for row in rows:
        assert ws.cell(row, 3).value == "No", f"row {row} answer not filled"
        assert ws.cell(row, 4).value == "OSP"
        assert "No run record" in str(ws.cell(row, 5).value)


def test_unassessed_controls_are_left_EMPTY_not_no(tmp_path):
    # The whole point. Silence must never read as a finding.
    r, out = _run(tmp_path, _answers_yaml(tmp_path, BASIC))
    assert r.returncode == 0, r.stderr
    ws = openpyxl.load_workbook(out)[SHEET]
    for row in _rows_for(ws, "A&A-01"):
        assert ws.cell(row, 3).value in (None, ""), "an unassessed control was given an answer"
        assert ws.cell(row, 5).value in (None, "")


def test_unknown_control_id_is_a_hard_error(tmp_path):
    # IVS-06 does not exist in AICM v1.1 (the domain is I&S). A typo must not pass silently.
    bad = _answers_yaml(tmp_path, """
answers:
  - control: IVS-06
    answer: "Yes"
    ssrm: "OSP"
    implementation: "x"
""")
    r, _ = _run(tmp_path, bad)
    assert r.returncode != 0
    assert "IVS-06" in (r.stderr + r.stdout)


def test_real_control_with_ampersand_domain_resolves(tmp_path):
    # A&A- and I&S- must survive parsing; an isalpha() filter silently dropped them once.
    ok = _answers_yaml(tmp_path, """
answers:
  - control: "I&S-06"
    answer: "Yes"
    ssrm: "OSP"
    implementation: "Per-container bridge networks."
""")
    r, out = _run(tmp_path, ok)
    assert r.returncode == 0, r.stderr
    ws = openpyxl.load_workbook(out)[SHEET]
    rows = _rows_for(ws, "I&S-06")
    assert rows, "I&S-06 not found — ampersand domain was dropped"
    assert ws.cell(rows[0], 3).value == "Yes"


def test_invalid_answer_value_rejected(tmp_path):
    bad = _answers_yaml(tmp_path, """
answers:
  - control: LOG-12
    answer: "Partial"
    ssrm: "OSP"
    implementation: "x"
""")
    r, _ = _run(tmp_path, bad)
    assert r.returncode != 0
    assert "Partial" in (r.stderr + r.stdout)


def test_template_is_not_modified_in_place(tmp_path):
    before = TEMPLATE.read_bytes()
    r, _ = _run(tmp_path, _answers_yaml(tmp_path, BASIC))
    assert r.returncode == 0, r.stderr
    assert TEMPLATE.read_bytes() == before, "the template workbook was written to"


def test_col1_derived_control_agrees_with_col9(tmp_path):
    # Cross-check: where the workbook states the control id in col9, it must match what we
    # derive from col1. A disagreement means the fill is targeting the wrong rows.
    ws = openpyxl.load_workbook(TEMPLATE)[SHEET]
    checked = 0
    for r in range(3, ws.max_row + 1):
        stated, qid = ws.cell(r, 9).value, ws.cell(r, 1).value
        if stated and qid:
            assert str(qid).rsplit(".", 1)[0] == str(stated).strip(), f"row {r}: {qid} vs {stated}"
            checked += 1
    assert checked > 200, f"only cross-checked {checked} rows"


def test_reports_coverage_counts(tmp_path):
    r, _ = _run(tmp_path, _answers_yaml(tmp_path, BASIC))
    assert r.returncode == 0, r.stderr
    # Must say how much of the questionnaire is actually answered — an assessment that doesn't
    # state its own coverage invites being read as complete.
    assert "247" in r.stdout, "did not report total control count"
    assert "1" in r.stdout


def test_na_answer_with_ssrm_is_rejected(tmp_path):
    # Per the real template's own Introduction tab: an "NA" answer means the control is out
    # of scope, and SSRM Control Ownership must be left blank. Providing an ownership value
    # alongside "NA" is a contradiction, not a value to silently write or silently drop.
    bad = _answers_yaml(tmp_path, """
answers:
  - control: LOG-12
    answer: "NA"
    ssrm: "OSP"
    implementation: "Out of scope for this component."
""")
    r, _ = _run(tmp_path, bad)
    assert r.returncode != 0
    assert "NA" in (r.stderr + r.stdout) and "ssrm" in (r.stderr + r.stdout).lower()


def test_na_answer_without_ssrm_leaves_column_d_blank(tmp_path):
    ok = _answers_yaml(tmp_path, """
answers:
  - control: LOG-12
    answer: "NA"
    implementation: "Out of scope for this component."
""")
    r, out = _run(tmp_path, ok)
    assert r.returncode == 0, r.stderr
    ws = openpyxl.load_workbook(out)[SHEET]
    for row in _rows_for(ws, "LOG-12"):
        assert ws.cell(row, 4).value in (None, ""), f"row {row}: column D not blank for NA answer"
