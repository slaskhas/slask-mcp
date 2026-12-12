// profiles.ts — per-session tool profiles that keep small-model requests lean.
//
// A chat turn hands the *whole* tool list to the model on every iteration. For
// a small model (e.g. Haiku) that list is noise: it pays for irrelevant
// schemas on every call. A profile trims the list to the tools the task
// actually needs.
//
//   core     read-only: inspect files, search, git status/diff
//   research core + run_command (read, search, *run* commands)
//   code     research + file mutation + git commit + sandbox (edit/write)
//   all      code + schedule + ralph + subagents + skills + jobs (the default set)
//
// MCP tools always pass through — a profile trims only *local* (synthetic)
// tools, so connected servers are never restricted.
//
// Backwards-compatible: `undefined` (or an unknown profile) returns the input
// unchanged — i.e. the current behavior, no filtering.

import type { OpenAiFunctionTool } from "./types.js";

export type ToolProfile = "core" | "research" | "code" | "all";

export const PROFILE_NAMES: ToolProfile[] = ["core", "research", "code", "all"];

// Read-only, inspect-only. Nothing writes to disk or a repo.
const READ_ONLY = [
  "read_file",
  "grep_file",
  "search_code",
  "list_files",
  "git_status",
  "git_diff",
];

// Research = read-only plus the ability to execute read/inspect commands.
const RESEARCH = ["run_command"];

// Code = research plus file mutation, commits, and the sandbox runner.
const CODE = [
  "edit_file",
  "write_file",
  "patch_files",
  "download_file",
  "git_commit",
  "run_shell",
];

// Scheduling.
const SCHEDULE = [
  "schedule_list",
  "schedule_add",
  "schedule_update",
  "schedule_remove",
];

// Ralph (autonomous task-loop) management.
const RALPH = [
  "ralph_list",
  "ralph_status",
  "ralph_create",
  "ralph_add_task",
  "ralph_configure",
  "ralph_start",
  "ralph_stop",
  "ralph_note",
];

// Skill invocation.
const SKILLS = ["invoke_skill", "run_skill_script"];

// Subagents.
const SUBAGENTS = ["run_subagent"];

// Background jobs (offered only when job level 2 or 3 is active).
const JOBS = ["job_start", "job_status", "job_result", "job_cancel"];

function allowedSet(profile: ToolProfile): Set<string> {
  const out = new Set<string>(READ_ONLY);
  if (profile === "core") return out;
  for (const name of RESEARCH) out.add(name);
  if (profile === "research") return out;
  for (const name of CODE) out.add(name);
  if (profile === "code") return out;
  for (const name of [...SCHEDULE, ...RALPH, ...SKILLS, ...SUBAGENTS, ...JOBS]) out.add(name);
  return out;
}

/**
 * Keep only MCP tools + the local tools permitted by `profile`. `mcpNames`
 * must be the set of MCP tool names (everything in it is always retained).
 *
 * `profile` undefined / unknown → return the input unchanged (current behavior).
 */
export function filterToolsByProfile(
  tools: OpenAiFunctionTool[],
  profile: ToolProfile | undefined,
  mcpNames: Set<string>,
): OpenAiFunctionTool[] {
  if (profile === undefined || !PROFILE_NAMES.includes(profile)) return tools;
  const allowed = allowedSet(profile);
  return tools.filter((t) => mcpNames.has(t.function.name) || allowed.has(t.function.name));
}
