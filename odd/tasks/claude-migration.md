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
- T1 [S1-S6] Shared Anthropic Messages client + generation worker/entry migration — inline — commit: 82d955e
- T2 [S1-S4, S6] Iteration migration (iterate-publication) — inline — commit: 82d955e
- T3 [S3] Docs (docs/publication-generation.md, docs/publication-iteration.md) — inline — commit: 82d955e
- T4 [S1-S6] Verification: type check + scripted fake-provider run (scratch, not committed) + independent verify (Risk item 5) — done
- T5 Deploy: configure ANTHROPIC_API_KEY / GENERATION_MODEL in Supabase and deploy generate-project, process-publication-generation, iterate-publication together — done: deployed (L6-L7, L9), real smoke test passed (L10)

## Log
- L1: "el cambio es que ahora mismo se está usando openai (chat gpt y creo que es el modelo gpt 6 luna) y quiero cambiar a modelos de anthropic (me interesa probar sonnet 5.5 u opus 5.5), investiga como hacer los cambios (creo que hay que mirar las edge functions de supabase) y elabora un plan de acción para hacer la migración a los modelos de claude"
- L2: Decisions: Sonnet 5.5; solo Claude; mantener prompts actuales. User: "Sí, implementa" (code + docs on a new branch, no deploy).
- L3: Evidence: DB requested_model = gpt-6-luna (41 jobs); readiness heartbeat gpt-6-luna; retryable jobs: 1 failed + 2 partial. anthropic-version 2026-10-21 (rejects temperature/top_p/top_k).
- L4: T1-T3 in 82d955e (484 authored lines incl. this document; single slice: one behavior). deno check of the 6 touched entry/shared modules: OK. Scratch fake-provider check vs base copy (/tmp, not committed): 51 PASS / 0 FAIL (S1-S6, incl. prompt byte-identity and old gpt-6-luna claim -> claude-sonnet-5-5).
- L5: Independent verify (gentle-ai-verify): S1-S6 PASS, docs drift only. Native review lineage review-83a28e2e0d58625b approved (risk/resilience/reliability) with 3 advisory findings: final diagnostic sanitize in generateText, no committed tests (project convention: no test suite), rollback is fix-forward. Follow-up commit fixes sanitize, stale OpenAI docs/README and documents the rollback; check rerun 51/0.
- L6: User: "ya he añadido el nuevo secreto con la api key de claude" + "Sí, despliega en producción". Pre-deploy drift check: deployed worker shared files matched older repo commits (8d46042, 5bf7300), no out-of-repo hotfix. Deployed from 9bd14be via Supabase MCP: generate-project v11, process-publication-generation v14, iterate-publication v53 (verify_jwt false); deployed files byte-match the branch.
- L7: Post-deploy: publication_generation_readiness heartbeat 2026-12-02 19:31:00Z model claude-sonnet-5-5 / publication-es-v2 (worker started with ANTHROPIC_API_KEY present). No queued/running jobs. Pending: real smoke test by the user (generate + iterate), then remove OPENAI_* secrets and merge the branch.
- L8: User: "no funciona, al crear publicaciones seleccionando un prompt en ambas me ha dado error". Reproduced from DB: job d676d7dc (claude-sonnet-5-5, 2 slots) failed 3/3 attempts per slot with invalid_response/hashtags_not_allowed (HTTP 200, ~3 s, ~80 words): Claude appends hashtags and the parser rejects any '#'. Fix (no prompt change, S4 kept): strip the model's trailing hashtag run and unmark inline #word; deterministic credits/keyword hashtags unchanged. RED observed in scratch check, then 55/0 PASS; deno check OK.
- L9: Commit 450ba2e redeployed with user approval ("Sí, despliega la corrección"): generate-project v12, process-publication-generation v15, iterate-publication v54; deployed files byte-match the branch. Pending: user retest.
- L10: User: "Ya he creado dos publicaciones y he hecho una iteración. Revisa los logs". DB: job e2162e87 succeeded 2/2 slots on first attempt, actual_model claude-sonnet-5-5, ~3 s each, 73 words, 2049 in / ~224 out tokens; previews 981/982 have no '#' in the body and end with credits/keyword hashtags (#arquitectura #test #mocklab #redes). Iteration on preview 982 succeeded with claude-sonnet-5-5 in 2.9 s (84 words, 930 in / 240 out tokens), 2 versions. Remaining user decisions: remove OPENAI_* secrets, push/PR/merge.
