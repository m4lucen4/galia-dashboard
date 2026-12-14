# Multimedia project pipeline (v1)

Replace the Synology-based "create project from multimedia" flow with a browser-side image pipeline + Anthropic analysis, open to every role.
Status: specification approved (L8); implementation in progress on branch `feat/multimedia-project-pipeline`.

## Specs

- **S1 — Any role.** "el usuario (ya sin discriminación con el rol fotógrafo, lo podrá hacer cualquiera), sube su carpeta de imágenes (independientemente de la calidad)". The "Crear desde multimedia" entry is available to every authenticated role; no `folder_nas` / `odoo_id` requirement.
- **S2 — Browser-generated versions.** "el sistema las optimiza creando las versiones de alta, baja y miniatura y marca de agua". Decided: generated in the browser ("Sí, en el navegador"). Four versions, same parameters as the Synology processor (`synology/photo_processor/config.json`): `alta` (full size, JPEG q95), `baja` (long edge 2080 px, JPEG q80), `baja_ma` (`baja` + watermark), `min` (long edge 200 px, JPEG q40). Accepted input: JPG, PNG, WebP; other files are reported and skipped.
- **S3 — Watermark text.** Line 1 `mocklab©`, line 2 `Ref: {file stem}` where the stem is the final file name (S4) without extension, e.g. `Ref: 412-1530-001`. Answer (L9): "Ref: nombre del fichero" (supersedes L4 "sin odoo_id dejamos solo mocklab", which was based on a wrong description of the Synology watermark).
- **S4 — Storage layout.** "Esto se guarda en storage de la misma manera que está ahora en el synology (nombre de carpeta con el id del proyecto si es posible y dentro 4 carpetas con las diferentes fotos)". Bucket: "creo que lo suyo es que esté en user-media aunque aparezcan en la biblioteca". Path: `{owner auth uid}/proyectos/{projectId}/{alta|baja|baja_ma|min}/{fileStem}.jpg`, with `fileStem` = `{projectId}-{odoo_id}-NNN` (`{projectId}-NNN` when the owner has no `odoo_id`), NNN zero-padded from 001 (answer L9: "{id}-{odoo}-NNN.jpg"). A draft project is created first to obtain `projectId` (Storage cannot rename folders).
- **S5 — Originals discarded.** "las originales se excluyen y no se guardan en ningún lado". Originals never leave the browser.
- **S6 — Image limit.** Max 100 images per folder. "el límite me parece bien pero hay que indicarlo en algún lado e incluso dar feedback si alguien se pasa". The drop zone shows the limit and accepted formats; a folder over the limit is rejected before any processing with a message stating how many images it contains.
- **S7 — AI analysis.** "la IA hará lo mismo que hace actualmente, analiza todas las fotos, mira los tags que tenga, etc... para conseguir una descripción de cada foto y una descripción general del proyecto, usaremos anthropic que ya está integrado (nos olvidamos de Gemini)". Same output contract as `ai_analyzer.py`: project tags, one heroica, principales, apoyo, per-photo `descripcion_corta` + `iluminacion` / `tipo_plano` / `atmosfera_mood` / `materiales_visibles` / `elementos_arquitectonicos` (canonical vocabularies), project editorial description in Spanish; title from folder name; year/web from EXIF (read in the browser before re-encoding). Runs server-side on the `baja` images, asynchronously (job + polling), following the publication-generation pattern. Fixes over the Synology version: exactly one heroica for the whole project, project tags capped, a failed description is reported as an error (never `ok` with an empty description).
- **S8 — Remove the NAS creation flow only.** "el flujo anterior a los fotógrafos lo eliminamos" → "Solo la creación". Existing NAS projects keep viewing/adding/deleting NAS photos (`NasFilesModal`, `add-photos`, `nasPaths`, `serve-photo` unchanged).
- **S10 — Admin on behalf of a user.** Answer: "Sí, con selector". An admin picks any user; the project and the Storage files belong to that user (`{target uid}/proyectos/...`, allowed by the admin `user-media` policy).
- **S11 — Cancel deletes everything.** Answer: "Borrar todo". Closing without saving after upload/analysis deletes the draft project, its `project_photos` rows and its Storage files.
- **S12 — Admin archive shows Storage photos.** Answer: "Sí, incluirlo". The admin Archive lists photos from NAS and from Storage.
- **S9 — Library protection.** Deleting from the Multimedia library a `proyectos/{projectId}` folder or file referenced by a project is blocked or warned (move is already blocked by `move-user-media`).

## Tasks

| ID | Specs | Route | Commit |
|---|---|---|---|
| T1 | S2, S3, S5, S6 | worker — browser pipeline module (decode, resize, watermark, EXIF, limits) | 891f7ba (build ok; not yet run in a browser) |
| T2 | S7 | worker — migration: analysis job table; `project_photos` support for Storage rows (Risk: item 1) | 9b4c8e8, 3ce838a (verified; native review approved; NOT applied) |
| T3 | S7 | worker — edge function `analyze-project-photos` (Anthropic vision, batching, single heroica) (Risk: item 2) | 9b4c8e8, 3ce838a (verified; native review approved; NOT deployed) |
| T4 | S1, S4, S6, S8 | worker — new upload modal, draft project, Storage upload, remove NAS creation flow, i18n es/en/cat | b9539ef (build ok; not run in a browser) |
| T5 | S7 | worker — job polling, form prefill, `image_data` preselection, `project_photos` rows | b9539ef (build ok; not run in a browser) |
| T6 | S9 | worker + parent — library delete guard (also `MediaGallerySelector`) | 2bfa853 (build ok; not run against live data) |
| T8 | S12 | worker — admin Archive includes Storage-backed `project_photos` | 9461527 (build ok; needs T2 migration before runtime) |
| T9 | S7 | worker — hardening from review advisories R4-001, R1-001, R1-002, R4-002, R4-003, R3-003 (Risk: item 2, item 4) | 5d9a8c4 (tsc/build/eslint ok; verification running) |
| T7 | all | inline — docs (`skills/synology.md`, new doc), build + lint, manual end-to-end check | — |

Verification: the repository has no test suite and AGENTS.md forbids creating test files; each task is verified with `pnpm build`, `pnpm lint` and a manual check described in its Log entry.

## Log

- **L1 (original request):** "necesito que revises todo el flujo de creación de un proyecto cuando se hace con contenido multimedia, creo recordar que ahora mismo está hecho solo para el rol fotógrafo y necesito que revises todo el flujo y lo que se hace en cada paso"
- **L2:** "Quiero rehacer el procedimiento ya que ahora mismo no es funcional y quiero sacarlo del synology"
- **L3:** "el cambio de la feature será radical, con dos versiones. La primera e inmediata y que vamos a desarrollar ahora: el usuario (ya sin discriminación con el rol fotógrafo, lo podrá hacer cualquiera), sube su carpeta de imágenes (independientemente de la calidad) y el sistema las optimiza creando las versiones de alta, baja y miniatura y marca de agua. Esto se guarda en storage de la misma manera que está ahora en el synology (nombre de carpeta con el id del proyecto si es posible y dentro 4 carpetas con las diferentes fotos), las originales se excluyen y no se guardan en ningún lado, como lo ves? sería la fase de carga de imágenes"
- **L4:** "sin odoo_id dejamos solo mocklab, creo que lo suyo es que esté en user-media aunque aparezcan en la biblioteca (tú que opinas?), el lfujo anterior a los fotógrafos lo eliminamos, el límite me parece bien pero hay que indicarlo en algún lado e incluso dar feedback si alguien se pasa"
- **L5 (answers):** processing → "Sí, en el navegador"; Synology removal → "Solo la creación"; AI in v1 → "Con IA".
- **L6:** "la IA hará lo mismo que hace actualmente, analiza todas las fotos, mira los tags que tenga, etc... para conseguir una descripción de cada foto y una descripción general del proyecto, usaremos anthropic que ya está integrado (nos olvidamos de Gemini), lo que necesitas saber entra en modo lectura en supabase"
- **L7 (Supabase read-only evidence, 2026-12-14):**
  - `project_photos`: 976 rows, all with `nas_base_path`; columns id, project_id (no FK, no index), filename, description, tags[], rating numeric, nas_base_path, supabase_url, 5 tag arrays, created_at. RLS: select/insert/delete for admin or project owner; update admin only.
  - `user-media`: public bucket, no size or MIME limit. RLS requires first path segment = `auth.uid()`; admins can manage all.
  - `userData.id` is bigint and never equals `uid`. All 2,943 `user-media` objects are prefixed by `uid`.
  - Roles: 33 customer, 10 photographer, 5 admin, 1 student.
  - Anthropic is already integrated server-side (`_shared/anthropic-messages.ts`, `claude-sonnet-5-5`, jobs pattern in `publication_generation`).
- **L8 (answers):** admin → "Sí, con selector"; cancel → "Borrar todo"; archive → "Sí, incluirlo".
- **L9 (answers, after correcting the watermark description):** file name → "{id}-{odoo}-NNN.jpg"; watermark line 2 → "Ref: nombre del fichero".
- **L10 (evidence):** T1 and T8 built with `pnpm build`; ESLint clean on their files. `pnpm lint` on the whole repo fails with 34 errors in unrelated files (e.g. `SitePageActions.ts`, `supabase/functions/_shared/social-*.ts`). T1 deviations: the sharpening is an approximation of PIL UnsharpMask with a 3x3 kernel; it never upscales; there is no ICC/DPI/EXIF on the outputs; metadata uses the field `year` (not `anio`). Slice boundary: about 600 lines after T1+T8; the delivery shape is decided when publishing.
- **L11 (evidence):** T6 builds. ESLint on its files only reports a pre-existing error (`MediaGallerySelector.tsx:94`, setState in effect). The guard ignores non-numeric folders under `proyectos/` (221 existing objects from the old enrichFotoTags flow).
- **L12 (evidence):** independent verification of T2/T3: PASS, no blocking issues. Fixed afterwards in 3ce838a: lock order in `complete`, a transient write failure no longer fails the job, and the docs on the live FK `project_photos_project_id_fkey` ON DELETE CASCADE. The native review (lineage review-f1a863b24dec59f0) was approved and closed with 8 non-blocking advisory findings (R1-001 no quota for paid starts, R1-002 image download without a size cap, R3-001/R3-002 refuted by live evidence: `nas_base_path` is nullable and the FK exists, R3-003 time budget, R4-001 jobs stuck when secrets or the wake are missing, R4-002 provider 4xx errors retried and diagnostic lost, R4-003 a final failure discards completed batches).
- **L13 (evidence):** T4/T5 in b9539ef: build ok, ESLint clean on its files. Deploy order: apply the migration BEFORE the frontend (`deleteProject` and the Archive read `project_photos.storage_base_path`; without the column every project deletion fails). Pending: manual end-to-end test in a browser.
- **L14 (answers):** fixes before deploy → "R4-001 trabajos atascados", "R1-001 cuota de análisis", "R1-002 + R4-002 robustez", "R4-003 + R3-003 reanudación"; deploy → "Sí, tras las correcciones". Quota chosen by the agent and reported to the user: 10 analyses per user per day, admins exempt, configurable via env.
- **L15 (evidence):** T4/T5 independent verification PASS with no blocking issues. Fixed: N1 (c2b21d4, deletion works without the migration), N3/N4 (9d6c47e, beforeunload warning while a draft exists; dropping without an owner is ignored). Native review of T4/T5 not started: preflight `invalid_request` (untracked inventory changed while T9 was writing); no lineage created. T9 committed in 5d9a8c4; its verification includes running the migration on a local Postgres 15.
