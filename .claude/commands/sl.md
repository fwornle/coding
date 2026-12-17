---
name: sl
description: Load session logs (LSL) from current and coding projects for continuity
argument-hint: Optional number of files to load (default auto-detects based on length)
---

# Session Logs (/sl) - Session Continuity Command

Load and summarize recent Live Session Logs (LSL) to provide continuity from previous work sessions.

## Instructions

**Goal**: Load recent LSL files and produce a summary to establish context continuity.

### Tooling Rules (read first — these keep /sl prompt-free)

**Use exactly the two `ls` forms below for discovery, and `Read` for content. Nothing else.**

> Do NOT use `Glob`. Claude Code no longer exposes a `Glob` tool to the main agent — search is
> done through `Bash`. An earlier version of this skill mandated `Glob` and banned `Bash`
> outright, which made every `/sl` run open with an apology about the preferred tool being
> unavailable before falling back to an ad-hoc `find`. The two commands below are the
> replacement; they are pre-allowed, so they do not prompt.

The two allowed discovery commands (`<ROOT>` is `.coding/history` for the current project,
or the absolute coding path for Step 3):

> `<ROOT>` is the repo's learning checkout (`<repo>/.coding/history`). A repo nobody has
> launched since per-repo tenancy has no `.coding/` yet and keeps a REAL `.specstory/history`
> directory instead — use that as `<ROOT>` there (the same rule as `lib/history/paths.cjs`).
> Never read through `.specstory/history` when `.coding/` exists: it is only a leftover
> symlink.

```
ls -d <ROOT>/[0-9][0-9][0-9][0-9]/[0-9][0-9]      # list YYYY/MM tranche dirs, oldest→newest
ls -1r <ROOT>/<YYYY>/<MM>                          # list one month's files, NEWEST FIRST
```

Both are matched by user-level allow rules (see [Permissions](#permissions)), so they run
prompt-free in **any** project.

Two things the numeric `[0-9]` pattern buys you — do not "simplify" it away:

- `.coding/history` also contains non-LSL subtrees (`logs/`, `docs/`). A recursive
  `**/*.md` sweep over the coding project returns **~23,000 files**, almost all noise. The
  numeric year/month pattern selects only real LSL tranches.
- Listing one month at a time keeps the result at tens of files, not thousands.

**Never** reach for these — each one triggers a prompt even where a matching `Bash(...)` allow
rule exists, because the permission matcher cannot statically resolve the command it runs:

- `find … -exec <cmd>` (the `-exec` payload is opaque to the matcher)
- `xargs <cmd>` / `` `cmd` `` / `$(cmd)` (nested command)
- pipelines (`ls … | head`, `find … | sort`) — every stage needs its own allow rule, and the
  project-scoped ones only exist in `coding`

If you catch yourself writing a shell one-liner to size or filter these files: stop, use the
two `ls` forms plus `Read`. That includes **`grep`, `cut`, `wc`, `for` loops and `python -c`
over LSL content** — there is no "just this once to skim" exception, and no step below needs
one. Also never `cd` into the history tree: the working directory persists across calls, so
every later relative path (including the two `ls` forms) silently breaks.

**Budget: at most ~6 tool calls in total** (2 `ls` + up to 4 `Read`s, plus the same for
Step 3). If the newest files are trivial (only "retry", API errors, `/sl` itself), that IS the
finding — report it and walk back by filename with `Read`; do not start forensics.

**Token budget: ~20k tokens of log content in total. Never `Read` a `.jsonl` file whole.**
A `.jsonl` line carries a full tool result (CI logs, diffs, command output), so one hour of
work is routinely 50k+ tokens — a whole-file read of two files filled half a 400k window
before the session had done anything (2026-12-16). Read the **tail** instead (see
[Reading a file's tail](#reading-a-files-tail)); the summary needs the prompts and outcomes,
not every tool result.

### Step 1: Determine Current Project

1. Get the current working directory
2. Identify the project name (the directory that contains `.coding/history`)
3. Note if this IS the `coding` project or a DIFFERENT project

### Step 2: Load LSL Files from Current Project

1. `ls -d .coding/history/[0-9][0-9][0-9][0-9]/[0-9][0-9]` — take the **last** line as the
   newest tranche. Files are nested by year/month (`.coding/history/YYYY/MM/`); a flat
   `.coding/history/*.md` finds nothing.
2. `ls -1r .coding/history/<YYYY>/<MM>` for that tranche — newest first.
   **This orders by filename, NOT by modification time**, which is what you want: filenames
   are date-encoded (`YYYY-MM-DD_HHMM-HHMM-<hash>.<ext>`) and are the only reliable ordering.
   A `git checkout`, clone, or submodule update rewrites mtimes wholesale and would surface
   months-old files as "most recent".
   Suffixed siblings (`…-1_<hash>`, `…-2_<hash>`) are continuations of the same time
   tranche — treat them as one session, newest suffix last.
   If the newest tranche has too few files, repeat for the preceding month.

   **Two formats coexist.** Current files are `.jsonl` (pi session format); older ones are
   `.md`. The backfill converts in batches, so a mixed directory is normal — read whichever
   is there, and do not assume an extension when globbing.
3. **Read the tail** of the most recent file (see
   [Reading a file's tail](#reading-a-files-tail)) — never the whole file.

   For a `.jsonl` file, each line is one entry. What you care about:
   - `{"type":"custom","customType":"lsl.tranche"}` — the header: window, agent, project,
     and whether the session was redirected from another project.
   - `{"type":"custom","customType":"lsl.promptSet"}` — one per prompt set; `data.promptSetId`
     is the `ps_<ms>` id that used to be an `<a name>` anchor.
   - `{"type":"message"}` — `message.role` is `user`, `assistant` or `toolResult`. User prompts
     are the `text` blocks under a `user` message; tool calls are `toolCall` blocks under an
     `assistant` message, paired to a `toolResult` by `toolCallId`.
   - `{"type":"session","parentSession":"…"}` — the previous rotation part. Follow it backwards
     when a session spans several files.

   Do not grep for prompts instead of reading the tail: lines are JSON with escaped quotes, so a pattern
   like `"role":"user"` silently misses nested content and returns nothing, which looks
   exactly like an empty log.

   Error-only prompt sets (`API Error: 502 …`, `Not logged in`) mean the session never did
   the work — the last *real* prompt before them is the open item; say so in the summary.

4. Judge length from what `Read` returned:
   - **Short** (the whole file fit in the tail, or the content is one aborted/trivial
     exchange) → also read the tail of the next 1-2 files back
   - Skip files that only record a prior `/sl` invocation — they carry no work context
5. Note the **timestamp range** from the oldest loaded file's filename

### Step 3: Load Coding Project LSL Files (Cross-Project Context)

**Only if current project is NOT `coding`:**

1. `ls -d "$CODING_REPO"/.coding/history/[0-9][0-9][0-9][0-9]/[0-9][0-9]`,
   then `ls -1r "$CODING_REPO"/.coding/history/<YYYY>/<MM>` for the
   tranche(s) covering the Step 2 range
2. Find files that fall within or overlap the timestamp range from Step 2
3. **Read the tail** of the most recent coding LSL file from that time range
4. If that file is short, also read the tail of 1-2 previous files from coding

**If current project IS `coding`:** Skip this step (already handled in Step 2)

### Step 4: Produce Summary

Create a concise summary covering:

1. **Time Range**: When these sessions occurred
2. **Projects Involved**: Which projects had activity
3. **Key Topics/Tasks**: Main things worked on in each session
4. **Current State**: What was left in progress or recently completed
5. **Suggested Next Steps**: Any obvious continuity items

Format the summary as:

```
## Session Continuity Summary

**Time Range**: [oldest file date] to [newest file date]
**Projects**: [list of projects with activity]

### Recent Work:
- [Project A]: [Brief description of main tasks]
- [Project B]: [Brief description of main tasks]

### Current State:
[What was in progress or just completed]

### Suggested Continuity:
[Any obvious next steps or items to pick up]
```

## File Selection Logic

- **Primary criterion**: Recency **by filename date**, not mtime (see Step 2)
- **Secondary criterion**: Length (short files trigger loading more files)
- **Tertiary criterion**: Cross-project relevance (coding project files during same timeframe)

## Reading a file's tail

Two `Read` calls, no shell:

1. **Probe the length**: `Read` with `offset: 100000, limit: 1`. It returns only a warning —
   "The file has N lines." — at almost no token cost. (Do not shell out to `wc`/`ls -l`.)
2. **Read the tail**: `Read` with `offset: max(1, N - 40)` and `limit: 40`.
   For a `.md` file use the last ~150 lines instead; its lines are short.

If those 40 lines hold no `user` message (one long agentic turn), read the 40 before them —
once. Do not page further back through the same file: walk to the previous FILE instead.
Older prompt sets in the same file are what the newest ones already superseded.

## Size Thresholds

Judged from the probe's line count and the tail you read.

- **Short**: N ≤ 40 (the tail was the whole file), or a single aborted/trivial exchange →
  read the tail of 1-2 previous files
- **Sufficient**: the tail holds 2+ real prompt sets with their outcomes → enough alone
- **Never**: a whole-file read of a `.jsonl` over 40 lines, or `allow_large`

## Path Constants

- Current project LSL: `.coding/history/YYYY/MM/*.{jsonl,md}`
- Coding project LSL: `$CODING_REPO/.coding/history/YYYY/MM/*.{jsonl,md}`

## Permissions

`/sl` is designed to run with **zero permission prompts** in any project. That relies on six
user-level rules in `~/.claude/settings.json`:

```json
"Read(//<your-home>/**/.coding/history/**)",
"Read(//<your-coding-checkout>/.coding/history/**)",
"Bash(ls -d .coding/history/:*)",
"Bash(ls -1r .coding/history/:*)",
"Bash(ls -d /<your-coding-checkout>/.coding/history/:*)",
"Bash(ls -1r /<your-coding-checkout>/.coding/history/:*)"
```

For a repo still on the legacy layout (see the note under Tooling Rules), the same six rules
with `.specstory/history` in place of `.coding/history` cover it.

Substitute your own absolute paths. Permission rules are matched as literal globs —
unlike the commands above, they do **not** expand `$CODING_REPO` or `~`, so a rule written
with a variable in it silently matches nothing.

The relative pair covers whatever project is current; the absolute pair covers the
cross-project access in Step 3 (needed because that path is outside the workspace whenever the
current project is not `coding`). They are user-level, so they apply everywhere — project
`.claude/settings.local.json` allow rules do NOT, which is why an ad-hoc `find` or `ls` in a
different shape prompts outside `coding`.

If a prompt ever appears, the cause is almost always a command that deviates from the two
exact `ls` forms — a different flag order, a pipe, or a `find`. Re-read the Tooling Rules
rather than adding a rule.

## User Arguments

If user provides `$ARGUMENTS`:
- Number (e.g., "3"): Load exactly that many recent files per project
- "all": Load all files from today
- Empty/default: Use automatic length-based detection

---

**Begin by identifying the current project and loading the most recent LSL file.**
