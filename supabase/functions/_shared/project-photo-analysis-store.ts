// Env reading, service-role RPC client and worker wake for project photo analysis.
// Mirrors publication-generation-store.ts / -wake.ts; user identity still comes
// from createStore(env).getUser (Auth /user), never from a decoded JWT.
import { failures, GenerationError, type FailureCode } from "./publication-generation-errors.ts";
import { modelFromEnv, type Environment } from "./publication-generation-store.ts";

export const WORKER_SECRET_HEADER = "X-Project-Photo-Worker-Secret";
export const DEFAULT_BATCH_SIZE = 8;
export type ImageSource = "base64" | "url";

export interface StartSummary {
  jobId: string;
  projectId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  total: number;
  updatedAt: string;
  reused: boolean;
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

// A dedicated secret is preferred; the publication worker secret is the fallback
// so the feature needs no extra secret provisioning to start working.
export function workerSecretFromEnv(env: Environment): string | undefined {
  return env("PROJECT_PHOTO_ANALYSIS_WORKER_SECRET")?.trim() || env("PUBLICATION_GENERATION_WORKER_SECRET")?.trim();
}

export function analysisConfig(env: Environment) {
  const source = env("PROJECT_PHOTO_ANALYSIS_IMAGE_SOURCE")?.trim();
  return {
    supabaseUrl: required(env, "SUPABASE_URL").replace(/\/$/u, ""),
    apiKey: required(env, "ANTHROPIC_API_KEY"),
    model: modelFromEnv(env),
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
      if (typeof message === "string" && Object.hasOwn(failures, message)) {
        throw new GenerationError(message as FailureCode);
      }
      throw new GenerationError("internal_error");
    }
    return data as T;
  }

  return {
    start(actor: string, projectId: string, files: string[], model: string, batchSize: number) {
      return rpc<StartSummary>("start", {
        p_actor: actor, p_project: projectId, p_files: files, p_model: model, p_batch_size: batchSize,
      });
    },
    claim() { return rpc<AnalysisClaim | null>("claim"); },
    checkpoint(claim: AnalysisClaim, state: Record<string, unknown>, progress: Record<string, unknown>) {
      return rpc<boolean>("checkpoint", {
        p_job: claim.jobId, p_token: claim.leaseToken, p_state: state, p_progress: progress,
      });
    },
    fail(claim: AnalysisClaim, code: string, message: string, retry: boolean) {
      return rpc<boolean>("fail", {
        p_job: claim.jobId, p_token: claim.leaseToken, p_code: code, p_message: message, p_retry: retry,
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
