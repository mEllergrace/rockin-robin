"""Tests for make_blank_ai_caiq_template.py.

The user's real reference file (~/Downloads/AI_CAIQv1.0.2-*.xlsx) is not blank -- every
row already carries someone else's real answers. Using it as-is as the --template for
fill_ai_caiq.py would let those answers silently survive for any control we don't
personally assess, masquerading as "unassessed left empty" when it's actually a
stranger's filled-in data. This clears only columns C/D/E/F (rows 3+) on the
AI-CAIQv1.0.2 sheet; everything else (headers, other tabs, dropdowns, styles,
drawings) must be untouched.
"""
import subprocess
import sys
from pathlib import Path

import openpyxl
import pytest

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "make_blank_ai_caiq_template.py"
SOURCE = REPO / "docs" / "ai-caiq" / "reference" / "AI_CAIQv1.0.2-star_security_questionnaire-generated_at_2025_11_10.xlsx"
SHEET = "AI-CAIQv1.0.2"

pytestmark = pytest.mark.skipif(not SOURCE.exists(), reason="reference workbook not present")


def _run(tmp_path):
    out = tmp_path / "blank.xlsx"
    r = subprocess.run(
        [sys.executable, str(SCRIPT), "--source", str(SOURCE), "--out", str(out)],
        capture_output=True, text=True,
    )
    return r, out


def test_source_is_confirmed_not_blank_first():
    # Sanity check on the fixture itself -- if this ever fails, the reference file
    # changed and the rest of this test file's premise needs re-checking.
    ws = openpyxl.load_workbook(SOURCE)[SHEET]
    assert ws.cell(3, 3).value, "expected the reference file to already have real answers"


def test_columns_c_through_f_are_cleared(tmp_path):
    r, out = _run(tmp_path)
    assert r.returncode == 0, r.stderr
    ws = openpyxl.load_workbook(out)[SHEET]
    for row in range(3, ws.max_row + 1):
        qid = ws.cell(row, 1).value
        if not qid:
            continue
        for col in (3, 4, 5, 6):
            assert ws.cell(row, col).value in (None, ""), \
                f"row {row} col {col} not cleared (question {qid!r})"


def test_question_ids_and_columns_a_b_i_unchanged(tmp_path):
    r, out = _run(tmp_path)
    assert r.returncode == 0, r.stderr
    src_ws = openpyxl.load_workbook(SOURCE)[SHEET]
    out_ws = openpyxl.load_workbook(out)[SHEET]
    assert out_ws.max_row == src_ws.max_row
    checked = 0
    for row in range(3, src_ws.max_row + 1):
        for col in (1, 2, 9):
            assert out_ws.cell(row, col).value == src_ws.cell(row, col).value, \
                f"row {row} col {col} changed"
        if src_ws.cell(row, 1).value:
            checked += 1
    assert checked > 300, f"only checked {checked} rows"


def test_other_sheets_are_byte_identical(tmp_path):
    import zipfile
    r, out = _run(tmp_path)
    assert r.returncode == 0, r.stderr
    src_z = zipfile.ZipFile(SOURCE)
    out_z = zipfile.ZipFile(out)
    for name in ("xl/worksheets/sheet1.xml", "xl/worksheets/sheet3.xml", "xl/worksheets/sheet4.xml"):
        assert src_z.read(name) == out_z.read(name), f"{name} changed but should not have"


def test_source_file_itself_is_not_modified(tmp_path):
    before = SOURCE.read_bytes()
    r, _ = _run(tmp_path)
    assert r.returncode == 0, r.stderr
    assert SOURCE.read_bytes() == before, "the source reference file was modified"
