// sandbox.ts — Docker-backed shell execution for the agent.
//
// The model may run shell commands, but never on the host. Each call starts a
// disposable `docker run --rm` container with:
//   - the launch directory bind-mounted at /workspace (the only host path),
//   - no network, no host environment/credentials, no Docker socket,
//   - a read-only root filesystem + a small tmpfs at /tmp,
//   - all capabilities dropped, no-new-privileges, a non-root user,
//   - memory / CPU / PID limits and a hard timeout.
//
// The command is passed to `/bin/sh -c` *inside* the container. There is no
// host shell and no host-side string interpolation: docker itself is spawned
// with an argv array. Image, network and resource defaults come from the
// process environment (set by the user), never from model-supplied arguments.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { CallToolResult, OpenAiFunctionTool } from "./types.js";

/** Names of the built-in sandbox tools (reused by the UI banner). */
export const SANDBOX_TOOL_NAMES: string[] = ["run_shell"];

/** Built locally from docker/sandbox/Dockerfile via `npm run sandbox:build`. */
export const DEFAULT_SANDBOX_IMAGE = "slask-sandbox:latest";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
export const MAX_OUTPUT_CHARS = 100_000;
const CONTAINER_WORKSPACE = "/workspace";

export interface SandboxConfig {
  image: string;
  /** Docker network mode; default "none". Set by the user, not the model. */
  network: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  timeoutMs: number;
}

export interface SandboxRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SandboxInput {
  command?: unknown;
  cwd?: unknown;
  /** Tool argument name is `timeout_ms`; this is the parsed internal field. */
  timeoutMs?: unknown;
}

export interface SandboxDeps {
  /** Test seam: run the built `docker run` argv instead of spawning docker. */
  runDocker?: (args: string[], timeoutMs: number) => Promise<SandboxRunResult>;
  env?: NodeJS.ProcessEnv;
}

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(env[name] ?? "", 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(n, max);
}

/** Read sandbox defaults from the environment (never from tool arguments). */
export function sandboxConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SandboxConfig {
  const image = (env.SLASK_SANDBOX_IMAGE ?? "").trim() || DEFAULT_SANDBOX_IMAGE;
  const network = (env.SLASK_SANDBOX_NETWORK ?? "").trim() || "none";
  const memory = (env.SLASK_SANDBOX_MEMORY ?? "").trim() || "1g";
  const cpus = (env.SLASK_SANDBOX_CPUS ?? "").trim() || "2";
  return {
    image,
    network,
    memory,
    cpus,
    pidsLimit: envInt(env, "SLASK_SANDBOX_PIDS", 256, 16, 4096),
    timeoutMs: envInt(
      env,
      "SLASK_SANDBOX_TIMEOUT_MS",
      DEFAULT_TIMEOUT_MS,
      1_000,
      MAX_TIMEOUT_MS,
    ),
  };
}

/** The shell command must be a non-empty string. */
export function parseCommand(raw: unknown): string {
  const command = String(raw ?? "").trim();
  if (command === "") throw new Error("command must not be empty");
  if (command.length > 32_000) {
    throw new Error("command is too long (max 32000 characters)");
  }
  return command;
}

/**
 * Resolve an optional working directory relative to the launch directory and
 * map it to the container's /workspace mount. Absolute paths and `..` escapes
 * are rejected; symlinks are not followed here (the container only sees the
 * mounted tree, so a symlink cannot reach another host path).
 */
export function containerWorkdir(baseDir: string, rawCwd: unknown): string {
  const raw = String(rawCwd ?? "").trim();
  if (raw === "" || raw === ".") return CONTAINER_WORKSPACE;
  if (isAbsolute(raw)) {
    throw new Error("cwd must be relative to the launch directory");
  }
  const abs = resolve(baseDir, raw);
  const base = resolve(baseDir);
  if (abs !== base && !abs.startsWith(base + sep)) {
    throw new Error("cwd escapes the launch directory: " + raw);
  }
  const rel = abs.slice(base.length).split(sep).join("/");
  return CONTAINER_WORKSPACE + rel;
}

/** Clamp a model-requested timeout to the configured maximum. */
export function parseTimeout(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    throw new Error("timeout_ms must be a positive integer");
  }
  return Math.min(n, MAX_TIMEOUT_MS);
}

/**
 * Build the `docker run` argv. Exported so tests can assert the isolation
 * flags without needing a Docker daemon.
 */
export function buildDockerArgs(opts: {
  baseDir: string;
  /** Host dir bind-mounted at /workspace; defaults to baseDir (the git root for git commands). */
  mountDir?: string;
  command: string;
  cwd?: unknown;
  config: SandboxConfig;
  containerName: string;
  uid?: number;
  gid?: number;
}): string[] {
  const { baseDir, command, config, containerName } = opts;
  const mountDir = opts.mountDir ?? baseDir;
  const uid = opts.uid;
  const gid = opts.gid;
  const user =
    uid !== undefined && gid !== undefined
      ? `${uid}:${gid}`
      : "1000:1000";
  // cwd is relative to the launch dir; map it into the mounted tree.
  const rawCwd = String(opts.cwd ?? "").trim();
  if (isAbsolute(rawCwd)) throw new Error("cwd must be relative to the launch directory");
  const workdir = containerWorkdir(mountDir, join(relative(mountDir, baseDir), rawCwd));
  return [
    "run",
    "--rm",
    "--name",
    containerName,
    "--network",
    config.network,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(config.pidsLimit),
    "--memory",
    config.memory,
    "--cpus",
    config.cpus,
    "--user",
    user,
    "--workdir",
    workdir,
    "--mount",
    `type=bind,src=${mountDir},dst=${CONTAINER_WORKSPACE}`,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--env",
    "HOME=/tmp",
    "--env",
    "CI=1",
    "--env",
    "npm_config_cache=/tmp/.npm",
    opts.config.image,
    "/bin/sh",
    "-c",
    command,
  ];
}

export function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… [output truncated: ${s.length - max} chars dropped]`;
}

/** Spawn `docker` with argv (no host shell) and capture bounded output. */
async function spawnDocker(
  args: string[],
  timeoutMs: number,
  containerName: string,
): Promise<SandboxRunResult> {
  return new Promise((resolveResult) => {
    let child;
    try {
      child = spawn("docker", args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      });
    } catch {
      resolveResult({
        exitCode: 127,
        stdout: "",
        stderr: "could not start docker — is Docker installed and on PATH?",
        timedOut: false,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        exitCode,
        stdout: cap(stdout, MAX_OUTPUT_CHARS),
        stderr: cap(stderr, MAX_OUTPUT_CHARS),
        timedOut,
      });
    };

    child.stdout?.on("data", (b: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += b.toString("utf8");
    });
    child.stderr?.on("data", (b: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += b.toString("utf8");
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // Killing the CLI does not necessarily stop the container; remove it.
      const killer = spawn("docker", ["rm", "-f", containerName], {
        stdio: "ignore",
        env: { PATH: process.env.PATH ?? "" },
      });
      killer.on("error", () => {});
      killer.on("close", () => finish(124));
      // Do not hang forever if the Docker daemon is unresponsive.
      setTimeout(() => finish(124), 5_000).unref();
    }, timeoutMs);

    child.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") {
        stderr += "docker is not installed or not on PATH — install/start Docker to use run_shell";
        finish(127);
      } else {
        stderr += e.message;
        finish(127);
      }
    });
    child.on("close", (code) => {
      // On timeout the `docker rm -f` path below reports the final 124.
      if (!timedOut) finish(code ?? 1);
    });
  });
}

/**
 * Run a shell command in the sandbox and return its raw result. `deps.runDocker`
 * is a test seam; production always uses the real Docker CLI.
 */
export async function runInSandbox(
  baseDir: string,
  input: SandboxInput,
  deps: SandboxDeps = {},
): Promise<SandboxRunResult> {
  const env = deps.env ?? process.env;
  const config = sandboxConfigFromEnv(env);
  const command = parseCommand(input.command);
  const timeoutMs = parseTimeout(input.timeoutMs, config.timeoutMs);
  // Resolve the physical launch dir so the bind mount cannot point elsewhere.
  const physicalBase = await realpath(baseDir).catch(() => resolve(baseDir));
  // git needs .git, which lives at the repo root, so mount that instead.
  const mountDir = isGitCommand(command) ? await findGitRoot(physicalBase) : physicalBase;
  if (mountDir.includes(",")) {
    throw new Error(
      "the mounted directory path contains a comma, which Docker --mount cannot represent: " +
        mountDir,
    );
  }
  const containerName = `slask-sandbox-${process.pid}-${randomBytes(6).toString("hex")}`;
  const args = buildDockerArgs({
    baseDir: physicalBase,
    mountDir,
    command,
    cwd: input.cwd,
    config,
    containerName,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    gid: typeof process.getgid === "function" ? process.getgid() : undefined,
  });
  const run =
    deps.runDocker ??
    ((a: string[], t: number) => spawnDocker(a, t, containerName));
  const result = await run(args, timeoutMs);
  return withMountHint(result, mountDir, config.image);
}

/** True when the command invokes git (a word `git`, e.g. after `&&`, `|`, or `;`). */
export function isGitCommand(command: string): boolean {
  return /(^|[\s;&|(])git(\s|$)/.test(command);
}

/** Nearest ancestor of `dir` (inclusive) holding a `.git` entry; `dir` if none. */
export async function findGitRoot(dir: string): Promise<string> {
  let cur = dir;
  for (;;) {
    if (await stat(join(cur, ".git")).then(() => true, () => false)) return cur;
    const parent = dirname(cur);
    if (parent === cur) return dir;
    cur = parent;
  }
}

/**
 * Docker exits 125 when the daemon can't set up the bind mount. On macOS that
 * usually means the directory isn't shared with the Docker VM (e.g. /tmp, which
 * resolves to /private/tmp). Append an actionable hint to the raw daemon error.
 */
export function withMountHint(
  r: SandboxRunResult,
  dir: string,
  image: string = "",
): SandboxRunResult {
  if (
    r.exitCode === 125 &&
    image === DEFAULT_SANDBOX_IMAGE &&
    /Unable to find image|pull access denied|No such image/i.test(r.stderr)
  ) {
    return {
      ...r,
      stderr:
        r.stderr.trimEnd() +
        `\n\nhint: the sandbox image ${image} is not built yet. Run ` +
        "`npm run sandbox:build` in the client directory, or set " +
        "SLASK_SANDBOX_IMAGE to an existing image.",
    };
  }
  if (
    r.exitCode !== 125 ||
    !/bind source path does not exist|mounts denied|not shared from the host|invalid mount config/i.test(
      r.stderr,
    )
  ) {
    return r;
  }
  return {
    ...r,
    stderr:
      r.stderr.trimEnd() +
      `\n\nhint: Docker could not mount ${dir}. The directory is probably not ` +
      "shared with Docker (on macOS, paths under /tmp or /private/tmp often " +
      "aren't). Launch from a directory under your home folder, or add this " +
      "path to Docker Desktop → Settings → Resources → File sharing.",
  };
}

/** The single synthetic `run_shell` function tool. */
export function sandboxTool(): OpenAiFunctionTool {
  return {
    type: "function",
    function: {
      name: "run_shell",
      description:
        "Run a shell command in a disposable Docker sandbox. The launch " +
        "directory is mounted read-write at /workspace and is the working " +
        "directory (for git commands the enclosing repository root is mounted " +
        "instead); no other host paths, host environment, or network are " +
        "available. The container has a read-only root filesystem, dropped " +
        "capabilities, and CPU/memory/PID/time limits. Use this for builds, " +
        "tests, linters, and other project commands. Docker must be installed " +
        "and running. Shell syntax (pipes, &&, redirects) is supported inside " +
        "the sandbox. Returns the exit code, stdout, and stderr.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "the shell command to run inside the sandbox",
          },
          cwd: {
            type: "string",
            description:
              "optional working directory relative to the launch directory (default: .)",
          },
          timeout_ms: {
            type: "integer",
            description:
              "optional timeout in milliseconds (default from SLASK_SANDBOX_TIMEOUT_MS or 120000; max 600000)",
          },
        },
        required: ["command"],
      },
    },
  };
}

/** System-prompt paragraph for the sandbox tool. */
export function sandboxSystemBlock(): string {
  return (
    "\n\nSandboxed shell: `run_shell` runs commands in a disposable Docker " +
    "container with the launch directory mounted at /workspace. It has no " +
    "network, no host credentials, and no access to other host paths. Use it " +
    "for builds and tests; Docker must be running. The image and resource " +
    "limits are configured by the user via SLASK_SANDBOX_* environment " +
    "variables, not by tool arguments."
  );
}

/**
 * Router for sandbox tools. Unknown names throw; a non-zero command exit is a
 * normal tool result with `isError: true` so the model sees the failure output.
 */
export async function callSandboxTool(
  baseDir: string,
  name: string,
  args: Record<string, unknown>,
  deps: SandboxDeps = {},
): Promise<CallToolResult> {
  if (name !== "run_shell") {
    throw new Error("unknown sandbox tool " + JSON.stringify(name));
  }
  const r = await runInSandbox(
    baseDir,
    {
      command: args.command,
      cwd: args.cwd,
      timeoutMs: args.timeout_ms,
    },
    deps,
  );
  return formatShellResult(r);
}

/** Model-facing text for a finished shell command (shared with the host runner). */
export function formatShellResult(r: SandboxRunResult): CallToolResult {
  let text = `exit code: ${r.exitCode}`;
  if (r.timedOut) text += " (timed out)";
  const stdout = r.stdout.trimEnd();
  const stderr = r.stderr.trimEnd();
  if (stdout) text += `\n--- stdout ---\n${stdout}`;
  if (stderr) text += `\n--- stderr ---\n${stderr}`;
  return {
    isError: r.exitCode !== 0 || r.timedOut,
    content: [{ type: "text", text }],
  };
}
