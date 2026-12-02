// Anthropic Messages API client shared by publication generation and iteration.
// Callers own prompts, schemas and text validation; this module owns transport,
// response shape and the closed diagnostics accepted by the SQL allowlist.
import { sanitizeDiagnostic, type DiagnosticReason, type ProviderDiagnostic } from "./publication-generation-diagnostics.ts";

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
// 2026-10-21 rejects temperature/top_p/top_k; none of them are sent.
export const ANTHROPIC_VERSION = "2026-10-21";
// Short editorial texts: low effort keeps thinking (billed as output) and latency small.
export const MESSAGES_EFFORT = "low";
const modelPattern = /^[a-zA-Z0-9._:-]{1,200}$/u;

export type ProviderFailureCode = "provider_unavailable" | "provider_refusal" | "invalid_response";

// Provider-neutral failure: each caller maps the code to its own error class.
export class ProviderError extends Error {
  readonly code: ProviderFailureCode;
  readonly diagnostic: ProviderDiagnostic;

  constructor(code: ProviderFailureCode, diagnostic: ProviderDiagnostic) {
    super(code);
    this.code = code;
    this.diagnostic = sanitizeDiagnostic(diagnostic);
  }
}

export interface MessagesInput {
  model: string;
  system: string;
  // Sent as text blocks of one user turn; source data stays out of `system`.
  userTexts: string[];
  schema: Record<string, unknown>;
  maxTokens: number;
}

export function buildMessagesRequest(input: MessagesInput) {
  return {
    model: input.model,
    max_tokens: input.maxTokens,
    system: input.system,
    messages: [{ role: "user", content: input.userTexts.map((text) => ({ type: "text", text })) }],
    output_config: {
      effort: MESSAGES_EFFORT,
      format: { type: "json_schema", schema: input.schema },
    },
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Maps stop_reason onto the existing closed vocabulary (no SQL allowlist change).
export function messagesDiagnostic(value: unknown): ProviderDiagnostic {
  const response = record(value) ? value : {};
  const usage = record(response.usage) ? response.usage : {};
  const stop = response.stop_reason;
  return sanitizeDiagnostic({
    reason: "completed",
    responseStatus: stop === "end_turn" ? "completed" : typeof stop === "string" ? "incomplete" : "unknown",
    ...(typeof stop !== "string" || stop === "end_turn" ? {} : {
      incompleteReason: stop === "max_tokens" ? "max_output_tokens" : stop === "refusal" ? "content_filter" : "other",
    }),
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  });
}

// Exactly one text block is accepted; thinking blocks are skipped by type, never by position.
export function extractMessagesText(response: unknown): { text: string; model: string; diagnostic: ProviderDiagnostic } {
  const diagnostic = messagesDiagnostic(response);
  const invalid = (reason: DiagnosticReason) => new ProviderError("invalid_response", { ...diagnostic, reason });
  if (!record(response) || response.type !== "message" || response.role !== "assistant") {
    throw invalid("invalid_structure");
  }
  if (response.stop_reason === "refusal") {
    throw new ProviderError("provider_refusal", { ...diagnostic, reason: "provider_refusal" });
  }
  if (response.stop_reason === "max_tokens") throw invalid("output_token_limit");
  if (response.stop_reason !== "end_turn") {
    throw invalid(typeof response.stop_reason === "string" ? "incomplete_response" : "invalid_structure");
  }
  if (typeof response.model !== "string" || !modelPattern.test(response.model) || !Array.isArray(response.content)) {
    throw invalid("invalid_structure");
  }
  const texts: string[] = [];
  for (const block of response.content) {
    if (!record(block)) throw invalid("invalid_structure");
    if (block.type === "thinking" || block.type === "redacted_thinking") continue;
    if (block.type !== "text" || typeof block.text !== "string") throw invalid("invalid_structure");
    texts.push(block.text);
  }
  if (texts.length !== 1) throw invalid(texts.length ? "multiple_outputs" : "missing_output");
  return { text: texts[0], model: response.model, diagnostic };
}

// One call, no retries: the job lease (generation) or the client (iteration) owns retrying.
export async function sendMessages(
  input: MessagesInput, apiKey: string, timeoutMs: number, fetcher: typeof fetch = fetch,
): Promise<{ text: string; model: string; diagnostic: ProviderDiagnostic }> {
  const started = performance.now();
  const metadata = () => ({
    maxOutputTokens: input.maxTokens, durationMs: Math.max(0, Math.round(performance.now() - started)),
  });
  let response: Response;
  try {
    response = await fetcher(ANTHROPIC_MESSAGES_URL, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
      body: JSON.stringify(buildMessagesRequest(input)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
      ? "provider_timeout" : "network_error";
    throw new ProviderError("provider_unavailable", { ...metadata(), reason });
  }
  // Do not read, log, persist, or return raw error bodies (429/529 overload stays retryable).
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError("provider_unavailable", { ...metadata(), reason: "http_error", httpStatus: response.status });
  }
  let data: unknown;
  try { data = await response.json(); } catch {
    throw new ProviderError("invalid_response", { ...metadata(), reason: "invalid_json", httpStatus: response.status });
  }
  try {
    const result = extractMessagesText(data);
    return { ...result, diagnostic: sanitizeDiagnostic({ ...result.diagnostic, ...metadata(), httpStatus: response.status }) };
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    throw new ProviderError(error.code, { ...error.diagnostic, ...metadata(), httpStatus: response.status });
  }
}
