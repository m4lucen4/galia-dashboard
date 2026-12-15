# Project photo analysis (multimedia pipeline, S4 / S7 / S10 / S13 / S14 / S15 / S16 / S17)

Server-side Anthropic vision analysis of the `baja` images of a project created from the browser pipeline (spec: `odd/tasks/multimedia-project-pipeline.md`). It replaces Gemini + Claude of `synology/photo_processor/ai_analyzer.py` and follows the publication-generation pattern: durable job row, service-only RPCs, worker with leases, wake via `waitUntil`.

| Piece | Path |
|---|---|
| Migration | `supabase/migrations/20261214170429_project_photo_analysis.sql` (applied), then `supabase/migrations/20261214174739_project_photo_storage.sql` (`projects.photo_storage`, add mode; apply it **before** deploying the functions that send `mode`; applied), then `supabase/migrations/20261214191448_project_photo_storage_none.sql` (`photo_storage = 'none'`, `suggestTitle`; apply it **before** deploying the functions that send `suggestTitle` and before the frontend writes `'none'`) |
| Entry function | `supabase/functions/analyze-project-photos` |
| Worker function | `supabase/functions/process-project-photo-analysis` |
| Shared | `supabase/functions/_shared/project-photo-analysis{,-prompts,-store,-errors}.ts` (reuses `anthropic-messages.ts`, `publication-generation-*`) |

Nothing is deployed or applied by this change.

## Storage projects and `projects.photo_storage` (S13, S15)

`public.projects.photo_storage text null`, check `projects_photo_storage_check` `in ('nas', 'storage', 'none')` (`'none'` added by `20261214191448`; the migration drops and recreates the constraint, no backfill). A project created from multimedia is a **Storage project** (`'storage'`, written by the client in the draft insert; owner/admin already may insert/update `projects`, RLS untouched; `projects` uses per-column INSERT grants and `grant insert (photo_storage)` already exists since `20261214174739`). A project created "desde cero" (S15) is `'none'`: it only manages publication images, no reportage photo manager and no NAS. `null` / `'nas'` = legacy NAS behaviour. The analysis only cares about `'storage'`: `mode: "add"` on `'none'` (or `'nas'` / `null`) is `422 invalid_project`; `create` mode has no `photo_storage` requirement. The migration backfills `'storage'` for every project that has at least one `project_photos` row with `storage_base_path` not null; all others stay `null`. A Storage project is edited and deleted against Supabase only (frontend routing, T11).

## Modes: create and add (S14)

The entry and the job have a `mode`:

| `mode` | Project | Steps | Writes |
|---|---|---|---|
| `create` (default; omitting it is identical to before) | any project the caller owns/admins | photos → tags → description (+heroica) → saving | one row per stem, exactly one `heroica`; client prefills the form from `result` |
| `add` | must have `photo_storage = 'storage'` | **photos only** (same per-photo prompt and vocabularies; no tags, no editorial description) → saving | only the added rows; `rating` 7 or null, never 10; project description/tags/title and existing rows untouched |

Add-mode rules (enforced in `project_photo_analysis_start`, one transaction, project row locked first):

- project not `'storage'` → `422 invalid_project`;
- total distinct photos after adding must be ≤ 100 → else `422 too_many_photos`. Counted as distinct `(storage_base_path, filename)` of the project's existing Storage rows (NAS rows do not count) plus the new stems under the project folder; a stem that already has a row counts once;
- same quota as create (an add start counts against the daily limit; admins exempt), same one-active-job-per-project rule: an active job for the same stems **and mode** is reused (`reused: true`), anything else active is `409 conflict` (stale jobs are replaced as in create);
- resume applies per (project, stems, batch size, **mode**): a failed `add` job is only resumed by an `add` start, never by a `create` start with the same stems.

Add-mode ratings (computed in the worker over the **added set only**; never `heroica`): rank the added photos by the model score (ties keep upload order); the first `principalCount(n)` are `principal`, the rest `apoyo`, with `n` = number of added photos and `principalCount(n) = min(n − 1, clamp(round(0.2 · n), 3, 8))`, `0` for `n = 1`. So 1 photo → `apoyo`; 2 → 1 principal; 3 → 2; 4 → 3; 20 → 4; 40+ → 8 (cap). `rating` is stored as `principal` 7, `apoyo` null. Re-analysing a stem that already has a row refreshes its description/tags but never changes an existing `heroica` (10) rating.

## Storage contract (S4, S10)

Files live in the public `user-media` bucket at `{ownerUid}/proyectos/{projectId}/{alta|baja|baja_ma|min}/{fileStem}.jpg`. `ownerUid` is always the **project owner** (`projects.user`), also when an admin acts on their behalf. The browser uploads first, then starts the analysis; the worker reads `…/baja/{fileStem}.jpg`. `project_photos.storage_base_path` = `{ownerUid}/proyectos/{projectId}`.

## Start the job

`POST /functions/v1/analyze-project-photos` with the user's `Authorization: Bearer <access token>`:

```json
{ "projectId": 123, "fileStems": ["123-4567-001", "123-4567-002"], "mode": "create", "suggestTitle": true }
```

`mode` is optional: `"create"` (default, unchanged behaviour) or `"add"` (see "Modes"); any other value → `400 invalid_request`.

`suggestTitle` is optional, boolean, default `false` (S16: loose images have no folder name, so the AI suggests the project title). Anything that is not a boolean → `400 invalid_request`; `true` together with `mode: "add"` → `400 invalid_request` (a title is an output of the create-mode editorial step; add mode has none). `suggestTitle: false` with `add` is accepted (it is the default). See "Suggested title" below.

- `projectId`: positive integer (number or numeric string).
- `fileStems`: 1–100 unique stems without extension, `[A-Za-z0-9_-]{1,120}`, in upload order.
- Caller must be the project owner or an `admin` (`userData.role`); otherwise `403 forbidden`.
- Before anything is enqueued the entry checks the worker configuration (`ANTHROPIC_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, a 64-hex worker secret, https `SUPABASE_URL`); if something is missing/malformed it answers `503 analysis_not_ready` and **creates no job** (the missing variable name is logged, never returned).
- If the project already has a `queued`/`running` job for the same stems, mode **and `suggestTitle`**, that job is returned (`reused: true`, not counted by the quota). Every accepted call, reused or new, re-wakes the worker, so calling the entry again recovers a lost wake.
- Different stems, mode or `suggestTitle` while a job is active → `409 conflict` (the client keeps `suggestTitle` constant for the same set of images, so a mismatch means two different requests racing), **unless that job is stale** (no `updated_at` change for 4 min and its lease expired over 1 min ago): the stale job is failed with `lease_expired` and the new job is enqueued.
- Quota: non-admin requesters get at most `PROJECT_PHOTO_ANALYSIS_DAILY_LIMIT` (default 10) new jobs per rolling 24 h (counted by `requested_by`, enforced inside the start RPC); admins are exempt. Beyond it → `429 quota_exceeded`.
- Resume: a new job for the same project with the **same stems, batch size and mode** as a job that failed in the last 24 h (any code but `project_changed`) starts from that job's completed batches / tags (`resumedBatches` in the response, `progress.batchesDone` already set). Nothing is analysed twice. `suggestTitle` is **not** part of the resume key: if it differs from the failed job's, the photo batches and tags are still carried but the editorial output (`descripcion`, `heroica`, `titulo`) is dropped, so the (single, cheap) editorial step runs again with the matching prompt; with the same flag the editorial output, including the title, is kept.

Response `200`:

```json
{ "jobId": "uuid", "projectId": "123", "status": "queued", "total": 2, "updatedAt": "…", "mode": "create", "reused": false, "resumedBatches": 0 }
```

Errors share the publication-generation body `{ code, message, retryable }` (Spanish `message`): `invalid_request` 400, `unauthorized` 401, `forbidden` 403, `conflict` 409, `invalid_project` 422 (project without owner, or `mode: "add"` on a project whose `photo_storage` is not `'storage'`; message "Este proyecto no admite el análisis de fotografías."), `too_many_photos` 422 (add mode, project would exceed 100 photos; message "Un proyecto admite como máximo 100 fotografías. Elimina alguna antes de añadir más.", not retryable), `quota_exceeded` 429 (not retryable until the window frees), `not_ready` 503, `analysis_not_ready` 503 (retryable), `internal_error` 500. The existence of the images is not checked at start; a missing file fails the job with `image_unavailable`.

Supabase JS: `supabase.functions.invoke("analyze-project-photos", { body: { projectId, fileStems, mode, suggestTitle } })` (`mode` omitted for create; `suggestTitle` omitted or `false` for a folder drop).

### Suggested title (S16, create mode)

With `suggestTitle: true` the **same** editorial call that writes the description and picks the heroica also returns a project title (no extra provider call, same retries). The request is the plain editorial request plus a `titulo` field in the prompt and the JSON schema; with `false` the request is byte-for-byte the previous one and `result` has no `titulo` key. The flag is stored in the job (`project_photo_analysis_jobs.suggest_title boolean not null default false`, **not** browser-readable: it has no column grant), returned to the worker by `claim` (`suggestTitle`), so retries, lease takeovers and resume keep it.

The model is asked for a Spanish title, at most 80 characters, no quotes, no trailing period, descriptive of the architecture, without invented proper names or places unless visible. The worker then cleans it (collapses whitespace, strips surrounding quotes and trailing periods) and validates it: non-empty and ≤ 80 characters (never truncated). **An invalid title never fails the job**: `titulo` is just omitted from `result` (the frontend falls back to an empty, editable title) while the description, tags, heroica and rows are written as usual. `project_photo_analysis_complete` additionally rejects (`invalid_response`) a `titulo` that is present on a job without `suggest_title`, is not a string, has leading/trailing blanks or is not 1–80 characters. The title is not written to `projects.title` (as for the description, the dashboard prefills the form from `result`).

## Poll the job

Read the row with the user's client (RLS: owner, requester or admin; nobody can insert/update). **Column grants are explicit: `select("*")` is rejected, list the columns.**

```ts
supabase.from("project_photo_analysis_jobs")
  .select("id, project_id, status, progress, result, error_code, error, files, storage_base_path, completed_at, mode")
  .eq("id", jobId).single();
```

Poll about every 3 s until `status` is `succeeded` or `failed`. A 100-photo job is 13 batch calls, run 4 at a time (4 steps), plus tags/description (S17; see "Parallel batches").

**Stalled jobs.** `updated_at` changes on every claim, checkpoint and failure. A healthy step is under ~2 min and a retry backoff at most 60 s, so a `queued`/`running` job whose `updated_at` has not changed for **3 minutes** has lost its wake or its worker. The dashboard then shows an error ("Reintentar análisis") that calls the entry again (same stems → the same job is re-woken; see "Start the job"). The client constant is `ANALYSIS_STALL_TIMEOUT_MS` (`projectPhotoAnalysis.ts`).

| `status` | Meaning |
|---|---|
| `queued` | Waiting for a worker |
| `running` | Being processed (a step may be between workers) |
| `succeeded` | `result` is set and the `project_photos` rows exist |
| `failed` | `error_code` and a Spanish `error` message are set; `result` is null |

`progress`: `{ "phase": "queued|photos|tags|description|saving|done", "total": 11, "processed": 8, "batchesTotal": 2, "batchesDone": 1 }`. `phase` is the step being processed or pending next. `batchesDone` / `processed` count the batches / photos already analysed (with parallel batches they advance by several batches per update). In add mode the phases are only `queued`, `photos`, `saving`, `done`. The dashboard's time-remaining estimate for the `photos` phase (`createAnalysisEtaEstimator`, `progressEstimate.ts`) works by **steps**, not by batch: every poll where `batchesDone` grows counts as one completed step, the batches per step are the largest jump seen (the parallelism), and remaining = ceil(batches left / batches per step) × average step duration (minus the part of the current step already elapsed); it stays hidden until the first step has completed. `mode` (`create` | `add`) is a client-readable column like the others (the polling columns are otherwise unchanged).

`error_code`:

| Code | Cause | Retried? |
|---|---|---|
| `provider_unavailable` | network error, timeout, provider 429 / 5xx / 529 (honours `retry-after`, backoff `15 s × attempt`, raised to retry-after, capped at 60 s) | up to 3 attempts per step |
| `provider_rejected` | provider 400 / 404 / 413 / 422 | no |
| `provider_auth` | provider 401 / 403 (key or permission problem) | no |
| `provider_refusal` | the model refused | no |
| `invalid_response` | unusable provider output | up to 3 attempts |
| `image_unavailable` | an image cannot be read (HTTP error, empty, not JPEG) | transient errors up to 3 attempts |
| `image_too_large` | an image is over 5 MB; the `error` message names the file (`La imagen {stem}.jpg supera…`) | no |
| `description_failed` | the editorial text never reached 250–400 words (3 tries, each with the previous word count as feedback) | see below |
| `project_changed`, `lease_expired`, `internal_error` | project deleted/transferred; a step exhausted its worker takeovers or the job was stale; unexpected | `internal_error` up to 3 attempts |

Client-visible `error` messages are fixed Spanish texts. The provider status, error type (`reason`) and a truncated provider message are written to the Edge Function logs (`console.error`, fields `httpStatus` and `reason`) and to the hidden `batch_state.diagnostic` of the failed job; the browser cannot read them (column grants). To retry a failed job call the entry again: a new job is created, **resuming from the completed batches** of the failed one when the stems are the same; rows already written are upserted, never duplicated.

Description retries: when the text is outside 250–400 words the step checkpoints the word count and the previous text and the next attempt re-prompts with that correction (`correccion`, `descripcion_anterior`); after 3 tries the job fails with `description_failed`.

## Result shape (`job.result`)

```json
{
  "descripcion": "Texto editorial en español, 250-400 palabras…",
  "titulo": "Vivienda de hormigón con patio central",
  "tags": ["vivienda", "hormigón", "… 8 to 15, deduplicated"],
  "heroica": "123-4567-004.jpg",
  "model": "claude-sonnet-5-5",
  "batchModel": "claude-haiku-5-5",
  "foto_tags": [
    {
      "filename": "123-4567-001.jpg",
      "rating": "heroica | principal | apoyo",
      "supabase_url": "https://<project>.supabase.co/storage/v1/object/public/user-media/<ownerUid>/proyectos/123/baja/123-4567-001.jpg",
      "descripcion_corta": "…",
      "iluminacion": ["luz natural"],
      "tipo_plano": ["frontal"],
      "atmosfera_mood": ["serena"],
      "materiales_visibles": ["hormigón"],
      "elementos_arquitectonicos": ["fachada"]
    }
  ]
}
```

`model` is the job's main model (editorial description, heroica, title, tag consolidation); `batchModel` (S17, **additive**: results written before it do not have it, and the browser/SQL ignore it) is the model of the per-photo batch calls (the main model when the batch-model fallback happened). `titulo` is present **only** when the job was started with `suggestTitle: true` and the model's title passed validation (see "Suggested title"); otherwise the key does not exist. `foto_tags` has one entry per requested stem, in request order, with the same fields as the `FotoTag` of the old NAS flow (+ `supabase_url`). Guarantees: exactly one `heroica`; `principal` count = clamp(round(20 % of photos), 3, 8), reduced to `photos − 1` for projects under 4 photos; the rest `apoyo`; `descripcion` has 250–400 words (otherwise the job fails with `description_failed`, never `succeeded` with an empty text); `iluminacion`, `tipo_plano` and `atmosfera_mood` only contain canonical values (others are dropped).

### Add-mode result

```json
{
  "mode": "add",
  "batchModel": "claude-haiku-5-5",
  "foto_tags": [
    { "filename": "123-4567-011.jpg", "rating": "principal | apoyo", "supabase_url": "https://…/baja/123-4567-011.jpg",
      "descripcion_corta": "…", "iluminacion": [], "tipo_plano": [], "atmosfera_mood": [], "materiales_visibles": [], "elementos_arquitectonicos": [] }
  ]
}
```

Same per-photo shape as create; one entry per added stem in request order; no `descripcion`, `tags`, `heroica` or `model`; `batchModel` is additive (S17). `project_photo_analysis_complete` in add mode requires `mode = 'add'`, exactly the added stems, ratings only `principal`/`apoyo` and a non-empty `descripcion_corta`; it does **not** require a heroica. Create mode keeps every previous validation (exactly one `heroica`, description, tags).

## Rows written on success

The same transaction that sets `status = 'succeeded'` upserts one `project_photos` row per photo (in add mode: only the added photos): `project_id`, `filename` (`{stem}.jpg`), `description` = `descripcion_corta`, the five tag arrays, `rating` (`heroica` 10, `principal` 7, `apoyo` null), `storage_base_path`, `supabase_url` (public URL of `baja`). `tags` is not written (as in the NAS flow). Conflict target `(project_id, storage_base_path, filename)` (partial unique index) makes retries idempotent. `project_photos.project_id` has an index and the existing FK `project_photos_project_id_fkey` (ON DELETE CASCADE). In add mode an existing `heroica` row keeps its rating if its stem is re-analysed. The project's description/tags/title are **not** touched (in either mode): the dashboard prefills the form from `result`. Deleting the project (S11) cascades to its jobs and its `project_photos` rows; the client only deletes the Storage objects.

**Interrupted drafts.** If the tab is closed or reloaded after the upload, the draft stays in the database with an empty form, although its job may have succeeded (nothing cleans it up: the discard only runs from the drawer). When such a project is opened for editing (`isUnappliedAiDraft`: `photo_storage = 'storage'`, state `draft`, no description, keywords or publication images), `useProjectDrawer` reads the latest succeeded `create` job (`fetchLatestCreateAnalysisResult`) and fills the form with `buildRecoveredFields` (same rules as creation; the title only if empty), showing the `projects.multimedia.recovered` notice. Nothing is written until the user saves; closing the drawer never deletes the project. A job still running when the draft is reopened is not followed: reopen it once it finishes. Year and web come from the original files' EXIF and cannot be recovered.

## How it works

1. Entry validates JWT through Auth `/user`, checks the worker configuration, then `project_photo_analysis_start` (service-only RPC) checks owner/admin (and, for `add`, `photo_storage` and the 100-photo total), locks the project, applies stale replacement, quota and resume, and inserts the job (`storage_base_path` from the owner uid). `waitUntil` wakes the worker (also for reused jobs).
2. Worker (`X-Project-Photo-Worker-Secret`) claims one step with a 180 s lease and runs it, checkpoints, and re-wakes itself while work remains (≤ 3 steps per invocation, new claims only in the first 10 s, see "Time budget"):
   - Add mode runs only **photos** (parallel batches, batch model) and **saving** (`nextStep` returns `complete` right after the last batch; `buildAddResult`). The claim carries `mode`; a claim without it (rows claimed before the migration) is treated as `create`.
   - **photos**: one step analyses up to `PROJECT_PHOTO_ANALYSIS_PARALLEL_BATCHES` (default 4) batches **concurrently** (see "Parallel batches"); images are downloaded with a hard cap (see below); batches of `PROJECT_PHOTO_ANALYSIS_BATCH_SIZE` (default 8) `baja` images, ported `GEMINI_GLOBAL_PROMPT` → per photo `descripcion_corta`, canonical tag arrays and a `puntuacion` 1–10, plus candidate project tags. These calls use `PROJECT_PHOTO_ANALYSIS_BATCH_MODEL` (default `claude-haiku-5-5`).
   - **tags** (main model when it needs a call): candidates are deduplicated (case/accent-insensitive); if 8–15 remain they are used as is, otherwise Claude consolidates them (text only). Final set capped at 15 and topped up to 8 from the candidates.
   - **description** (main model): ported `CLAUDE_EDITORIAL_PROMPT` with the 10 best-scored photos; Claude also picks the single `heroica` among them and, when the job has `suggestTitle`, a project title (`EDITORIAL_TITLE_PROMPT` / `EDITORIAL_TITLE_SCHEMA`).
   - **saving**: ratings assigned in code (heroica, then principales by score, rest apoyo) and `project_photo_analysis_complete` writes rows + result atomically.
3. Image download is capped at 5 MB per image (and bounded per step, see "Parallel batches"): `Content-Length` is checked before reading and, when absent or wrong, the stream is aborted as soon as it passes the cap. An oversized image fails the job with `image_too_large` naming the file. Nothing larger than the cap is ever buffered.
4. A crashed worker leaves an expired lease; the next claim retakes the step (max 3 takeovers per step, then `lease_expired`).

## Parallel batches and models (S17)

**Parallel batches.** A claimed `photos` step takes the next pending batches, up to `PROJECT_PHOTO_ANALYSIS_PARALLEL_BATCHES` (1–6, default 4), and runs their provider calls concurrently (`Promise.allSettled`). Results are merged **in batch order** (whichever call finishes first) into one checkpoint. 13 batches (100 photos) with parallelism 4 are 4 steps (4 + 4 + 4 + 1) instead of 13. Applies to create and add mode alike. Retry/backoff/quota rules are the T9 ones, applied per step:

- A batch is done when all its photos are in the checkpointed `photos`; `nextBatch` still mirrors the contiguous done prefix, and `progress.batchesDone` / `processed` count every done batch. Nothing is analysed twice, also with states written by the sequential worker (same shape, no migration).
- **Some batches fail, others succeed:** the successful batches are always checkpointed first.
  - *Only retryable failures* (429, 5xx/529, network, transient image errors): the failed batches stay pending and the next step runs them again (together with the following batches). The worker waits the usual backoff before waking itself: 15 s, raised to the **largest** provider `retry-after` of the failed batches, max 60 s (`retryDelaySeconds(1, maxRetryAfter)`; in-process wake: a concurrent wake could retry earlier, and a repeated failure then goes through the normal path below).
  - *At least one permanent failure* (400/401/403/404/413/422, `image_too_large`, refusal; also when other failed batches are retryable): the job is failed promptly, it is not retried. The step checkpoints the successful batches **together with a `permanentFailure` marker** in `batch_state` (`{ jobId, code, userMessage?, diagnostic? }`) and returns no retry delay. The checkpoint RPC releases the lease, so the same lease cannot be used for a `fail` call afterwards (and no migration may change that); instead the very next claim of this job (`continue`, no delay, normally in the same worker invocation, otherwise by the immediate re-wake) reads the marker and fails the job with its error code and message **before any provider or image call**, through the usual `fail` path (permanent: `batch_state` is kept, plus the hidden diagnostic). A resumed job copies the completed batches but has another id, so it ignores the old marker and retries the failed batches.
  - Each partial step logs `project_photo_analysis_partial_batches` (`failedBatches`, `retryDelaySeconds`, `failsJob`).
- **No batch succeeded:** the step fails with one representative error (a permanent one first, otherwise the one with the longest `retry-after`): the SQL attempt counting (3 per step), backoff, retry-after and permanent-failure handling are unchanged. The step attempt counter restarts at every checkpoint that made progress.
- **A failed image aborts its batch.** Each batch has its own `AbortController`: the first image of a batch that fails cancels the sibling downloads of that batch (their `fetch` and body reads are aborted, queued ones do not start) and the limiter slots are freed. The batch's raw-byte accounting is closed when the batch ends: a sibling that still delivers bytes afterwards adds nothing to the step's `MAX_STEP_IMAGE_BYTES` budget, so a failed batch never leaves the budget inflated (which would defer healthy batches).
- **Image downloads of the whole step** share one pool of `IMAGE_DOWNLOAD_CONCURRENCY` = 8 concurrent downloads (never 32 at once), the 5 MB per-image cap (R1-002), a 20 s per-image timeout and a 30 s deadline for all the images of the step (`IMAGE_PHASE_TIMEOUT_MS`). The raw bytes held by one step are limited to `MAX_STEP_IMAGE_BYTES` = 40 MB: a batch that would exceed it (only possible with unusually large images) is **deferred** to the next step, not failed; the first batch of a step is exempt, so a single batch behaves as before.

**Models.** Per-photo batch calls use `PROJECT_PHOTO_ANALYSIS_BATCH_MODEL` (default `claude-haiku-5-5`). Tag consolidation (only when the candidates are not already 8–15), the editorial description + heroica and the AI title use the main model (`GENERATION_MODEL`, default `claude-sonnet-5-5`, stored in the job as `requested_model`). Both ids are validated like `GENERATION_MODEL` (`claude-*` charset); an invalid batch model fails closed (`503 analysis_not_ready` at the entry, no job; `not_ready` at the worker). The batch model is **not** stored in the job: it is read from the worker's environment at each step. `job.result` records `model` (main, unchanged) and `batchModel` (the model reported by the provider for the batch calls). The result shape change is additive.

**Batch model fallback.** If a batch call on the batch model is rejected by the provider with **400, 404 or 422** (`provider_rejected`: e.g. `output_config.effort` or the `json_schema` format not supported by that model, unknown model id), that same batch is retried **once, immediately, with the main model** (same images and prompt, no extra step). The worker logs `console.warn` `project_photo_analysis_batch_model_fallback` (`jobId`, `batch`, `batchModel`, `fallbackModel`, `httpStatus`, `reason`; no key, no provider message), and the other batches of the step that have not called the provider yet use the main model directly (batches already in flight each retry once on their own). The fallback is remembered: the step checkpoints `batch_state.batchModelFallback = true`, so every later step of the job (and a resume that carries that state) goes straight to the main model, and `result.batchModel` reports the main model (what the provider answered for the fallback calls; batches analysed before the fallback by the batch model are not listed separately). **No fallback** for 401/403 (`provider_auth`: the key/permission would fail on every model), 413, `image_too_large` or image errors, 429/5xx (normal retry rules) or when the batch model already equals the main model. If the main model rejects the request too, the usual permanent-failure path applies. The fallback is only persisted by a step that checkpoints; if no batch of the step succeeds, nothing is saved and the next attempt tries the batch model again (one more rejected call).

## Time budget

One worker invocation must finish inside the Edge wall clock (150 s). The slowest step is a vision step: the image download phase of the whole step (≤ `IMAGE_PHASE_TIMEOUT_MS` = 30 s, covers the bodies) + the provider calls. Parallel batch calls overlap, so the step lasts about as long as the **slowest** batch, and each call keeps its own `VISION_TIMEOUT_MS` = 90 s; the text-only tags step (45 s) fits inside the same bound. A **new claim only starts while elapsed time is below `NEW_CLAIM_BUDGET_MS` = 150 − 30 − 90 − 20 (RPC/base64 margin) = 10 s** (was 20 s before S17, when the fetch phase was 20 s); the first claim of an invocation always runs, and the worker re-wakes itself while work remains. The lease (180 s) exceeds the worst step (120 s plus RPCs). These constants live in `_shared/project-photo-analysis.ts`; changing a timeout requires keeping `budget + image phase + vision + margin = 150 s`.

Deviation from the Synology analyzer (fixes listed in S7): the rating is decided over the whole project instead of per batch (exactly one heroica), tags are capped, and a failed description fails the job.

## Environment variables (Edge Function secrets)

| Variable | Use |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` | Provided by Supabase |
| `ANTHROPIC_API_KEY` | Worker (same secret as publication generation) |
| `GENERATION_MODEL` | Shared with publication generation; default `claude-sonnet-5-5`; only `claude-*` accepted. Main model: tags consolidation, description, heroica, title |
| `PROJECT_PHOTO_ANALYSIS_WORKER_SECRET` | 64 hex chars; falls back to `PUBLICATION_GENERATION_WORKER_SECRET` when unset |
| `PROJECT_PHOTO_ANALYSIS_BATCH_SIZE` | Optional, 1–12, default 8 |
| `PROJECT_PHOTO_ANALYSIS_PARALLEL_BATCHES` | Optional (S17), integer 1–6, default 4: batches analysed concurrently per step; invalid values use the default. More parallelism raises the request rate against the Anthropic quota (429s are retried as usual) and the memory per step; use 1 to restore the sequential behaviour |
| `PROJECT_PHOTO_ANALYSIS_BATCH_MODEL` | Optional (S17), default `claude-haiku-5-5`; only `claude-*` ids are accepted (otherwise `analysis_not_ready`). Model of the per-photo batch calls (falls back to the main model for the job if the provider rejects the request, see "Models"); set it to the main model to disable the fast model |
| `PROJECT_PHOTO_ANALYSIS_DAILY_LIMIT` | Optional, integer 1–10000, default 10: analysis starts per user per rolling 24 h (admins exempt) |
| `PROJECT_PHOTO_ANALYSIS_IMAGE_SOURCE` | Optional: `base64` (default, the worker downloads the public `baja` URL) or `url` (Anthropic fetches the public URL) |

## Deployment notes (not done here)

- Apply the migrations in order (`20261214170429` and `20261214174739` are already applied in production; apply `20261214191448_project_photo_storage_none.sql` next), then deploy both functions. `start()` is recreated each time with a trailing defaulted parameter (`p_mode text default 'create'`, then `p_suggest_title boolean default false`, the previous overload being dropped so PostgREST resolves one function); the entry only sends `p_mode` for `add` and `p_suggest_title` for `true`, so plain create calls also work against an older database.
- Deploy order: migration → functions → frontend (the frontend inserts `photo_storage = 'none'` and sends `suggestTitle`; without the migration the first fails the check constraint and the second a missing RPC parameter). The worker must be deployed with `verify_jwt = false` (it authenticates with the secret header, no JWT); the entry validates the user itself, so it should use `verify_jwt = false` too, like `generate-project`. Both entries are in `supabase/config.toml`.
- No scheduler is enabled. To recover jobs when no browser/wake is present (crashed worker, retry backoff after a lost wake), call the worker every minute with the secret header, as for the publication worker.
- The entry refuses to enqueue (`503 analysis_not_ready`) unless `ANTHROPIC_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, a 64-hex worker secret and an https `SUPABASE_URL` are set: provision them **before** exposing the feature.
- Edge wall-clock: a step can take up to ~120 s (see "Time budget"); the plan's function timeout must be at least 150 s.
- S17 needs **no migration** and no new secret: both new variables have defaults (4 parallel batches, `claude-haiku-5-5`). Deploy the two functions together; the frontend is unaffected (`batchModel` is an additive result key). Jobs in flight keep working: the checkpoint shape is unchanged. `output_config.effort` is sent to the batch model as before; if the provider rejects the request for the batch model (400/404/422) the batch falls back to the main model (see "Models"), so the job keeps working at the main model's speed and cost; set `PROJECT_PHOTO_ANALYSIS_BATCH_MODEL` to the main model to stop trying the fast one, and look for `project_photo_analysis_batch_model_fallback` in the function logs.
