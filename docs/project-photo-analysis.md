# Project photo analysis (multimedia pipeline, S4 / S7 / S10)

Server-side Anthropic vision analysis of the `baja` images of a project created from the browser pipeline (spec: `odd/tasks/multimedia-project-pipeline.md`). It replaces Gemini + Claude of `synology/photo_processor/ai_analyzer.py` and follows the publication-generation pattern: durable job row, service-only RPCs, worker with leases, wake via `waitUntil`.

| Piece | Path |
|---|---|
| Migration | `supabase/migrations/20261214100000_project_photo_analysis.sql` |
| Entry function | `supabase/functions/analyze-project-photos` |
| Worker function | `supabase/functions/process-project-photo-analysis` |
| Shared | `supabase/functions/_shared/project-photo-analysis{,-prompts,-store}.ts` (reuses `anthropic-messages.ts`, `publication-generation-*`) |

Nothing is deployed or applied by this change.

## Storage contract (S4, S10)

Files live in the public `user-media` bucket at `{ownerUid}/proyectos/{projectId}/{alta|baja|baja_ma|min}/{fileStem}.jpg`. `ownerUid` is always the **project owner** (`projects.user`), also when an admin acts on their behalf. The browser uploads first, then starts the analysis; the worker reads `…/baja/{fileStem}.jpg`. `project_photos.storage_base_path` = `{ownerUid}/proyectos/{projectId}`.

## Start the job

`POST /functions/v1/analyze-project-photos` with the user's `Authorization: Bearer <access token>`:

```json
{ "projectId": 123, "fileStems": ["123-4567-001", "123-4567-002"] }
```

- `projectId`: positive integer (number or numeric string).
- `fileStems`: 1–100 unique stems without extension, `[A-Za-z0-9_-]{1,120}`, in upload order.
- Caller must be the project owner or an `admin` (`userData.role`); otherwise `403 forbidden`.
- If the project already has a `queued`/`running` job for the same stems, that job is returned (`reused: true`); different stems → `409 conflict`.

Response `200`:

```json
{ "jobId": "uuid", "projectId": "123", "status": "queued", "total": 2, "updatedAt": "…", "reused": false }
```

Errors share the publication-generation body `{ code, message, retryable }`: `invalid_request` 400, `unauthorized` 401, `forbidden` 403, `conflict` 409, `invalid_project` 422 (project without owner), `not_ready` 503 (missing env), `internal_error` 500. The existence of the images is not checked at start; a missing file fails the job with `image_unavailable`.

Supabase JS: `supabase.functions.invoke("analyze-project-photos", { body: { projectId, fileStems } })`.

## Poll the job

Read the row with the user's client (RLS: owner, requester or admin; nobody can insert/update). **Column grants are explicit: `select("*")` is rejected, list the columns.**

```ts
supabase.from("project_photo_analysis_jobs")
  .select("id, project_id, status, progress, result, error_code, error, files, storage_base_path, completed_at")
  .eq("id", jobId).single();
```

Poll about every 3 s until `status` is `succeeded` or `failed`. A 100-photo job takes roughly 13 batch calls plus tags/description (a few minutes).

| `status` | Meaning |
|---|---|
| `queued` | Waiting for a worker |
| `running` | Being processed (a step may be between workers) |
| `succeeded` | `result` is set and the `project_photos` rows exist |
| `failed` | `error_code` and a Spanish `error` message are set; `result` is null |

`progress`: `{ "phase": "queued|photos|tags|description|saving|done", "total": 11, "processed": 8, "batchesTotal": 2, "batchesDone": 1 }`. `phase` is the step being processed or pending next.

`error_code`: `provider_unavailable`, `provider_refusal`, `invalid_response`, `image_unavailable`, `description_failed`, `project_changed`, `lease_expired`, `internal_error`. Each step is retried up to 3 times (backoff) before the job fails. To retry a failed job call the entry again (a new job is created; rows already written are upserted, never duplicated).

## Result shape (`job.result`)

```json
{
  "descripcion": "Texto editorial en español, 250-400 palabras…",
  "tags": ["vivienda", "hormigón", "… 8 to 15, deduplicated"],
  "heroica": "123-4567-004.jpg",
  "model": "claude-sonnet-5-5",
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

`foto_tags` has one entry per requested stem, in request order, with the same fields as the `FotoTag` of the old NAS flow (+ `supabase_url`). Guarantees: exactly one `heroica`; `principal` count = clamp(round(20 % of photos), 3, 8), reduced to `photos − 1` for projects under 4 photos; the rest `apoyo`; `descripcion` has 250–400 words (otherwise the job fails with `description_failed`, never `succeeded` with an empty text); `iluminacion`, `tipo_plano` and `atmosfera_mood` only contain canonical values (others are dropped).

## Rows written on success

The same transaction that sets `status = 'succeeded'` upserts one `project_photos` row per photo: `project_id`, `filename` (`{stem}.jpg`), `description` = `descripcion_corta`, the five tag arrays, `rating` (`heroica` 10, `principal` 7, `apoyo` null), `storage_base_path`, `supabase_url` (public URL of `baja`). `tags` is not written (as in the NAS flow). Conflict target `(project_id, storage_base_path, filename)` (partial unique index) makes retries idempotent. `project_photos.project_id` has an index and the existing FK `project_photos_project_id_fkey` (ON DELETE CASCADE). The project's description/tags/title are **not** touched: the dashboard prefills the form from `result`. Deleting the project (S11) cascades to its jobs and its `project_photos` rows; the client only deletes the Storage objects.

## How it works

1. Entry validates JWT through Auth `/user`, then `project_photo_analysis_start` (service-only RPC) checks owner/admin, locks the project and inserts the job (`storage_base_path` from the owner uid). `waitUntil` wakes the worker.
2. Worker (`X-Project-Photo-Worker-Secret`) claims one step with a 180 s lease and runs it, checkpoints, and re-wakes itself while work remains (≤ 3 steps per invocation, new claims only in the first 25 s):
   - **photos**: batches of `PROJECT_PHOTO_ANALYSIS_BATCH_SIZE` (default 8) `baja` images, ported `GEMINI_GLOBAL_PROMPT` → per photo `descripcion_corta`, canonical tag arrays and a `puntuacion` 1–10, plus candidate project tags.
   - **tags**: candidates are deduplicated (case/accent-insensitive); if 8–15 remain they are used as is, otherwise Claude consolidates them (text only). Final set capped at 15 and topped up to 8 from the candidates.
   - **description**: ported `CLAUDE_EDITORIAL_PROMPT` with the 10 best-scored photos; Claude also picks the single `heroica` among them.
   - **saving**: ratings assigned in code (heroica, then principales by score, rest apoyo) and `project_photo_analysis_complete` writes rows + result atomically.
3. A crashed worker leaves an expired lease; the next claim retakes the step (max 3 takeovers per step, then `lease_expired`).

Deviation from the Synology analyzer (fixes listed in S7): the rating is decided over the whole project instead of per batch (exactly one heroica), tags are capped, and a failed description fails the job.

## Environment variables (Edge Function secrets)

| Variable | Use |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` | Provided by Supabase |
| `ANTHROPIC_API_KEY` | Worker (same secret as publication generation) |
| `GENERATION_MODEL` | Shared with publication generation; default `claude-sonnet-5-5`; only `claude-*` accepted |
| `PROJECT_PHOTO_ANALYSIS_WORKER_SECRET` | 64 hex chars; falls back to `PUBLICATION_GENERATION_WORKER_SECRET` when unset |
| `PROJECT_PHOTO_ANALYSIS_BATCH_SIZE` | Optional, 1–12, default 8 |
| `PROJECT_PHOTO_ANALYSIS_IMAGE_SOURCE` | Optional: `base64` (default, the worker downloads the public `baja` URL) or `url` (Anthropic fetches the public URL) |

## Deployment notes (not done here)

- Apply the migration, then deploy both functions. The worker must be deployed with `verify_jwt = false` (it authenticates with the secret header, no JWT); the entry validates the user itself, so it should use `verify_jwt = false` too, like `generate-project`. Both entries are in `supabase/config.toml`.
- No scheduler is enabled. To recover jobs when no browser/wake is present (crashed worker, retry backoff after a lost wake), call the worker every minute with the secret header, as for the publication worker.
- Edge wall-clock: one step can take up to ~100 s of provider time; the plan's function timeout must be above that.
