import { GenerationError, jsonResponse, safeFailure } from "../_shared/publication-generation-errors.ts";
import { type Environment, workerAuthorized } from "../_shared/publication-generation-store.ts";
import {
  NEW_CLAIM_BUDGET_MS, retryDelaySeconds, runStep, StepError, stepMessages, toStepError,
} from "../_shared/project-photo-analysis.ts";
import {
  type AnalysisClaim, analysisConfig, createAnalysisStore, WORKER_SECRET_HEADER, wakeAnalysisWorker,
  workerSecretFromEnv,
} from "../_shared/project-photo-analysis-store.ts";

// NEW_CLAIM_BUDGET_MS (shared module): time already spent after which no further claim
// is started in this invocation. Derived so that claim start + image download phase +
// vision timeout (parallel batch calls overlap, so one timeout covers the whole step) +
// RPC margin stays below the 150 s Edge wall clock.
const MAX_CLAIMS = 3;

type Outcome = { kind: "continue" } | { kind: "retry"; delayMs: number } | { kind: "done" } | { kind: "fenced" };

// One invocation processes a few steps (parallel batches / tags / description / save) and then
// re-wakes itself while work remains. Persisted jobs, leases and any external
// schedule calling this endpoint are the recovery path; nothing depends on waitUntil.
export function createHandler(
  env: Environment,
  fetcher: typeof fetch = fetch,
  waitUntil?: (task: Promise<void>) => void,
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return jsonResponse(safeFailure(new GenerationError("invalid_request")).body, 405);
    try {
      const secret = workerSecretFromEnv(env);
      if (!secret || !await workerAuthorized(request.headers.get(WORKER_SECRET_HEADER), secret)) {
        throw new GenerationError("unauthorized");
      }
      let config;
      try { config = analysisConfig(env); } catch (error) {
        console.error(JSON.stringify({ event: "project_photo_analysis_worker_not_ready" }));
        throw error;
      }
      const store = createAnalysisStore(env, fetcher);
      const started = Date.now();
      let claimed = 0;
      let settled = 0;
      let fenced = 0;
      let outcome: Outcome = { kind: "done" };

      const handleClaim = async (claim: AnalysisClaim): Promise<Outcome> => {
        let writing = false;
        try {
          const step = await runStep(claim, config, fetcher);
          writing = true;
          if (step.kind === "complete") {
            // Rows and result commit atomically inside the RPC; false means fenced.
            return await store.complete(claim, step.result as unknown as Record<string, unknown>)
              ? { kind: "done" } : { kind: "fenced" };
          }
          const saved = await store.checkpoint(claim, step.state as unknown as Record<string, unknown>, step.progress);
          if (!saved) return { kind: "fenced" };
          if (step.failedBatches?.length) {
            // Parallel step with partial failure: the completed batches are saved. Retryable failures only:
            // the failed ones run again in a later step after the provider's backoff. A permanent failure
            // is in the saved state (`permanentFailure`): checkpoint() released the lease, so the job is
            // failed by the very next claim (continue, no delay), which throws it before any provider call.
            console.error(JSON.stringify({
              event: "project_photo_analysis_partial_batches", jobId: claim.jobId, attempt: claim.attempt,
              failedBatches: step.failedBatches, retryDelaySeconds: step.retryDelaySeconds,
              failsJob: step.state.permanentFailure?.jobId === claim.jobId,
            }));
          }
          return step.retryDelaySeconds ? { kind: "retry", delayMs: step.retryDelaySeconds * 1000 } : { kind: "continue" };
        } catch (error) {
          // A failed checkpoint/complete write (network blip, timeout, deadlock) is
          // transient: requeue the step instead of failing the job for good.
          const failure = writing
            ? new StepError("internal_error", true)
            : toStepError(error);
          const retryAfter = failure.diagnostic?.retryAfterSeconds;
          const delaySeconds = retryDelaySeconds(claim.attempt, retryAfter);
          // Operator diagnostics only: status/reason stay in logs and the hidden batch_state.
          console.error(JSON.stringify({
            event: "project_photo_analysis_step_failed", jobId: claim.jobId, attempt: claim.attempt,
            code: failure.code, retry: failure.retry, httpStatus: failure.diagnostic?.httpStatus,
            reason: failure.diagnostic?.reason, providerMessage: failure.diagnostic?.message,
            retryAfterSeconds: retryAfter,
          }));
          const ok = await store.fail(
            claim, failure.code, failure.userMessage ?? stepMessages[failure.code], failure.retry,
            failure.diagnostic ? { ...failure.diagnostic, code: failure.code } : null,
            failure.retry ? delaySeconds : null,
          );
          if (!ok) return { kind: "fenced" };
          // The SQL fails the job for good once a step has used its 3 attempts.
          return failure.retry && claim.attempt < 3 ? { kind: "retry", delayMs: delaySeconds * 1000 } : { kind: "done" };
        }
      };

      for (let i = 0; i < MAX_CLAIMS; i++) {
        if (i > 0 && (outcome.kind !== "continue" || Date.now() - started > NEW_CLAIM_BUDGET_MS)) break;
        const claim = await store.claim();
        if (!claim) { outcome = { kind: "done" }; break; }
        claimed++;
        outcome = await handleClaim(claim);
        if (outcome.kind === "fenced") fenced++; else settled++;
      }

      if (waitUntil && (outcome.kind === "continue" || outcome.kind === "retry")) {
        const delay = outcome.kind === "retry" ? outcome.delayMs : 0;
        try {
          waitUntil((async () => {
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            await wakeAnalysisWorker(env, fetcher);
          })());
        } catch {
          // Registration failure leaves recovery to the schedule.
        }
      }
      return jsonResponse({ claimed, settled, fenced });
    } catch (error) {
      const failure = safeFailure(error);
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
