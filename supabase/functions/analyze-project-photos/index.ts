import { corsHeaders, GenerationError, jsonResponse, safeFailure } from "../_shared/publication-generation-errors.ts";
import { safeAnalysisFailure } from "../_shared/project-photo-analysis-errors.ts";
import { createStore, type Environment, modelFromEnv } from "../_shared/publication-generation-store.ts";
import { parseAnalysisRequest } from "../_shared/project-photo-analysis.ts";
import {
  assertAnalysisReady, batchSizeFromEnv, createAnalysisStore, dailyLimitFromEnv, wakeAnalysisWorker,
} from "../_shared/project-photo-analysis-store.ts";

// Entry: POST { projectId, fileStems, mode?: "create" | "add", suggestTitle?: boolean } with the user's JWT. Owner/admin rights,
// validation, the daily quota and the one-active-job rule (a stale job is replaced)
// are enforced by one service-only RPC. The worker configuration is validated first,
// so no job is created that could never run (503 analysis_not_ready).
// "add" analyses only the new photos of an existing Storage project (S14).
// suggestTitle (create only, default false; true with "add" -> 400 invalid_request) makes the
// editorial step also return a project title in result.titulo (S16, loose images).
// Returns { jobId, status, total, ... }; the browser then polls the job row. Every
// accepted call (also a reused job) re-wakes the worker.
export function createHandler(
  env: Environment,
  fetcher: typeof fetch = fetch,
  waitUntil?: (task: Promise<void>) => void,
) {
  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (request.method !== "POST") return jsonResponse(safeFailure(new GenerationError("invalid_request")).body, 405);
    try {
      const authorization = request.headers.get("Authorization");
      if (!authorization || !/^Bearer \S+$/u.test(authorization) || authorization.length > 8192) {
        throw new GenerationError("unauthorized");
      }
      if (Number(request.headers.get("Content-Length")) > 32768) throw new GenerationError("invalid_request");
      const text = await request.text();
      if (text.length > 32768) throw new GenerationError("invalid_request");
      let body: unknown;
      try { body = JSON.parse(text); } catch { throw new GenerationError("invalid_request"); }
      const input = parseAnalysisRequest(body);
      const actor = await createStore(env, fetcher).getUser(authorization);
      assertAnalysisReady(env);
      const job = await createAnalysisStore(env, fetcher)
        .start(actor, input.projectId, input.fileStems, modelFromEnv(env), batchSizeFromEnv(env), dailyLimitFromEnv(env), input.mode, input.suggestTitle);
      const response = jsonResponse(job);
      if (waitUntil && (job.status === "queued" || job.status === "running")) {
        try { waitUntil(wakeAnalysisWorker(env, fetcher)); } catch {
          // Registration can fail after commit; the saved job is never replaced.
        }
      }
      return response;
    } catch (error) {
      const failure = safeAnalysisFailure(error);
      return jsonResponse(failure.body, failure.status);
    }
  };
}

const runtime = (globalThis as typeof globalThis & {
  EdgeRuntime?: { waitUntil(task: Promise<void>): void };
}).EdgeRuntime;
if (typeof Deno !== "undefined") {
  Deno.serve(createHandler((name) => Deno.env.get(name), fetch,
    runtime ? (task) => runtime.waitUntil(task) : undefined));
}
