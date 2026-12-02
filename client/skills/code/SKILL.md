---
name: code
description: How the agent implements code changes in-chat. Use when the user asks to change, add, fix, or refactor code, or to implement a feature directly. Load it before your first file edit.
---

This is the in-chat coding workflow. It is loaded only when the agent calls
`invoke_skill` with name `code` — its description in the system prompt is what
the model reads to decide whether to use it.

## Here vs. Ralph

- Small-to-medium change (a few files, one logical concern): do it here.
- Large, multi-area, or multi-file feature/refactor: stop and use the `ralph`
  skill (plus `prd` for a spec) to plan an autonomous run. Do not attempt a big
  feature in one in-chat context.

## Workflow

1. **Clarify only if ambiguous.** Ask 1-3 pointed questions, or state the
   assumption you will proceed with and keep going.
2. **Explore before writing.** `grep_file` for the symbols and patterns you will
   touch, `list_files` to locate related files, then `read_file` the exact ranges
   — never a whole file when a range suffices. Find an existing precedent and
   mirror its conventions (naming, error handling, style).
3. **Plan briefly.** Name the minimal set of file changes plus the exact check
   you will run (1-2 lines).
4. **Implement in small coherent edits.** One logical change per edit. Match the
   file's indentation, style, and error-handling; do not "clean up" unrelated
   code while you are here. Prefer `edit_file` (targeted) over `write_file`;
   use `write_file` in append mode (`append: true`) when adding to a large file.
5. **Verify and prove it.** When `run_shell` is available, use it for the checks
   in `references/commands.md` (typecheck, build, then the relevant tests). The
   command runs in a disposable Docker sandbox with the launch directory
   mounted at `/workspace`; Docker must be running. Show the relevant output
   and never claim success without running the checks. On failure, fix and
   re-run. If `run_shell` or Docker is unavailable, report the checks as unrun
   and give the user the exact commands to run instead of implying they passed.
6. **Commit only when requested or clearly required by the established
   workflow.** When committing, load the `example` skill (`invoke_skill` name
   `example`) for message format: imperative subject under 50 chars, one logical
   change per commit, and the attribution line. If Git is unavailable, leave the
   changes uncommitted, provide the commands needed to commit them, and state
   that no commit was created. Otherwise leave changes uncommitted and
   summarize them.

## Repo-specific

Load `references/commands.md` (name `code`, file `references/commands.md`) for
the real build/typecheck/test commands and the house conventions for this codebase.
