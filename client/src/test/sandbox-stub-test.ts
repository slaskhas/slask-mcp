// sandbox-stub-test.ts — standalone tests for the Docker sandbox tool.
//
// No Docker daemon is needed: the `runDocker` seam in callSandboxTool captures
// the generated `docker run` argv and returns a fake result. Tests cover the
// isolation flags, cwd mapping, argument validation, output formatting, tool
// shape, and the UI role gating.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CallToolResult } from "../types.js";
import {
  buildDockerArgs,
  callSandboxTool,
  containerWorkdir,
  parseCommand,
  parseTimeout,
  runInSandbox,
  SANDBOX_TOOL_NAMES,
  sandboxConfigFromEnv,
  sandboxSystemBlock,
  sandboxTool,
  type SandboxRunResult,
} from "../sandbox.js";
import { restrictToolsForRole, roleMayCall } from "../ralph.js";

const textOf = (r: CallToolResult): string => {
  const first = r.content[0];
  assert(first.type === "text", JSON.stringify(first));
  return first.text;
};

const thrown = async (f: () => unknown): Promise<string> => {
  let message = "";
  try {
    await f();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message !== "", "expected a throw but got none");
  return message;
};

const base = join(tmpdir(), `slask-sandbox-stub-${Date.now()}`);

// ---- 1. command / timeout / cwd validation ---------------------------------
{
  assert.equal(parseCommand("  npm test  "), "npm test");
  assert.match(await thrown(() => parseCommand("   ")), /must not be empty/);
  assert.match(await thrown(() => parseCommand("x".repeat(32_001))), /too long/);

  assert.equal(parseTimeout(undefined, 1000), 1000);
  assert.equal(parseTimeout(2500, 1000), 2500);
  assert.equal(parseTimeout(999_999, 1000), 600_000);
  assert.match(await thrown(() => parseTimeout(0, 1000)), /positive integer/);
  assert.match(await thrown(() => parseTimeout("soon", 1000)), /positive integer/);

  assert.equal(containerWorkdir(base, ""), "/workspace");
  assert.equal(containerWorkdir(base, "."), "/workspace");
  assert.equal(containerWorkdir(base, "sub/dir"), "/workspace/sub/dir");
  assert.match(await thrown(() => containerWorkdir(base, "../x")), /escapes/);
  assert.match(
    await thrown(() => containerWorkdir(base, "/tmp")),
    /relative to the launch directory/,
  );
  console.log("PASS test1 — command, timeout, and cwd validation");
}

// ---- 2. env config: defaults, overrides, bounds -----------------------------
{
  const def = sandboxConfigFromEnv({});
  assert.equal(def.image, "slask-sandbox:latest");
  assert.equal(def.network, "none");
  assert.equal(def.memory, "1g");
  assert.equal(def.cpus, "2");
  assert.equal(def.pidsLimit, 256);
  assert.equal(def.timeoutMs, 120_000);

  const custom = sandboxConfigFromEnv({
    SLASK_SANDBOX_IMAGE: "python:3.12-slim",
    SLASK_SANDBOX_NETWORK: "bridge",
    SLASK_SANDBOX_MEMORY: "2g",
    SLASK_SANDBOX_CPUS: "4",
    SLASK_SANDBOX_PIDS: "99999",
    SLASK_SANDBOX_TIMEOUT_MS: "99999999",
  });
  assert.equal(custom.image, "python:3.12-slim");
  assert.equal(custom.network, "bridge");
  assert.equal(custom.memory, "2g");
  assert.equal(custom.cpus, "4");
  assert.equal(custom.pidsLimit, 4096);
  assert.equal(custom.timeoutMs, 600_000);
  console.log("PASS test2 — env config defaults, overrides, clamps");
}

// ---- 3. docker argv: isolation flags, mount, workdir, user ------------------
{
  const args = buildDockerArgs({
    baseDir: "/host/project",
    command: "npm run build && npm test",
    cwd: "sub",
    config: sandboxConfigFromEnv({}),
    containerName: "slask-test",
    uid: 501,
    gid: 20,
  });
  assert.equal(args[0], "run");
  assert(args.includes("--rm"), "must remove the container");
  assert(args.includes("--read-only"), "root filesystem must be read-only");
  assert.deepEqual(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2), [
    "--network",
    "none",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2), [
    "--cap-drop",
    "ALL",
  ]);
  assert(args.includes("no-new-privileges"), "must set no-new-privileges");
  assert.deepEqual(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2), [
    "--user",
    "501:20",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--workdir"), args.indexOf("--workdir") + 2), [
    "--workdir",
    "/workspace/sub",
  ]);
  assert(args.includes("type=bind,src=/host/project,dst=/workspace"), "workspace mount");
  assert(!args.some((a) => a.includes("/var/run/docker.sock")), "never mount the Docker socket");
  assert(!args.includes("--privileged"), "never privileged");
  assert(!args.some((a) => a.startsWith("type=bind") && a.includes("dst=/workspace/")), "only the workspace mount");
  assert.deepEqual(args.slice(-3), ["/bin/sh", "-c", "npm run build && npm test"]);
  console.log("PASS test3 — docker argv has the isolation flags and workspace mount");
}

// ---- 4. runInSandbox uses the seam, resolves base, clamps timeout -----------
{
  let captured: string[] = [];
  let seenTimeout = 0;
  const result = await runInSandbox(
    base,
    { command: "echo hi", cwd: ".", timeoutMs: 5000 },
    {
      env: { SLASK_SANDBOX_TIMEOUT_MS: "9000" },
      runDocker: async (args, timeoutMs) => {
        captured = args;
        seenTimeout = timeoutMs;
        return { exitCode: 0, stdout: "hi\n", stderr: "", timedOut: false };
      },
    },
  );
  assert.equal(result.stdout, "hi\n");
  assert.equal(seenTimeout, 5000);
  assert(captured.includes("type=bind,src=" + base + ",dst=/workspace"), captured.join(" "));
  assert.deepEqual(captured.slice(-3), ["/bin/sh", "-c", "echo hi"]);

  let defaultTimeout = 0;
  await runInSandbox(base, { command: "true" }, {
    env: { SLASK_SANDBOX_TIMEOUT_MS: "9000" },
    runDocker: async (_args, timeoutMs) => {
      defaultTimeout = timeoutMs;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });
  assert.equal(defaultTimeout, 9000);
  console.log("PASS test4 — runInSandbox seam, mount, and timeout propagation");
}

// ---- 5. tool shape + system block ------------------------------------------
{
  assert.deepEqual(SANDBOX_TOOL_NAMES, ["run_shell"]);
  const t = sandboxTool();
  assert.equal(t.type, "function");
  assert.equal(t.function.name, "run_shell");
  assert(t.function.description!.includes("Docker"));
  assert.deepEqual(t.function.parameters.required, ["command"]);
  const props = (t.function.parameters as any).properties;
  assert.equal(props.command.type, "string");
  assert.equal(props.cwd.type, "string");
  assert.equal(props.timeout_ms.type, "integer");
  assert(sandboxSystemBlock().includes("run_shell"));
  assert(sandboxSystemBlock().includes("no network"));
  console.log("PASS test5 — sandbox tool shape and system block");
}

// ---- 6. callSandboxTool formatting + errors --------------------------------
{
  const ok = await callSandboxTool(base, "run_shell", { command: "echo hi" }, {
    runDocker: async () => ({ exitCode: 0, stdout: "hi\n", stderr: "", timedOut: false }),
  });
  assert.equal(ok.isError, false);
  assert.match(textOf(ok), /exit code: 0/);
  assert.match(textOf(ok), /--- stdout ---\nhi/);

  const failed = await callSandboxTool(base, "run_shell", { command: "false" }, {
    runDocker: async () => ({ exitCode: 2, stdout: "", stderr: "boom\n", timedOut: false }),
  });
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /exit code: 2/);
  assert.match(textOf(failed), /--- stderr ---\nboom/);

  const timedOut = await callSandboxTool(base, "run_shell", { command: "sleep 99" }, {
    runDocker: async () => ({ exitCode: 124, stdout: "", stderr: "", timedOut: true }),
  });
  assert.equal(timedOut.isError, true);
  assert.match(textOf(timedOut), /timed out/);

  assert.match(
    await thrown(() => callSandboxTool(base, "no_such_tool", {})),
    /unknown sandbox tool/,
  );
  console.log("PASS test6 — result formatting and error flags");
}

// ---- 7. role gating: chat + worker may use it; restricted roles may not -----
{
  const names = [sandboxTool()];
  const env = { ...process.env };
  try {
    delete process.env.SLASK_RALPH_DIR;
    delete process.env.SLASK_RALPH_ROLE;
    assert.equal(roleMayCall("run_shell"), true);
    assert(restrictToolsForRole(names).some((t) => t.function.name === "run_shell"));

    process.env.SLASK_RALPH_DIR = "/tmp/run";
    process.env.SLASK_RALPH_ROLE = "worker";
    assert.equal(roleMayCall("run_shell"), true, "worker has a host shell");
    assert(restrictToolsForRole(names).some((t) => t.function.name === "run_shell"));

    process.env.SLASK_RALPH_ROLE = "checker";
    assert.equal(roleMayCall("run_shell"), false, "checker stays read-only");
    assert(!restrictToolsForRole(names).some((t) => t.function.name === "run_shell"));

    process.env.SLASK_RALPH_ROLE = "splitter";
    assert.equal(roleMayCall("run_shell"), false);
    assert(!restrictToolsForRole(names).some((t) => t.function.name === "run_shell"));
  } finally {
    process.env = env;
  }
  console.log("PASS test7 — run_shell allowed for chat + worker, filtered for checker/splitter");
}

// ---- 8. mount failure gets an actionable hint -------------------------------
{
  const r = await callSandboxTool(base, "run_shell", { command: "true" }, {
    runDocker: async () => ({
      exitCode: 125,
      stdout: "",
      stderr: 'invalid mount config for type "bind": bind source path does not exist: /private/tmp/x',
      timedOut: false,
    }),
  });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /bind source path does not exist/);
  assert.match(textOf(r), /hint: Docker could not mount/);

  const other = await callSandboxTool(base, "run_shell", { command: "true" }, {
    runDocker: async () => ({ exitCode: 125, stdout: "", stderr: "something else", timedOut: false }),
  });
  assert(!textOf(other).includes("hint:"), "unrelated 125 errors get no hint");
  console.log("PASS test8 — mount failure hint");
}

// ---- 9. missing default image gets a build hint -----------------------------
{
  const missing = async (env: NodeJS.ProcessEnv) =>
    textOf(
      await callSandboxTool(base, "run_shell", { command: "true" }, {
        env,
        runDocker: async () => ({
          exitCode: 125,
          stdout: "",
          stderr: "Unable to find image 'slask-sandbox:latest' locally\npull access denied",
          timedOut: false,
        }),
      }),
    );
  assert.match(await missing({}), /npm run sandbox:build/);
  assert(!(await missing({ SLASK_SANDBOX_IMAGE: "custom:1" })).includes("sandbox:build"));
  console.log("PASS test9 — missing default image hint");
}

console.log("\nALL SANDBOX STUB TESTS PASSED");
process.exit(0);
