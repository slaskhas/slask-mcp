// verify-stub-test.ts — the edit → verify → repair loop, driven end-to-end
// through `runTurn` with a scripted fake model + *real* command execution
// (`node -e "process.exit(n)"`) + the *real* file tools, in a fresh tmpdir.
//
// This is the stub-model scenario the plan asks for: edit two files, fail a
// check, repair, re-run, and report success only after a zero exit. The
// client's authoritative footer (`Verification (client): …`) is computed from
// the actual `run_command` / sandbox `run_shell` results and the *order* of
// edits vs checks, so it cannot be gamed by a model's self-report.
//
// Covers:
//   * full cycle — two file edits → failing check → repair → passing re-run
//     -> footer `passed`; the model is told the exact repo checks in the
//     system prompt; on-disk files reflect the repair.
//   * `not run` — a check that ran *before* the final edit does not count.
//   * `not run` — command execution OFF (no check ever ran after edits).
//   * `failed` — the last check exited non-zero.
//   * dishonest model — model claims `passed` while the real check exited 2;
//     the client footer correctly says `failed`.
//   * pure functions — `checkCommands` discovery, `verificationSystemBlock`
//     content, `checkExitCode`, `computeVerificationState`,
//     `parseVerificationState`.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Spinner, runTurn, type ChatState } from "../ui.js";
import { mcpToolsToOpenai } from "../agent.js";
import { openAiTools } from "../servers.js";
import type {
  CallToolResult,
  Client,
  ConversationMessage,
  Registry,
  Tool,
} from "../types.js";
import {
  checkCommands,
  checkExitCode,
  computeVerificationState,
  isCodingTurn,
  parseVerificationState,
  verificationSystemBlock,
  type VerifyEvent,
  type VerificationState,
} from "../verify.js";

// Deterministic, in-process "check" commands. `node` is on the default
// allow-list; `node -e` exits with the code we ask for, so the real runner
// returns a controllable `exit <code>`.
const CMD_PASS = `node -e "process.exit(0)"`;
const CMD_FAIL = `node -e "process.stderr.write('TypeError: bad'); process.exit(2)"`;

// ---------------------------------------------------------------------------
// scripted fake OpenAI (same shape as ui-stub-test.ts)
// ---------------------------------------------------------------------------
function makeFakeModel(
  script: (n: number, req: any) => any,
): { fake: unknown; requests: any[] } {
  let n = 0;
  const requests: any[] = [];
  const fake = {
    chat: {
      completions: {
        async create(req: any) {
          n++;
          requests.push(req);
          const expected = script(n, req);
          assert(expected !== undefined, `no scripted response for round ${n}`);
          return expected;
        },
      },
    },
  };
  return { fake, requests };
}
const choice = (
  message: { content?: string; tool_calls?: any[] },
  finishReason: string,
) => ({
  choices: [{ message: { role: "assistant", ...message }, finish_reason: finishReason }],
});
const toolCall = (id: string, name: string, args: string) => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

// ---------------------------------------------------------------------------
// hand-faked Registry (no real connection) — copied from ui-stub-test.ts
// ---------------------------------------------------------------------------
function mkTool(name: string): Tool {
  return {
    name,
    title: name,
    description: `dummy ${name}`,
    inputSchema: { type: "object" },
  } as Tool;
}
function makeClient(viewLabel: string): {
  calls: { name: string; args: Record<string, unknown> }[];
  client: Client;
} {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const client: Client = {
    callTool: async (req: { name?: string; arguments?: Record<string, unknown> }) => {
      calls.push({ name: req.name ?? "?", args: req.arguments ?? {} });
      return {
        isError: false,
        content: [{ type: "text", text: `${viewLabel}:${req.name ?? "?"}` }],
      } as CallToolResult;
    },
    close: async () => {},
  } as unknown as Client;
  return { calls, client };
}
function makeRegistry(
  tools: Tool[],
  serverName: string = "fake",
): { registry: Registry; calls: { name: string; args: Record<string, unknown> }[] } {
  const { calls, client } = makeClient(serverName);
  const view: any = {
    name: serverName,
    kind: "http",
    client,
    address: "http://127.0.0.1:9000/mcp",
    tools,
    keyedTools: tools.map((t) => ({ key: t.name, tool: t })),
  };
  const byKey = new Map<string, { view: any; tool: Tool }>();
  for (const { key, tool } of view.keyedTools) byKey.set(key, { view, tool });
  return {
    registry: { views: [view], warnings: [], keyedViews: [view], byKey } as Registry,
    calls,
  };
}

// Build a ChatState directly (bypassing buildChatState / skill discovery).
function makeState(tools: Tool[], registry: Registry, openai: unknown): ChatState {
  return {
    openai: openai as unknown as ChatState["openai"],
    openaiTools: mcpToolsToOpenai(openAiTools(registry)),
    skills: [],
    registry,
    model: "test-model",
    base: null,
    baseDir: workDir,
  };
}

// ---------------------------------------------------------------------------
// stdout capture
// ---------------------------------------------------------------------------
function captureStdout(): { text: () => string; stop: () => void } {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    chunks.push(chunk.toString());
    return origWrite(chunk, ...rest);
  };
  return { text: () => chunks.join(""), stop: () => { (process.stdout as any).write = origWrite; } };
}

// Wrap a test body in the `SLASK_COMMAND_ENABLED` env state it needs and restore
// whatever was there. `true` = command execution ON, `undefined` = OFF (and no
// `.slask/command.enabled` file exists in workDir).
function withEnv<T>(
  env: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: [string, string | undefined][] = [];
  for (const [key, value] of Object.entries(env)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, original] of saved) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });
}

// ---------------------------------------------------------------------------
// Fresh empty workdir, plus a package.json so this repo's checks are discoverable.
// ---------------------------------------------------------------------------
const originalCwd = process.cwd();
const workDir = join(
  tmpdir(),
  `slask-verify-stub-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
await mkdir(workDir, { recursive: true });
// This repo's real checks, as the model will see them via `checkCommands`.
await writeFile(
  join(workDir, "package.json"),
  JSON.stringify(
    {
      name: "verify-stub-project",
      version: "1.0.0",
      scripts: {
        typecheck: "tsc --noEmit",
        build: "tsc",
        test: "node --test",
        lint: "eslint .",
      },
    },
    null,
    2,
  ),
);
process.chdir(workDir);
// Keep the real ~/.agents/skills out of discovery (harmless: runTurn skips it,
// but keep parity with the other stub tests).
process.env.SLASK_USER_SKILLS_DIR = "";

// Helper that drives a full turn and returns the pieces we usually assert on.
async function driveTurn(
  script: (n: number, req: any) => any,
): Promise<{
  answer: string | null;
  requests: any[];
  history: ConversationMessage[];
  stdout: string;
  calls: { name: string; args: Record<string, unknown> }[];
}> {
  const { fake, requests } = makeFakeModel(script);
  const { registry, calls } = makeRegistry([mkTool("echo")]);
  const state = makeState([mkTool("echo")], registry, fake);
  state.maxToolIterations = 12;
  const history: ConversationMessage[] = [];
  const out = captureStdout();
  const answer = await runTurn(state, "work", history, new Spinner(), {
    answerOnly: false,
  });
  out.stop();
  return { answer, requests, history, stdout: out.text(), calls };
}

try {
  // ---- Test 1: full cycle — two edits, failing check, repair, re-run ----
  {
    const { answer, requests, stdout, calls } = await withEnv(
      { SLASK_COMMAND_ENABLED: "true" },
      async () => {
        const { answer, requests, stdout, calls } = await driveTurn((n) => {
          if (n === 1)
            return choice(
              {
                tool_calls: [
                  toolCall(
                    "w1",
                    "write_file",
                    JSON.stringify({
                      path: "a.js",
                      content: "const count = 1; // buggy",
                    }),
                  ),
                ],
              },
              "tool_calls",
            );
          if (n === 2)
            return choice(
              {
                tool_calls: [
                  toolCall(
                    "w2",
                    "write_file",
                    JSON.stringify({
                      path: "b.js",
                      content: "const helper = 2;",
                    }),
                  ),
                ],
              },
              "tool_calls",
            );
          if (n === 3)
            return choice(
              { tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CMD_FAIL }))], },
              "tool_calls",
            );
          if (n === 4)
            return choice(
              {
                tool_calls: [
                  toolCall(
                    "e1",
                    "edit_file",
                    JSON.stringify({
                      path: "a.js",
                      search: "const count = 1; // buggy",
                      replace: "const count = 2; // fixed",
                    }),
                  ),
                ],
              },
              "tool_calls",
            );
          if (n === 5)
            return choice(
              {
                tool_calls: [
                  toolCall("c2", "run_command", JSON.stringify({ command: CMD_PASS })),
                ],
              },
              "tool_calls",
            );
          if (n === 6)
            return choice(
              {
                content:
                  "Wrote a.js and b.js, the first check failed, I repaired a.js and " +
                  "re-ran it — it now exits 0.\nVerification: passed",
              },
              "stop",
            );
          throw new Error(`unexpected round ${n}`);
        });
        return { answer, requests, stdout, calls };
      },
    );

    assert(answer !== null, `full cycle answer: ${JSON.stringify(answer)}`);
    // Client footer is `passed` (the exit-0 re-run ran after the last edit).
    assert(answer.includes("Verification (client): passed"), `footer: ${JSON.stringify(answer)}`);
    // The repair landed on disk (both files present, a.js fixed).
    assert(
      (await readFile(join(workDir, "a.js"), "utf8")) === "const count = 2; // fixed",
      `a.js on disk: ${JSON.stringify(await readFile(join(workDir, "a.js"), "utf8"))}`,
    );
    assert(
      (await readFile(join(workDir, "b.js"), "utf8")) === "const helper = 2;",
      `b.js on disk: ${JSON.stringify(await readFile(join(workDir, "b.js"), "utf8"))}`,
    );
    // Both the failure and the pass are visible in the trace, in order.
    assert(stdout.includes("exit 2"), "failure not in stdout: " + JSON.stringify(stdout.slice(-500)));
    assert(stdout.includes("exit 0"), "pass not in stdout: " + JSON.stringify(stdout.slice(-500)));
    assert(
      stdout.indexOf("exit 2") < stdout.indexOf("exit 0"),
      "failure must precede the pass",
    );
    // The model was told the *exact* repo checks in the system prompt.
    const system = requests[0]?.messages?.find((m: any) => m.role === "system");
    assert(system?.content?.includes("npm run typecheck"), `system lacks typecheck: ${JSON.stringify(system?.content?.slice(0, 400))}`);
    assert(system?.content?.includes("npm run build && npm run test"), `system lacks canonical`);
    assert(system?.content?.includes("Verification (mandatory after any code change)"), `system lacks verification block`);
    assert(system?.content?.includes("run the relevant check"), `system lacks the run-the-check instruction`);
    // The MCP echo tool must not have been touched (local routing).
    assert(calls.length === 0, `MCP calls expected 0, got ${calls.length}`);
    console.log("PASS verify1 — full cycle: two edits -> fail -> repair -> re-run -> footer `passed`");
  }

  // ---- Test 2: a check that runs BEFORE the last edit does not count ----
  //     (ordering: `lastCheckIdx > lastMutationIdx`)
  {
    const { answer } = await withEnv(
      { SLASK_COMMAND_ENABLED: "true" },
      async () => {
        const { answer } = await driveTurn((n) => {
          if (n === 1)
            return choice(
              { tool_calls: [toolCall("w1", "write_file", JSON.stringify({ path: "c.js", content: "1; // v1" }))], },
              "tool_calls",
            );
          if (n === 2)
            return choice(
              { tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CMD_PASS }))], },
              "tool_calls",
            );
          if (n === 3)
            return choice(
              { tool_calls: [toolCall("w2", "write_file", JSON.stringify({ path: "c.js", content: "2; // v2 after the check" }))], },
              "tool_calls",
            );
          if (n === 4)
            return choice(
              {
                content:
                  "The check passed, but I made one more change after it and did not re-run.\nVerification: not run",
              },
              "stop",
            );
          throw new Error(`unexpected round ${n}`);
        });
        return { answer };
      },
    );
    assert(answer !== null, `ordering answer: ${JSON.stringify(answer)}`);
    assert(
      answer.includes("Verification (client): not run"),
      `a post-check edit must yield 'not run', got: ${JSON.stringify(answer)}`,
    );
    console.log("PASS verify2 — check before the final edit -> footer `not run` (ordering)");
  }

  // ---- Test 3: command execution OFF — edits only, no check ever ran ----
  {
    const { answer, calls } = await withEnv(
      { SLASK_COMMAND_ENABLED: undefined },
      async () => {
        const { answer, calls } = await driveTurn((n) => {
          if (n === 1)
            return choice(
              { tool_calls: [toolCall("w1", "write_file", JSON.stringify({ path: "d.js", content: "const d = 3;" }))], },
              "tool_calls",
            );
          if (n === 2)
            return choice(
              { tool_calls: [toolCall("w2", "write_file", JSON.stringify({ path: "e.js", content: "const e = 4;" }))], },
              "tool_calls",
            );
          if (n === 3)
            return choice(
              {
                content:
                  "Wrote d.js and e.js. Command execution is OFF in this workspace, " +
                  "so no check could run.\nVerification: not run",
              },
              "stop",
            );
          throw new Error(`unexpected round ${n}`);
        });
        return { answer, calls };
      },
    );
    assert(answer !== null, `off-mode answer: ${JSON.stringify(answer)}`);
    assert(
      answer.includes("Verification (client): not run"),
      `no check ran after edits -> 'not run', got: ${JSON.stringify(answer)}`,
    );
    console.log("PASS verify3 — command execution OFF, edits only -> footer `not run`");
  }

  // ---- Test 4: the last check genuinely failed ----
  {
    const { answer, calls } = await withEnv(
      { SLASK_COMMAND_ENABLED: "true" },
      async () => {
        const { answer, calls } = await driveTurn((n) => {
          if (n === 1)
            return choice(
              { tool_calls: [toolCall("w1", "write_file", JSON.stringify({ path: "f.js", content: "const f = 5; // broken" }))], },
              "tool_calls",
            );
          if (n === 2)
            return choice(
              { tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CMD_FAIL }))], },
              "tool_calls",
            );
          if (n === 3)
            return choice(
              {
                content:
                  "Ran the check and it still fails (exit 2: `TypeError: bad`); " +
                  "leaving it here rather than claiming success.\nVerification: failed",
              },
              "stop",
            );
          throw new Error(`unexpected round ${n}`);
        });
        return { answer, calls };
      },
    );
    assert(answer !== null, `failed answer: ${JSON.stringify(answer)}`);
    assert(
      answer.includes("Verification (client): failed"),
      `a failing last check must yield 'failed', got: ${JSON.stringify(answer)}`,
    );
    assert(
      answer.includes("TypeError: bad"),
      "the bounded failure diagnostic should be echoed",
    );
    assert(calls.length === 0, `MCP calls expected 0, got ${calls.length}`);
    console.log("PASS verify4 — last check exited 2 -> footer `failed` + diagnostic echoed");
  }

  // ---- Test 5: dishonest model — claims `passed` but the real check failed ----
  //     The model's `Verification: passed` claim is parsed, but the authoritative
  //     client footer says `failed`. This is the trustworthiness guarantee.
  {
    const { answer, calls } = await withEnv(
      { SLASK_COMMAND_ENABLED: "true" },
      async () => {
        const { answer, calls } = await driveTurn((n) => {
          if (n === 1)
            return choice(
              { tool_calls: [toolCall("w1", "write_file", JSON.stringify({ path: "g.js", content: "const g = 6; // still broken" }))], },
              "tool_calls",
            );
          if (n === 2)
            return choice(
              { tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CMD_FAIL }))], },
              "tool_calls",
            );
          if (n === 3)
            return choice(
              {
                content:
                  "All good — it works, ship it.\nVerification: passed",
              },
              "stop",
            );
          throw new Error(`unexpected round ${n}`);
        });
        return { answer, calls };
      },
    );
    assert(answer !== null, `dishonest answer: ${JSON.stringify(answer)}`);
    // The model's own claim IS `passed`…
    assert(parseVerificationState(answer) === "passed", `model claim: ${parseVerificationState(answer)}`);
    // …but the client footer reports the *fact*: the check exited non-zero.
    assert(
      answer.includes("Verification (client): failed"),
      `client footer must override a false claim; got: ${JSON.stringify(answer)}`,
    );
    assert(
      !answer.includes("Verification (client): passed"),
      "client must never stamp `passed` on a failing check",
    );
    assert(calls.length === 0, `MCP calls expected 0, got ${calls.length}`);
    console.log("PASS verify5 — dishonest `passed` claim is contradicted by client `failed` footer");
  }

  // ---- Test 6: pure-function checks (discovery + state logic) --------------
  {
    // 6a. checkCommands discovers scripts from package.json.
    const discovered = await checkCommands(workDir);
    assert(discovered.fromPackageJson === true, `expected fromPackageJson: ${JSON.stringify(discovered)}`);
    assert(discovered.typecheck === "npm run typecheck", `typecheck: ${JSON.stringify(discovered.typecheck)}`);
    assert(discovered.build === "npm run build", `build: ${JSON.stringify(discovered.build)}`);
    assert(discovered.test === "npm run test", `test: ${JSON.stringify(discovered.test)}`);
    assert(discovered.lint === "npm run lint", `lint: ${JSON.stringify(discovered.lint)}`);
    assert(discovered.canonical === "npm run build && npm run test", `canonical: ${JSON.stringify(discovered.canonical)}`);

    // No package.json in a bare dir -> nothing discoverable.
    const bare = join(workDir, "bare");
    await mkdir(bare, { recursive: true });
    const none = await checkCommands(bare);
    assert(none.fromPackageJson === false, `bare fromPackageJson: ${JSON.stringify(none)}`);
    assert(none.canonical === undefined, `bare canonical undefined`);
    assert(none.typecheck === undefined, `bare typecheck undefined`);

    // 6b. verificationSystemBlock names the exact commands when discoverable.
    const block = verificationSystemBlock(discovered);
    assert(block.includes("Verification (mandatory after any code change)"), `block heading`);
    assert(block.includes("npm run build && npm run test"), `block canonical`);
    assert(block.includes("Verification: passed"), `block contract`);
    const noPkgBlock = verificationSystemBlock({ fromPackageJson: false, canonical: undefined, typecheck: undefined, build: undefined, test: undefined, lint: undefined });
    assert(noPkgBlock.includes("No `package.json` scripts were found"), `no-pkg fallback`);

    // 6c. checkExitCode — both the direct `run_command` format (`exit N`) and the
    // sandbox `run_shell` format (`exit code: N`), anchored at the start so
    // trailing diagnostics can't fake an exit code.
    assert(checkExitCode("exit 0") === 0, "run_command exit 0");
    assert(checkExitCode("exit 2\nTypeError: bad\n") === 2, "run_command exit 2");
    assert(checkExitCode("exit -1") === -1, "run_command negative");
    assert(checkExitCode("exit code: 0\n--- stdout ---\nok\n") === 0, "run_shell exit 0");
    assert(checkExitCode("exit code: 2\n--- stderr ---\nTypeError: bad\n") === 2, "run_shell exit 2");
    assert(checkExitCode("exit code: 124 (timed out)") === 124, "run_shell timed out");
    assert(checkExitCode("exit code: 127\n--- stderr ---\ncould not start docker") === 127, "run_shell docker-down");
    assert(checkExitCode("exit 0\nbody mentions exit 1") === 0, "anchored: first line wins");
    assert(checkExitCode("exit code: 0\n--- stdout ---\nexit 1") === 0, "run_shell: first line wins");
    assert(checkExitCode("timed out after 30s\nbody\n") === null, "run_command timed out");
    assert(checkExitCode("--- stdout ---\nexit 0") === null, "exit must be first");
    assert(checkExitCode("ok, then exit 0\nexit 2") === null, "run_command: exit must be first");
    assert(checkExitCode("ok, then exit code: 0\nexit code: 2") === null, "run_shell: exit code must be first");
    assert(checkExitCode("") === null, "empty");
    assert(checkExitCode("not a result") === null, "no match");

    // 6d. computeVerificationState (ordering + exit codes).
    const ev = (name: string, resultText: string): VerifyEvent => ({ name, resultText });
    const assertState = (events: VerifyEvent[], expected: VerificationState, label: string) => {
      const got = computeVerificationState(events);
      assert(got === expected, `${label}: got ${got}, expected ${expected}`);
    };
    // No events at all.
    assertState([], "not run", "empty");
    // No edits, check passed.
    assertState([ev("run_command", "exit 0")], "passed", "no edits, pass");
    // Edits then a pass.
    assertState([ev("write_file", "ok"), ev("run_command", "exit 0")], "passed", "edit then pass");
    // Edits then a failure.
    assertState([ev("write_file", "ok"), ev("run_command", "exit 2\nx")], "failed", "edit then fail");
    // Pass then a later edit -> not run (check no longer final).
    assertState([ev("write_file", "ok"), ev("run_command", "exit 0"), ev("edit_file", "ok")], "not run", "pass then edit");
    // Two checks, no edits: last one wins (fail).
    assertState([ev("run_command", "exit 0"), ev("run_command", "exit 2")], "failed", "two checks fail last");
    // A check with no exit code (timed out) does not count, even after edits.
    assertState([ev("write_file", "ok"), ev("run_command", "timed out after 30s\n")], "not run", "timed-out check");
    // A final pass after an intermediate fail + repair edit.
    assertState(
      [
        ev("write_file", "ok"),
        ev("run_command", "exit 2\nbad"),
        ev("edit_file", "ok"),
        ev("run_command", "exit 0"),
      ],
      "passed",
      "fail -> repair -> pass",
    );
    // `run_shell` (sandbox) is a first-class check: same state logic and the
    // same ordering rule as `run_command`, but its exit code is `exit code: N`.
    assertState([ev("run_shell", "exit code: 0\n--- stdout ---\nok\n")], "passed", "run_shell, no edits, pass");
    assertState([ev("run_shell", "exit code: 2\n--- stderr ---\nTypeError: bad\n")], "failed", "run_shell, no edits, fail");
    assertState([ev("write_file", "ok"), ev("run_shell", "exit code: 0")], "passed", "edit then run_shell pass");
    assertState([ev("write_file", "ok"), ev("run_shell", "exit code: 2")], "failed", "edit then run_shell fail");
    assertState([ev("write_file", "ok"), ev("run_shell", "exit code: 0"), ev("edit_file", "ok")], "not run", "run_shell pass then a later edit");
    assertState([ev("run_shell", "could not start docker — is Docker installed?")], "not run", "run_shell with no parseable exit code counts as no check");

    assert(isCodingTurn([ev("write_file", "ok")]), "mutation is a coding turn");
    assert(isCodingTurn([ev("run_command", "exit 0")]), "run_command is a coding turn");
    assert(isCodingTurn([ev("run_shell", "exit code: 0")]), "run_shell is a coding turn");
    assert(!isCodingTurn([ev("read_file", "x")]), "read is not coding-relevant");
    assert(!isCodingTurn([ev("run_command", "timed out after 30s")]), "run_command timed-out is not a coding turn");

    // 6e. parseVerificationState (model claim, not the client footer).
    assert(parseVerificationState("x\nVerification: passed") === "passed", "claim passed");
    assert(parseVerificationState("x\nVerification: failed\nVerification: not run") === "not run", "last claim");
    assert(parseVerificationState("x\nVerification (client): passed") === null, "client footer not matched");
    assert(parseVerificationState("x\nVerification: maybe") === null, "unrecognized value ignored");
    assert(parseVerificationState("") === null, "empty");
    assert(parseVerificationState("Verification: not run\nVerification: passed") === "passed", "later claim wins");

    console.log("PASS verify6 — discovery, system block, exit-code parsing, state ordering, claim parsing");
  }

  console.log("\nALL VERIFY STUB TESTS PASSED");
} finally {
  process.chdir(originalCwd);
  await rm(workDir, { recursive: true, force: true });
}
process.exit(0);