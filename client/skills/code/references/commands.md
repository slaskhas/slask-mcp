# Commands and conventions

Run these from the project root (the directory you were launched from) via
the `run_shell` tool, which executes them in the Docker sandbox with the
project mounted at `/workspace`. The same relative paths work inside the
container. Docker must be installed and running; if it is not, report the
checks as unrun rather than claiming success.

## Checks

- **Typecheck** (fast, no emit): `npm run typecheck`
- **Build**: `npm run build` (writes `dist/`; everything ships as compiled
  ESM — run from `dist`, not `src`)
- **Canonical check**: `npm run build && npm test`. `npm test` now runs the full
  offline suite (same set as `npm run test:all`); tests live in `src/test` but
  are *run* from `dist/test/*.js`, so a build is required first. A bare `npm test`
  on a stale build tests the wrong code.
- **Area tests**: `npm run test:skills`, `test:ralph`, `test:command`,
  `test:verify`, …; **full suite**:
  `npm run test:all` (identical to `npm test`).
- **Live agent-loop smoke test**: `npm run test:agent` — needs a running MCP
  server at `MCP_URL` (default `http://127.0.0.1:9000/mcp`); not part of the
  offline suite.
- After a change, run typecheck plus the tests that cover the touched area, then
  build to confirm nothing is left behind.

## Conventions

- **Runtime / style**: Node ≥ 20, ESM, strict TypeScript. Source lives in
  `src/`; tests are `src/test/*-stub-test.ts`, executed as `dist/test/*.js`.
- **Built-in tool house pattern** (for the client itself): a tool object in its
  `*Tools()` function + one name to its `*_TOOL_NAMES` array + a *one-line*
  entry in the matching system prompt block. Never re-explain the tool's
  parameters or usage in a system prompt block — those live in the tool schema
  and are sent with every request. A block is only a name list, global rules,
  and guidance absent from every schema.
- **Tests are stub-based**: `*-stub-test.ts` tests set up a throwaway temp
  directory with synthetic fixtures (synthetic skills, a stubbed agent), not
  the real repo state, so they must stay fast and dependency-free.
- **Verification footer (client, not the model)**: after every coding turn the
  client appends `Verification (client): <state>` (`passed`/`failed`/`not run`),
  computed from the *actual* `run_command` / `run_shell` exit codes plus the
  order of edits vs checks (`src/verify.ts`: `computeVerificationState` /
  `isCodingTurn`). A check
  only counts if it ran *after* the last `write_file`/`edit_file`. The model's
  own `Verification: …` line is just a claim; this footer is the fact the user
  and the tests trust — never treat the model's claim as authoritative.
