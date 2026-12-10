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
2. **Explore before writing.** `search_code` for a repo-wide regex across many
   files (it honors `.gitignore`, skips runtime dirs, and bounds the results);
   `grep_file` to look inside one large file; `list_files` to locate related
   files; then `read_file` the exact ranges — never a whole file when a range
   suffices. Find an existing precedent and mirror its conventions (naming,
   error handling, style).
3. **Plan briefly.** Name the minimal set of file changes plus the exact check
   you will run (1-2 lines).
4. **Implement in small coherent edits.** One logical change per edit. Match the
   file's indentation, style, and error-handling; do not "clean up" unrelated
   code while you are here. Prefer `edit_file` (targeted) over `write_file`;
   for a coherent set of changes across several files prefer `patch_files`
   (one atomic operation — the whole patch is validated before any file is
   written, so a single bad entry leaves nothing changed). To append to a large
   file use `write_file` with `append: true` (first chunk with the default
   overwrite, then each following chunk with `append: true`).
5. **Verify — and report it honestly.** The client names this repo's checks in
   your system prompt (from its `package.json`: `typecheck`/`build`/`test`/`lint`
   plus the canonical full check). Run the relevant one via the built-in
   `run_command` tool when command execution is **enabled** for this workspace
   (off by default for a fresh chat; on via the `.slask/command.enabled` file or
   `SLASK_COMMAND_ENABLED=true`), or via a configured MCP command tool when one
   is present. When the built-in `run_shell` tool is available, it is an
   alternative: it runs the same checks in a disposable Docker sandbox with the
   launch directory mounted at `/workspace` (Docker must be running). Show the relevant output, then **end your final answer with
   exactly one line** — `Verification: passed` only if the check you ran
   *after your last edit* exited 0; `Verification: failed` with the key
   diagnostic lines + exit code, then fix and re-run in this same turn;
   `Verification: not run` when no check ran after your last edit (command
   execution off, or you ran out of tool budget).
   The client then appends an authoritative second line —
   `Verification (client): <state>` — to every coding turn. It is computed from
   the *actual* `run_command` / sandbox `run_shell` results and the order of your
   edits vs checks, so **treat the footer as the source of truth** and never
   claim `passed` when the client footer says `failed` or `not run`. If you could
   not run *any* check (command execution off **and** no sandbox / Docker), **never
   claim the check passed** (only bundled-skill `run_skill_script` is then
   available); say "Verification: *not run* (no check tool could run in this
   workspace); run the canonical check to confirm." "Done" is honest only after a
   real check exits 0.
6. **Commit — only when the user asks, only what you changed.** Before
   committing, review the working tree with the read-only `git_status` and
   `git_diff` tools (REPL: `/status` / `/diff`) so the user sees exactly what
   will go in. Commit only when the user's current turn explicitly asks for it
   (e.g. "commit the changes") — the `git_commit` tool refuses otherwise. When it
   runs it stages **only the files this session changed** (pre-existing dirty /
   untracked work is left alone), takes your commit message, and appends the
   attribution footer if you omit it. Message format from the `example` skill
   (`invoke_skill` name `example`): imperative subject under 50 chars, `<area>:`
   scope, one logical change per commit. Never push, reset, force-push, or
   rewrite history — the client's git tools have none of those; say so if asked.

## Repo-specific

Load `references/commands.md` (name `code`, file `references/commands.md`) for
the real build/typecheck/test commands and the house conventions for this codebase.
