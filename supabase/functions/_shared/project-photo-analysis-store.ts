// Env reading, service-role RPC client and worker wake for project photo analysis.
// Mirrors publication-generation-store.ts / -wake.ts; user identity still comes
// from createStore(env).getUser (Auth /user), never from a decoded JWT.
import { GenerationError, type FailureCode } from "./publication-generation-errors.ts";
import { AnalysisError, isAnalysisFailureCode } from "./project-photo-analysis-errors.ts";
import { modelFromEnv, type Environment } from "./publication-generation-store.ts";

export const WORKER_SECRET_HEADER = "X-Project-Photo-Worker-Secret";
export const DEFAULT_BATCH_SIZE = 8;
export const DEFAULT_DAILY_LIMIT = 10;
export const DEFAULT_PARALLEL_BATCHES = 4;
export const MAX_PARALLEL_BATCHES = 6;
// Per-photo tagging runs on a fast model; description, heroica, tags and title keep GENERATION_MODEL.
export const DEFAULT_BATCH_MODEL = "claude-haiku-5-5";
export const MAX_DAILY_LIMIT = 10_000;
export type ImageSource = "base64" | "url";
export type AnalysisMode = "create" | "add";

// Codes whose client message is analysis-specific (see analysisFailures): thrown as
// AnalysisError so safeAnalysisFailure() does not fall back to the publication texts.
const ANALYSIS_MESSAGE_CODES = new Set(["quota_exceeded", "analysis_not_ready", "too_many_photos", "invalid_project"]);

export interface StartSummary {
  jobId: string;
  projectId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  total: number;
  updatedAt: string;
  reused: boolean;
  /** 'create' (default) or 'add' (photos added to an existing Storage project). */
  mode?: AnalysisMode;
  /** Batches carried over from an earlier failed job with the same files (0 when none). */
  resumedBatches?: number;
}

export interface AnalysisClaim {
  jobId: string;
  leaseToken: string;
  projectId: string;
  ownerId: string;
  storageBasePath: string;
  files: string[];
  batchSize: number;
  model: string;
  attempt: number;
  state: Record<string, unknown>;
  progress: Record<string, unknown>;
  /** Absent on rows claimed before the mode migration: treated as 'create'. */
  mode?: AnalysisMode;
  /** Create mode: the editorial step also returns a title. Absent before the title migration: false. */
  suggestTitle?: boolean;
}

function required(env: Environment, key: string): string {
  const value = env(key);
  if (!value?.trim()) throw new GenerationError("not_ready");
  return value;
}

export function batchSizeFromEnv(env: Environment): number {
  const parsed = Number(env("PROJECT_PHOTO_ANALYSIS_BATCH_SIZE"));
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 12 ? parsed : DEFAULT_BATCH_SIZE;
}

// Batches analysed concurrently by one claimed step (1-6). Invalid values use the default.
export function parallelBatchesFromEnv(env: Environment): number {
  const parsed = Number(env("PROJECT_PHOTO_ANALYSIS_PARALLEL_BATCHES"));
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_PARALLEL_BATCHES ? parsed : DEFAULT_PARALLEL_BATCHES;
}

// Model of the per-photo batch calls. Same validation as modelFromEnv (only Claude ids; anything
// else fails closed with not_ready instead of silently using another model).
export function batchModelFromEnv(env: Environment): string {
  const model = env("PROJECT_PHOTO_ANALYSIS_BATCH_MODEL")?.trim() || DEFAULT_BATCH_MODEL;
  if (!/^claude-[a-zA-Z0-9._:-]{1,113}$/.test(model)) throw new GenerationError("not_ready");
  return model;
}

// Starts per user per rolling 24 h; admins are exempt. Invalid values use the default.
export function dailyLimitFromEnv(env: Environment): number {
  const parsed = Number(env("PROJECT_PHOTO_ANALYSIS_DAILY_LIMIT"));
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_DAILY_LIMIT ? parsed : DEFAULT_DAILY_LIMIT;
}

// A dedicated secret is preferred; the publication worker secret is the fallback
// so the feature needs no extra secret provisioning to start working.
export function workerSecretFromEnv(env: Environment): string | undefined {
  return env("PROJECT_PHOTO_ANALYSIS_WORKER_SECRET")?.trim() || env("PUBLICATION_GENERATION_WORKER_SECRET")?.trim();
}

// Everything the worker needs before a job may be created: without these a job would
// stay queued forever (the wake is silent and the worker answers 503). Logs name the
// missing variable, never its value; the client only sees `analysis_not_ready`.
export function assertAnalysisReady(env: Environment): void {
  const problems: string[] = [];
  if (!env("ANTHROPIC_API_KEY")?.trim()) problems.push("ANTHROPIC_API_KEY missing");
  if (!env("SUPABASE_SERVICE_ROLE_KEY")?.trim()) problems.push("SUPABASE_SERVICE_ROLE_KEY missing");
  const secret = workerSecretFromEnv(env);
  if (!secret) problems.push("worker secret missing (PROJECT_PHOTO_ANALYSIS_WORKER_SECRET)");
  else if (!/^[0-9a-f]{64}$/iu.test(secret)) problems.push("worker secret is not 64 hex characters");
  try { batchModelFromEnv(env); } catch { problems.push("PROJECT_PHOTO_ANALYSIS_BATCH_MODEL is not a claude-* model id"); }
  try {
    const target = new URL("/functions/v1/process-project-photo-analysis", env("SUPABASE_URL") ?? "");
    if (target.protocol !== "https:" || target.username || target.password) problems.push("SUPABASE_URL must be https");
  } catch { problems.push("SUPABASE_URL missing or invalid"); }
  if (problems.length > 0) {
    console.error(JSON.stringify({ event: "project_photo_analysis_not_ready", problems }));
    throw new AnalysisError("analysis_not_ready");
  }
}

export function analysisConfig(env: Environment) {
  const source = env("PROJECT_PHOTO_ANALYSIS_IMAGE_SOURCE")?.trim();
  return {
    supabaseUrl: required(env, "SUPABASE_URL").replace(/\/$/u, ""),
    apiKey: required(env, "ANTHROPIC_API_KEY"),
    model: modelFromEnv(env),
    batchModel: batchModelFromEnv(env),
    parallelBatches: parallelBatchesFromEnv(env),
    imageSource: (source === "url" ? "url" : "base64") as ImageSource,
  };
}

export function createAnalysisStore(env: Environment, fetcher: typeof fetch = fetch) {
  const url = required(env, "SUPABASE_URL").replace(/\/$/u, "");
  const serviceKey = required(env, "SUPABASE_SERVICE_ROLE_KEY");

  async function rpc<T>(name: string, body: Record<string, unknown> = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetcher(`${url}/rest/v1/rpc/project_photo_analysis_${name}`, {
        method: "POST",
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch { throw new GenerationError("internal_error"); }
    let data: unknown;
    try { data = await response.json(); } catch { throw new GenerationError("internal_error"); }
    if (!response.ok) {
      // Only exception names raised by our own SQL cross this boundary.
      const message = (data as { message?: unknown } | null)?.message;
      if (typeof message === "string" && isAnalysisFailureCode(message)) {
        if (ANALYSIS_MESSAGE_CODES.has(message)) throw new AnalysisError(message);
        throw new GenerationError(message as FailureCode);
      }
      throw new GenerationError("internal_error");
    }
    return data as T;
  }

  return {
    // p_mode is only sent for 'add' and p_suggest_title only when true: plain create calls keep the
    // exact pre-migration payload (they also work against a database without the newer migrations).
    start(
      actor: string, projectId: string, files: string[], model: string, batchSize: number, dailyLimit: number,
      mode: AnalysisMode = "create", suggestTitle = false,
    ) {
      return rpc<StartSummary>("start", {
        p_actor: actor, p_project: projectId, p_files: files, p_model: model, p_batch_size: batchSize,
        p_daily_limit: dailyLimit, ...(mode === "add" ? { p_mode: mode } : {}),
        ...(suggestTitle ? { p_suggest_title: true } : {}),
      });
    },
    claim() { return rpc<AnalysisClaim | null>("claim"); },
    checkpoint(claim: AnalysisClaim, state: Record<string, unknown>, progress: Record<string, unknown>) {
      return rpc<boolean>("checkpoint", {
        p_job: claim.jobId, p_token: claim.leaseToken, p_state: state, p_progress: progress,
      });
    },
    fail(
      claim: AnalysisClaim, code: string, message: string, retry: boolean,
      diagnostic: Record<string, unknown> | null = null, delaySeconds: number | null = null,
    ) {
      return rpc<boolean>("fail", {
        p_job: claim.jobId, p_token: claim.leaseToken, p_code: code, p_message: message, p_retry: retry,
        p_diagnostic: diagnostic, p_delay_seconds: delaySeconds,
      });
    },
    complete(claim: AnalysisClaim, result: Record<string, unknown>) {
      return rpc<boolean>("complete", { p_job: claim.jobId, p_token: claim.leaseToken, p_result: result });
    },
  };
}

// Latency optimization only: persisted jobs plus any external schedule remain the
// recovery path. Never throws; the response body is not exposed.
export async function wakeAnalysisWorker(env: Environment, fetcher: typeof fetch): Promise<void> {
  try {
    const secret = workerSecretFromEnv(env);
    const base = env("SUPABASE_URL");
    if (!base || !secret || !/^[0-9a-f]{64}$/iu.test(secret)) return;
    const target = new URL("/functions/v1/process-project-photo-analysis", base);
    if (target.protocol !== "https:" || target.username || target.password) return;
    const response = await fetcher(target.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", [WORKER_SECRET_HEADER]: secret },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(145000),
    });
    await response.body?.cancel();
  } catch {
    // Missing configuration, transport failure or shutdown leaves recovery to the schedule.
  }
}
