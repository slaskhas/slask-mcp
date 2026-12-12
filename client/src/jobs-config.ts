// Background-job capacity: which level is active and which model runs jobs.
//
// Precedence for each setting: CLI flag > SLASK_* env > models.json `jobs` > default.
// A job child (SLASK_JOB_ROLE=1) is always level 1 so jobs cannot start jobs.

import { isJobChild } from "./job-policy.js";
import { loadModelsFile, resolveModel, type ResolvedModel } from "./models.js";

export const DEFAULT_MAX_PARALLEL = 4;
export const DEFAULT_JOB_TIMEOUT_MINUTES = 30;

export interface JobsOverrides {
  /** Raw `--jobs` value (or null). Validated here. */
  level?: string | null;
  /** Raw `--job-model` selection (or null). */
  model?: string | null;
}

export interface JobsConfig {
  level: 1 | 2 | 3;
  /** Concurrent job slots: 0 (level 1), 1 (level 2), maxParallel (level 3). */
  limit: number;
  /** Background model, or null: level 1 never uses one; level 3 without one uses the chat model. */
  model: ResolvedModel | null;
  timeoutMs: number;
}

function parseLevel(raw: string, source: string): 1 | 2 | 3 {
  const n = Number(raw);
  if (n !== 1 && n !== 2 && n !== 3) {
    throw new Error(`${source} must be 1, 2 or 3 (got "${raw}")`);
  }
  return n;
}

export async function resolveJobsConfig(
  cwd: string,
  overrides: JobsOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<JobsConfig> {
  const file = (await loadModelsFile(cwd))?.jobs;
  const timeoutMs = (file?.timeoutMinutes ?? DEFAULT_JOB_TIMEOUT_MINUTES) * 60_000;

  if (isJobChild(env)) {
    return { level: 1, limit: 0, model: null, timeoutMs };
  }

  const rawLevel = overrides.level || env.SLASK_JOBS_LEVEL?.trim() || null;
  const level = rawLevel !== null ? parseLevel(rawLevel, "--jobs / SLASK_JOBS_LEVEL") : (file?.level ?? 1);

  if (level === 1) {
    return { level, limit: 0, model: null, timeoutMs };
  }

  const selection = overrides.model || env.SLASK_JOB_MODEL?.trim() || file?.model || null;
  if (level === 2 && !selection) {
    throw new Error(
      "background jobs at level 2 need a model: set jobs.model in models.json, or pass --job-model / SLASK_JOB_MODEL",
    );
  }
  const model = selection ? await resolveModel(cwd, { selection }) : null;
  const limit = level === 2 ? 1 : (file?.maxParallel ?? DEFAULT_MAX_PARALLEL);
  return { level, limit, model, timeoutMs };
}
