#!/usr/bin/env bash
# doc-site-init.sh — instantiate the doc-site scaffold (templates/doc-site/) into a
# new directory: MkDocs Material with System/Light/Dark, Quick/Deep Dive tiers,
# collapsible Background/Excursion insets, hover glossary, and an HTML overview
# deck with an Essential/Full switch. Used by the /doc-site skill.
#
# Usage:
#   doc-site-init.sh <target-dir> --name "Site name" --description "One sentence." \
#       [--repo-url https://github.com/org/repo] [--mark ABC] [--primary indigo]
#
# Refuses to write into a non-empty directory (no silent overwrite).
set -euo pipefail

CODING_REPO="${CODING_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
TEMPLATE="$CODING_REPO/templates/doc-site"

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

[[ $# -ge 1 ]] || usage
case "$1" in -h|--help) usage 0 ;; esac
TARGET="$1"; shift
NAME=""; DESC=""; REPO_URL=""; MARK=""; PRIMARY="indigo"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --description) DESC="$2"; shift 2 ;;
    --repo-url) REPO_URL="$2"; shift 2 ;;
    --mark) MARK="$2"; shift 2 ;;
    --primary) PRIMARY="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done
[[ -n "$NAME" && -n "$DESC" ]] || { echo "--name and --description are required" >&2; exit 1; }
[[ -d "$TEMPLATE" ]] || { echo "template not found: $TEMPLATE" >&2; exit 1; }

if [[ -e "$TARGET" ]] && [[ -n "$(ls -A "$TARGET" 2>/dev/null | grep -v '^\.git$' || true)" ]]; then
  echo "refusing: $TARGET exists and is not empty" >&2; exit 1
fi
mkdir -p "$TARGET"
# -R copies dotfiles too (.gitignore); node_modules is never in the template.
cp -R "$TEMPLATE"/. "$TARGET"/

# Default deck mark: initials of the first three words of the name.
if [[ -z "$MARK" ]]; then
  MARK="$(echo "$NAME" | awk '{for(i=1;i<=NF&&i<=3;i++) printf toupper(substr($i,1,1))}')"
fi

REPO_LINES=""
if [[ -n "$REPO_URL" ]]; then
  REPO_LINES="repo_url: $REPO_URL
repo_name: ${REPO_URL#https://*/}"
fi

NAME="$NAME" DESC="$DESC" MARK="$MARK" PRIMARY="$PRIMARY" REPO_LINES="$REPO_LINES" \
DATE="$(date +%Y-%m-%d)" python3 -I - "$TARGET" <<'PY'
import os, pathlib, sys
root = pathlib.Path(sys.argv[1])
subs = {
    "{{SITE_NAME}}": os.environ["NAME"],
    "{{SITE_DESCRIPTION}}": os.environ["DESC"],
    "{{DECK_MARK}}": os.environ["MARK"],
    "{{PRIMARY}}": os.environ["PRIMARY"],
    "{{REPO_LINES}}": os.environ["REPO_LINES"],
    "{{DATE}}": os.environ["DATE"],
}
for p in root.rglob("*"):
    if not p.is_file() or "node_modules" in p.parts or p.suffix not in {".md", ".yml", ".html", ".txt"}:
        continue
    text = p.read_text(encoding="utf-8")
    new = text
    for k, v in subs.items():
        new = new.replace(k, v)
    if new != text:
        p.write_text(new, encoding="utf-8")
left = [str(p) for p in root.rglob("*") if p.is_file() and "node_modules" not in p.parts
        and p.suffix in {".md", ".yml", ".html"} and "{{" in p.read_text(encoding="utf-8")]
if left:
    sys.exit(f"unresolved placeholders in: {left}")
PY

echo "doc-site scaffold written to $TARGET"
echo "next: cd $TARGET && make serve   (then: make check before every commit)"
