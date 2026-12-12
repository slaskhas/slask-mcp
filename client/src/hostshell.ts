// hostshell.ts — `run_shell` with the sandbox OFF: commands run on the host.
//
// Sandbox off is opt-in per session (`/sandbox off [dir...]`). Each command:
//   - runs with `/bin/sh -c` on the host, in a designated folder only (the cwd
//     must resolve inside one of them), and
//   - waits for the user to answer y/N first. No answer, or no way to ask, means
//     the command does not run.
// The folder check covers `cwd` only; a command can still `cd` elsewhere, which
// is why the user sees the full command in the prompt before it runs.

import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

import {
  MAX_OUTPUT_CHARS,
  cap,
  formatShellResult,
  parseCommand,
  parseTimeout,
  sandboxConfigFromEnv,
  sandboxTool,
  type SandboxRunResult,
} from "./sandbox.js";
import type { CallToolResult, OpenAiFunctionTool } from "./types.js";

/** Asks the user y/N; resolves true only on an explicit yes. */
export type ConfirmFn = (question: string) => Promise<boolean>;

/**
 * Designated folders for `/sandbox off <dir...>`: each is resolved against the
 * launch directory, must exist and be a directory, and is stored as its real
 * path. No dirs given → the launch directory.
 */
export async function resolveFolders(baseDir: string, dirs: string[] = []): Promise<string[]> {
  const raw = dirs.length > 0 ? dirs : [baseDir];
  const out: string[] = [];
  for (const d of raw) {
    const real = await realpath(resolve(baseDir, d));
    if (!(await stat(real)).isDirectory()) throw new Error(`not a directory: ${d}`);
    out.push(real);
  }
  return out;
}

/** Real path of `cwd` (relative to the launch dir), which must sit inside a folder. Omitted → first designated folder. */
async function resolveCwd(folders: string[], baseDir: string, rawCwd: unknown): Promise<string> {
  const raw = String(rawCwd ?? "").trim();
  if (raw === "") return folders[0];
  const real = await realpath(resolve(baseDir, raw));
  if (!folders.some((f) => real === f || real.startsWith(f + sep))) {
    throw new Error(`cwd is outside the designated folders: ${real}`);
  }
  return real;
}

function runOnHost(command: string, cwd: string, timeoutMs: number): Promise<SandboxRunResult> {
  return new Promise((done) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (b: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += b.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ exitCode: 127, stdout: "", stderr: e.message, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout: cap(stdout, MAX_OUTPUT_CHARS),
        stderr: cap(stderr, MAX_OUTPUT_CHARS),
        timedOut,
      });
    });
  });
}

/** Router for `run_shell` while sandbox is off. */
export async function callHostShellTool(
  folders: string[],
  baseDir: string,
  args: Record<string, unknown>,
  confirm: ConfirmFn | undefined,
): Promise<CallToolResult> {
  const command = parseCommand(args.command);
  const timeoutMs = parseTimeout(args.timeout_ms, sandboxConfigFromEnv().timeoutMs);
  const cwd = await resolveCwd(folders, baseDir, args.cwd);
  const notRun = (why: string): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: `command not run: ${why}` }],
  });
  if (!confirm) return notRun("sandbox is off and there is no way to ask you to confirm");
  if (!(await confirm(`  run in ${cwd}: ${command}  [y/N] `))) {
    return notRun("the user declined this command");
  }
  return formatShellResult(await runOnHost(command, cwd, timeoutMs));
}

/** Tool schema for sandbox-off mode: same name and arguments, host wording. */
export function hostShellTool(folders: string[]): OpenAiFunctionTool {
  const tool = sandboxTool();
  tool.function.description =
    "Run a shell command on the host (the sandbox is off). The user must approve " +
    "each command before it runs. Commands run in a designated folder only: " +
    `${folders.join(", ")}. Shell syntax is supported. Returns the exit code, stdout, and stderr.`;
  return tool;
}

/** System-prompt paragraph for sandbox-off mode. */
export function hostShellSystemBlock(folders: string[]): string {
  return (
    "\n\nHost shell (sandbox off): `run_shell` runs commands on the user's machine, " +
    `in these folders only: ${folders.join(", ")}. The user approves each command ` +
    "first; a declined command is not run, so do not retry it unchanged."
  );
}
