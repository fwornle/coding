"""Structural guards for the tiered documentation pages.

A tiered page is a *shell*: an H1, a sentence of shared context, then one
``pymdownx.tabbed`` set whose Deep Dive tab is a single ``--8<--`` include of a
partial under ``docs/_tiers/``. The body is never re-indented -- it is moved
verbatim, so every heading anchor in it survives the move byte-identical.

Three of the four rules below exist because the failure they catch is SILENT:

* **Labels must be exact and ordered.** ``content.tabs.link`` is enabled in
  mkdocs.yml, which syncs tabs across pages BY LABEL TEXT and remembers the
  choice. One page spelling a tier differently silently opts out, and a reader
  who picked Quick lands on whatever that page's first tab happens to be.

* **No heading text may repeat across tiers of one page.** Markdown does not
  know about tabs: the ``toc`` extension sees both tiers as one document, so the
  second use of a heading is renamed ``#foo`` -> ``#foo_1``. Deep Dive renders
  last and carries every anchor the site already links to, so a careless Quick
  heading moves a Deep Dive anchor and breaks inbound links with no warning.
  The fix is always to rename the NEW heading, never the Deep Dive one. This
  rule fired 15 times across the equivalent rollout in the `coding` repo, every
  time against an author who knew about it.

* **Every include target must exist, and no partial may be orphaned.**
  ``check_paths: true`` in mkdocs.yml makes a missing target fail the build, but
  nothing catches a partial that no page includes any more -- it would simply
  stop being published, quietly.

* **Every page must be in the nav.** MkDocs reports a page missing from the nav
  at INFO, so ``--strict`` does NOT fail on it: a chapter that was written but
  never linked builds green and is reachable only by guessing its URL. The
  code-along in ``docs/build/`` is ordered, which makes a missing chapter worse
  than a missing standalone page -- it breaks the sequence rather than hiding one
  leaf.

Note that the page scan is RECURSIVE (see ``_all_pages``). It was not originally,
and ``docs/build/`` would have slipped past every rule above.

The build (``mkdocs build --strict``) and these tests between them cover
structure. Neither can tell you whether a Quick tier is genuinely a three-minute
read; that still needs a human.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

DOCS = Path(__file__).resolve().parent.parent / "docs"
TIERS = DOCS / "_tiers"

# Exact, ordered. See the content.tabs.link note in the module docstring.
TIER_LABELS = ["⚡ Quick (~3 min)", "📚 Deep Dive (full)"]

TAB_RE = re.compile(r'^=== "(.+)"$', re.MULTILINE)
INCLUDE_RE = re.compile(r'^\s*--8<--\s+"([^"]+)"\s*$', re.MULTILINE)
# Fenced code is tracked so a "## " inside a bash block is not read as a heading.
FENCE_RE = re.compile(r"^\s*(```|~~~)")
HEADING_RE = re.compile(r"^\s*(#{1,6})\s+(.*?)\s*#*\s*$")


def _all_pages() -> list[Path]:
    """Every published page, at any depth, excluding the tier partials.

    RECURSIVE on purpose. ``docs/build/`` holds the code-along chapters, and a
    non-recursive ``glob`` made every rule below silently skip them: their tier
    labels went unchecked, and their partials under ``_tiers/build/`` were
    reported as orphans because no page appeared to include them.

    ``_tiers/`` is filtered out because a partial is not a page -- ``exclude_docs``
    in mkdocs.yml keeps it from being published, and it is reached only through
    the ``--8<--`` include in its shell.
    """
    return [p for p in DOCS.rglob("*.md") if TIERS not in p.parents]


def _shell_pages() -> list[Path]:
    """Pages carrying a tier label. Detected by LABEL, not by the presence of
    ``=== "``, so a page that tabs for some other reason (CDK vs Terraform, say)
    is not held to tier rules."""
    return sorted(
        p
        for p in _all_pages()
        if any(label in p.read_text(encoding="utf-8") for label in TIER_LABELS)
    )


def _headings(text: str, *, expand_from: Path | None = None) -> list[str]:
    """Heading texts in ``text``, lower-cased, with ``--8<--`` includes expanded.

    Expanding is the point: the Deep Dive tier's headings live in the partial, so
    a version of this check that read only the shell would compare Quick against
    an empty set and never fire.
    """
    out: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        inc = INCLUDE_RE.match(line)
        if inc and expand_from is not None:
            target = expand_from / inc.group(1).split(":")[0]
            if target.is_file():
                out.extend(_headings(target.read_text(encoding="utf-8")))
            continue
        m = HEADING_RE.match(line)
        if m:
            out.append(m.group(2).strip().lower())
    return out


def _tier_bodies(text: str) -> dict[str, str]:
    """Split a shell page into ``{label: body}``."""
    marks = [(m.start(), m.group(1)) for m in TAB_RE.finditer(text)]
    bodies = {}
    for i, (start, label) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(text)
        bodies[label] = text[start:end]
    return bodies


pages = _shell_pages()
# ids keep a failure readable: "test_x[coder-platform.md]" not "test_x[2]".
pytestmark = pytest.mark.skipif(not pages, reason="no tiered pages yet")


@pytest.mark.parametrize("page", pages, ids=lambda p: p.name)
def test_tier_labels_are_exact_and_ordered(page: Path):
    text = page.read_text(encoding="utf-8")
    # Only top-level tabs; a nested tab set is indented and must not be counted.
    labels = TAB_RE.findall(text)
    assert labels == TIER_LABELS, (
        f"{page.name}: tier labels must be exactly {TIER_LABELS} in that order, got "
        f"{labels}. content.tabs.link matches by label text -- a difference here "
        f"silently drops readers onto the wrong tab."
    )


@pytest.mark.parametrize("page", pages, ids=lambda p: p.name)
def test_deep_dive_include_resolves(page: Path):
    text = page.read_text(encoding="utf-8")
    includes = INCLUDE_RE.findall(text)
    assert includes, f"{page.name}: Deep Dive tier must be a --8<-- include"
    for target in includes:
        resolved = DOCS / target.split(":")[0]
        assert resolved.is_file(), f"{page.name}: include target {target} does not exist"


@pytest.mark.parametrize("page", pages, ids=lambda p: p.name)
def test_no_heading_text_is_reused_across_tiers(page: Path):
    text = page.read_text(encoding="utf-8")
    seen: dict[str, str] = {}
    clashes: list[str] = []
    for label, body in _tier_bodies(text).items():
        for h in _headings(body, expand_from=DOCS):
            if h in seen:
                clashes.append(f"{h!r} in both {seen[h]!r} and {label!r}")
            else:
                seen[h] = label
    assert not clashes, (
        f"{page.name}: heading text reused across tiers -- "
        + "; ".join(clashes)
        + ". The second occurrence gets renamed #foo -> #foo_1, and Deep Dive "
        "renders last so it is the tier that loses its anchor. Rename the "
        "Quick heading, not the Deep Dive one."
    )


def test_every_partial_is_included_by_exactly_one_page():
    if not TIERS.is_dir():
        pytest.skip("no _tiers/ directory yet")
    included: dict[str, list[str]] = {}
    for page in _all_pages():
        for target in INCLUDE_RE.findall(page.read_text(encoding="utf-8")):
            included.setdefault(target.split(":")[0], []).append(page.name)

    partials = {str(p.relative_to(DOCS)) for p in TIERS.rglob("*.deep.md")}
    orphans = sorted(partials - included.keys())
    assert not orphans, (
        f"orphaned tier partials, included by no page: {orphans}. "
        "They are excluded from the nav, so they would simply stop being published."
    )
    # Scoped to tier partials on purpose. Sharing is a defect for a *.deep.md
    # body -- two pages including one would publish its headings twice and the
    # duplicate anchors would collide. A diagram snippet under _diagrams/ has no
    # headings and exists precisely to be included by every chapter, so the same
    # rule would forbid the thing it is there for.
    shared = {
        t: pages_
        for t, pages_ in included.items()
        if len(pages_) > 1 and t.endswith(".deep.md")
    }
    assert not shared, f"a tier partial is included by more than one page: {shared}"


def test_every_page_is_reachable_from_the_nav():
    """A page absent from the nav builds green and is unreachable.

    Only ``--strict`` failures stop a release, and MkDocs logs this one at INFO.
    The check is deliberately textual rather than a YAML parse: mkdocs.yml carries
    ``!!python/name:`` tags that ``yaml.safe_load`` refuses, and matching the path
    string is enough to catch the failure this exists for.
    """
    config = (DOCS.parent / "mkdocs.yml").read_text(encoding="utf-8")
    nav = config.split("nav:", 1)[1].split("\nextra_javascript:", 1)[0]

    missing = sorted(
        str(page.relative_to(DOCS))
        for page in _all_pages()
        if f" {page.relative_to(DOCS).as_posix()}" not in nav
    )
    assert not missing, (
        f"pages not in the mkdocs.yml nav: {missing}. MkDocs reports this at INFO, "
        "so --strict will not catch it and the page publishes unreachable."
    )


def test_no_published_page_is_gitignored():
    """A gitignored page builds perfectly on the author's machine and does not
    exist in CI.

    ``.gitignore`` carried a bare ``build/`` for Python packaging artifacts, which
    matches at ANY depth -- so the whole ``docs/build/`` section was invisible to
    git. MkDocs builds from the filesystem, so the site looked complete locally
    while a clean checkout had eight nav entries pointing at files that had never
    been committed, and --strict would fail there and only there.
    """
    import subprocess

    pages = [str(p) for p in _all_pages()] + [str(p) for p in TIERS.rglob("*.deep.md")]
    result = subprocess.run(
        ["git", "check-ignore", "--stdin"],
        input="\n".join(pages),
        capture_output=True,
        text=True,
        cwd=DOCS.parent,
    )
    # exit 0 means at least one path matched an ignore rule; 1 means none did.
    ignored = sorted(line for line in result.stdout.splitlines() if line.strip())
    assert not ignored, (
        f"documentation pages matched a .gitignore rule: {ignored}. They build "
        "locally and are absent from a clean checkout."
    )


