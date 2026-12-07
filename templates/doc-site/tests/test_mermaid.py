"""Mermaid source checks that the strict MkDocs build cannot make.

Mermaid renders in the browser, so a diagram with a syntax error still builds green
and only shows up as a "Syntax error in text" bomb at the bottom of the published
page. These tests catch the mistakes that have actually happened here.
"""
import re
from pathlib import Path

import pytest

DOCS = Path(__file__).resolve().parent.parent / "docs"
FENCE_RE = re.compile(r"```mermaid\n(.*?)```", re.DOTALL)


def _diagrams():
    for page in sorted(DOCS.rglob("*.md")):
        for i, m in enumerate(FENCE_RE.finditer(page.read_text(encoding="utf-8"))):
            yield pytest.param(m.group(1), id=f"{page.relative_to(DOCS)}#{i}")


@pytest.mark.parametrize("source", list(_diagrams()))
def test_no_semicolon_in_diagram_text(source: str):
    """`;` ends a statement in Mermaid, so one inside a label or message splits it.

    "R->>R: resolve band; low + corporate network" broke the architecture page's
    sequence diagram this way.
    """
    bad = [ln.strip() for ln in source.splitlines() if ";" in ln]
    assert not bad, f"';' in Mermaid source (use ',' or ':'): {bad}"
