// job-policy.ts — which tools a background-job child may use.
//
// A job child runs with SLASK_JOB_ROLE=1 (set by jobs.ts). It has no approval
// prompt, no shared session, and runs concurrently with other jobs, so it is
// held to a narrower set than the chat REPL:
//   * never: host/sandbox shell, subagents, git commit, Ralph, schedule, and
//     nested job tools (no job starting jobs);
//   * write tools only when the job was started with write: true
//     (SLASK_JOB_WRITE=1). Read-only is the default.
// MCP tools pass through. They are the user's own servers, and this module
// cannot tell which of them change state.

export const JOB_ROLE_ENV = "SLASK_JOB_ROLE";
export const JOB_WRITE_ENV = "SLASK_JOB_WRITE";

/** Tools that change files or run programs; gated by write mode. */
export const JOB_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "edit_file",
  "write_file",
  "patch_files",
  "download_file",
  "run_command",
  "run_skill_script",
]);

/** Tools no job child may use, in either mode. */
const JOB_NEVER: ReadonlySet<string> = new Set(["run_shell", "run_subagent", "git_commit"]);

/** Name prefixes of tool families a job may not use (no nesting, no scheduling). */
const JOB_NEVER_PREFIXES = ["ralph_", "schedule_", "job_"];

/** True inside a background-job child. */
export function isJobChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[JOB_ROLE_ENV] === "1";
}

/** Whether a job child may call tool `name`. Only meaningful when `isJobChild()`. */
export function jobToolAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (JOB_NEVER.has(name)) return false;
  if (JOB_NEVER_PREFIXES.some((p) => name.startsWith(p))) return false;
  if (JOB_WRITE_TOOLS.has(name)) return env[JOB_WRITE_ENV] === "1";
  return true;
}
