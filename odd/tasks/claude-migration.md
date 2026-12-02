# claude-migration
Migrate AI publication generation and iteration (Supabase Edge Functions) from OpenAI (`gpt-6-luna`) to Anthropic Claude.
Branch: feat/claude-generation-provider. Deployment and environment configuration are out of scope until the user authorizes them.

## Specs
- S1: "quiero cambiar a modelos de anthropic (me interesa probar sonnet 5.5 u opus 5.5)"
- S2: Model: "Sonnet 5.5 (recomendado)" -> `claude-sonnet-5-5` is the default model.
- S3: Transition: "No, solo Claude" -> OpenAI calls and `OPENAI_API_KEY` are removed from the generation and iteration code.
- S4: Prompts: "Mantener los actuales" -> the editorial prompts (publication-es-v2, v1 and the iteration prompt) stay byte-identical; no SQL migration.
- S5: Already-created jobs (3 retryable jobs stored with `gpt-6-luna`) must complete with the configured Claude model, never sending `gpt-6-luna` to Anthropic.
- S6: Existing guarantees stay: closed diagnostics accepted by the SQL `finish_with_diagnostics` allowlist, no raw provider bodies logged or persisted, the same validation rules (no markup, no `#` in generation, length bounds), the same failure codes.

## Tasks
- T1 [S1-S6] Shared Anthropic Messages client + generation worker/entry migration — inline — commit: pending
- T2 [S1-S4, S6] Iteration migration (iterate-publication) — inline — commit: pending
- T3 [S3] Docs (docs/publication-generation.md, docs/publication-iteration.md) — inline — commit: pending
- T4 [S1-S6] Verification: type check + scripted fake-provider run (scratch, not committed) + independent verify (Risk item 5) — pending
- T5 Deploy: configure ANTHROPIC_API_KEY / GENERATION_MODEL in Supabase and deploy generate-project, process-publication-generation, iterate-publication together — blocked: user authorization

## Log
- L1: "el cambio es que ahora mismo se está usando openai (chat gpt y creo que es el modelo gpt 6 luna) y quiero cambiar a modelos de anthropic (me interesa probar sonnet 5.5 u opus 5.5), investiga como hacer los cambios (creo que hay que mirar las edge functions de supabase) y elabora un plan de acción para hacer la migración a los modelos de claude"
- L2: Decisions: Sonnet 5.5; solo Claude; mantener prompts actuales. User: "Sí, implementa" (code + docs on a new branch, no deploy).
- L3: Evidence: DB requested_model = gpt-6-luna (41 jobs); readiness heartbeat gpt-6-luna; retryable jobs: 1 failed + 2 partial. anthropic-version 2026-10-21 (rejects temperature/top_p/top_k).
