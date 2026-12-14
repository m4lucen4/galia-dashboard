// Project photo analysis: request parsing, Claude vision calls, batch merge,
// rating selection and result assembly. Pure of persistence: runStep() returns
// what the worker must checkpoint, complete or fail.
import { ANTHROPIC_MESSAGES_URL, ANTHROPIC_VERSION, extractMessagesText, MESSAGES_EFFORT, ProviderError, sendMessages } from "./anthropic-messages.ts";
import { sanitizeDiagnostic } from "./publication-generation-diagnostics.ts";
import { GenerationError } from "./publication-generation-errors.ts";
import {
  ATMOSFERA_MOOD, BATCH_PROMPT, BATCH_SCHEMA, EDITORIAL_PROMPT, EDITORIAL_SCHEMA, ILUMINACION, TAGS_PROMPT,
  TAGS_SCHEMA, TIPO_PLANO,
} from "./project-photo-analysis-prompts.ts";
import type { AnalysisClaim, ImageSource } from "./project-photo-analysis-store.ts";

export const STORAGE_BUCKET = "user-media";
export const MAX_FILES = 100;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // Anthropic per-image limit
export const VISION_TIMEOUT_MS = 100_000;
export const TEXT_TIMEOUT_MS = 45_000;
export const MAX_OUTPUT_TOKENS = 8192;
export const EDITORIAL_IMAGES = 10;
export const TAGS_MIN = 8;
export const TAGS_MAX = 15;
export const WORDS_MIN = 250;
export const WORDS_MAX = 400;

// ---------------------------------------------------------------- request

export interface AnalysisRequest {
  projectId: string;
  fileStems: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const stemPattern = /^[A-Za-z0-9_-]{1,120}$/u;

export function parseAnalysisRequest(value: unknown): AnalysisRequest {
  if (!record(value) || Object.keys(value).some((key) => !["projectId", "fileStems"].includes(key))) {
    throw new GenerationError("invalid_request");
  }
  const id = typeof value.projectId === "number" && Number.isSafeInteger(value.projectId)
    ? String(value.projectId) : value.projectId;
  if (typeof id !== "string" || !/^[1-9]\d{0,18}$/u.test(id) || BigInt(id) > 9223372036854775807n) {
    throw new GenerationError("invalid_request");
  }
  const stems = value.fileStems;
  if (!Array.isArray(stems) || stems.length < 1 || stems.length > MAX_FILES ||
    stems.some((stem) => typeof stem !== "string" || !stemPattern.test(stem)) ||
    new Set(stems).size !== stems.length) {
    throw new GenerationError("invalid_request");
  }
  return { projectId: id, fileStems: stems as string[] };
}

// ---------------------------------------------------------------- errors

export type StepErrorCode =
  | "provider_unavailable" | "provider_refusal" | "invalid_response" | "image_unavailable"
  | "description_failed" | "internal_error";

export const stepMessages: Record<StepErrorCode, string> = {
  provider_unavailable: "El proveedor de IA no está disponible. Inténtalo de nuevo.",
  provider_refusal: "La IA no ha podido analizar estas imágenes.",
  invalid_response: "La IA no ha devuelto un análisis válido. Inténtalo de nuevo.",
  image_unavailable: "No se han podido leer las imágenes subidas. Vuelve a subirlas.",
  description_failed: "No se ha podido generar la descripción del proyecto.",
  internal_error: "No se ha podido completar el análisis.",
};

export class StepError extends Error {
  readonly code: StepErrorCode;
  readonly retry: boolean;
  constructor(code: StepErrorCode, retry: boolean) {
    super(code);
    this.code = code;
    this.retry = retry;
  }
}

export function toStepError(error: unknown): StepError {
  if (error instanceof StepError) return error;
  if (error instanceof ProviderError) {
    return new StepError(error.code, error.code !== "provider_refusal");
  }
  return new StepError("internal_error", false);
}

// ---------------------------------------------------------------- types

export interface PhotoTags {
  filename: string;
  puntuacion: number;
  descripcion_corta: string;
  iluminacion: string[];
  tipo_plano: string[];
  atmosfera_mood: string[];
  materiales_visibles: string[];
  elementos_arquitectonicos: string[];
}

export interface AnalysisState {
  nextBatch: number;
  photos: PhotoTags[];
  tagCandidates: string[];
  tags?: string[];
  heroica?: string;
  descripcion?: string;
  model?: string;
}

export interface RunConfig {
  supabaseUrl: string;
  apiKey: string;
  model: string;
  imageSource: ImageSource;
}

export type StepResult =
  | { kind: "checkpoint"; state: AnalysisState; progress: Record<string, unknown> }
  | { kind: "complete"; result: AnalysisResult };

export interface AnalysisResult {
  descripcion: string;
  tags: string[];
  heroica: string;
  model: string;
  foto_tags: Array<Omit<PhotoTags, "puntuacion"> & { rating: "heroica" | "principal" | "apoyo"; supabase_url: string }>;
}

type Step = { kind: "batch"; index: number } | { kind: "tags" } | { kind: "editorial" } | { kind: "complete" };

export function batchesTotal(files: number, batchSize: number): number {
  return Math.ceil(files / batchSize);
}

export function readState(raw: unknown): AnalysisState {
  const source = record(raw) ? raw : {};
  return {
    nextBatch: typeof source.nextBatch === "number" && Number.isInteger(source.nextBatch) && source.nextBatch >= 0
      ? source.nextBatch : 0,
    photos: Array.isArray(source.photos) ? source.photos as PhotoTags[] : [],
    tagCandidates: Array.isArray(source.tagCandidates)
      ? source.tagCandidates.filter((tag): tag is string => typeof tag === "string") : [],
    ...(Array.isArray(source.tags) ? { tags: source.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
    ...(typeof source.heroica === "string" ? { heroica: source.heroica } : {}),
    ...(typeof source.descripcion === "string" ? { descripcion: source.descripcion } : {}),
    ...(typeof source.model === "string" ? { model: source.model } : {}),
  };
}

export function nextStep(state: AnalysisState, files: number, batchSize: number): Step {
  if (state.nextBatch < batchesTotal(files, batchSize)) return { kind: "batch", index: state.nextBatch };
  if (!state.tags) return { kind: "tags" };
  if (!state.descripcion || !state.heroica) return { kind: "editorial" };
  return { kind: "complete" };
}

// ---------------------------------------------------------------- images

export function publicImageUrl(supabaseUrl: string, basePath: string, stem: string, version = "baja"): string {
  const path = `${basePath}/${version}/${stem}.jpg`.split("/").map(encodeURIComponent).join("/");
  return `${supabaseUrl}/storage/v1/object/public/${STORAGE_BUCKET}/${path}`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

type ContentBlock = Record<string, unknown>;

async function imageBlock(url: string, source: ImageSource, fetcher: typeof fetch): Promise<ContentBlock> {
  if (source === "url") return { type: "image", source: { type: "url", url } };
  let response: Response;
  try { response = await fetcher(url, { signal: AbortSignal.timeout(30000) }); } catch {
    throw new StepError("image_unavailable", true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new StepError("image_unavailable", true);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || (type !== undefined && type !== "image/jpeg")) {
    throw new StepError("image_unavailable", false);
  }
  return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: toBase64(bytes) } };
}

// Image, then its label, for each photo (same layout as the Synology analyzer).
async function photoBlocks(
  stems: string[], claim: AnalysisClaim, config: RunConfig, fetcher: typeof fetch,
): Promise<ContentBlock[]> {
  const images = await Promise.all(stems.map((stem) =>
    imageBlock(publicImageUrl(config.supabaseUrl, claim.storageBasePath, stem), config.imageSource, fetcher)
  ));
  return stems.flatMap((stem, i) => [images[i], { type: "text", text: `[Foto: ${stem}.jpg]` }]);
}

// ---------------------------------------------------------------- provider

interface VisionInput {
  model: string;
  system: string;
  content: ContentBlock[];
  schema: Record<string, unknown>;
  maxTokens: number;
}

// sendMessages() only builds text blocks; this is the same transport with image blocks.
export async function sendVision(
  input: VisionInput, apiKey: string, timeoutMs: number, fetcher: typeof fetch = fetch,
) {
  const started = performance.now();
  const metadata = () => ({
    maxOutputTokens: input.maxTokens, durationMs: Math.max(0, Math.round(performance.now() - started)),
  });
  let response: Response;
  try {
    response = await fetcher(ANTHROPIC_MESSAGES_URL, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        max_tokens: input.maxTokens,
        system: input.system,
        messages: [{ role: "user", content: input.content }],
        output_config: { effort: MESSAGES_EFFORT, format: { type: "json_schema", schema: input.schema } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
      ? "provider_timeout" : "network_error";
    throw new ProviderError("provider_unavailable", { ...metadata(), reason });
  }
  // Raw provider error bodies are never read, logged or persisted (429/529 stay retryable).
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

export function parseJsonObject(text: string): Record<string, unknown> {
  const raw = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new StepError("invalid_response", true); }
  if (!record(value)) throw new StepError("invalid_response", true);
  return value;
}

// ---------------------------------------------------------------- normalization

function words(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

export function tagKey(tag: string): string {
  return tag.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function normalizeTag(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const tag = value.trim().replace(/^#+/u, "").replace(/\s+/gu, " ").trim().toLowerCase();
  return tag && tag.length <= 60 ? tag : null;
}

// Deduplicates ignoring case and accents, keeps first spelling, orders by frequency.
export function rankTags(candidates: unknown[]): Array<{ tag: string; count: number }> {
  const seen = new Map<string, { tag: string; count: number; first: number }>();
  candidates.forEach((candidate, index) => {
    const tag = normalizeTag(candidate);
    if (!tag) return;
    const key = tagKey(tag);
    const entry = seen.get(key);
    if (entry) entry.count++;
    else seen.set(key, { tag, count: 1, first: index });
  });
  return [...seen.values()].sort((a, b) => b.count - a.count || a.first - b.first).map(({ tag, count }) => ({ tag, count }));
}

// Preferred tags first (deduplicated, capped), topped up from the ranked pool to the minimum.
export function finalizeTags(preferred: unknown[], pool: Array<{ tag: string }>): string[] {
  const result: string[] = [];
  const keys = new Set<string>();
  const add = (value: unknown) => {
    const tag = normalizeTag(value);
    if (!tag || result.length >= TAGS_MAX || keys.has(tagKey(tag))) return;
    keys.add(tagKey(tag));
    result.push(tag);
  };
  preferred.forEach(add);
  for (const { tag } of pool) {
    if (result.length >= TAGS_MIN) break;
    add(tag);
  }
  return result;
}

function canonical(value: unknown, vocabulary: readonly string[]): string[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Map(vocabulary.map((item) => [item.toLowerCase(), item]));
  const result: string[] = [];
  for (const item of value) {
    const match = typeof item === "string" ? allowed.get(item.trim().toLowerCase()) : undefined;
    if (match && !result.includes(match)) result.push(match);
  }
  return result;
}

function freeList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    const tag = normalizeTag(item);
    if (tag && !result.includes(tag)) result.push(tag);
    if (result.length >= max) break;
  }
  return result;
}

export function parseBatch(text: string, stems: string[]): { photos: PhotoTags[]; tags: string[] } {
  const data = parseJsonObject(text);
  if (!Array.isArray(data.foto_tags)) throw new StepError("invalid_response", true);
  const byName = new Map<string, Record<string, unknown>>();
  for (const item of data.foto_tags) {
    if (record(item) && typeof item.filename === "string" && !byName.has(item.filename.trim())) {
      byName.set(item.filename.trim(), item);
    }
  }
  const photos = stems.map((stem): PhotoTags => {
    const item = byName.get(`${stem}.jpg`);
    const description = typeof item?.descripcion_corta === "string" ? item.descripcion_corta.trim() : "";
    // A photo without a description is an incomplete answer, never a silent gap.
    if (!item || !description) throw new StepError("invalid_response", true);
    const score = typeof item.puntuacion === "number" && Number.isFinite(item.puntuacion)
      ? Math.min(10, Math.max(1, item.puntuacion)) : 5;
    return {
      filename: `${stem}.jpg`,
      puntuacion: score,
      descripcion_corta: description.slice(0, 600),
      iluminacion: canonical(item.iluminacion, ILUMINACION),
      tipo_plano: canonical(item.tipo_plano, TIPO_PLANO),
      atmosfera_mood: canonical(item.atmosfera_mood, ATMOSFERA_MOOD),
      materiales_visibles: freeList(item.materiales_visibles, 5),
      elementos_arquitectonicos: freeList(item.elementos_arquitectonicos, 5),
    };
  });
  return { photos, tags: Array.isArray(data.tags_proyecto) ? data.tags_proyecto : [] };
}

// ---------------------------------------------------------------- selection

// Best first; ties keep upload order so the outcome is deterministic.
export function rankPhotos(photos: PhotoTags[]): PhotoTags[] {
  return photos.map((photo, index) => ({ photo, index }))
    .sort((a, b) => b.photo.puntuacion - a.photo.puntuacion || a.index - b.index)
    .map(({ photo }) => photo);
}

// 3-8 principales for any project large enough to have them (n >= 4).
export function principalCount(total: number): number {
  if (total <= 1) return 0;
  return Math.min(total - 1, Math.min(8, Math.max(3, Math.round(total * 0.2))));
}

export function assignRatings(photos: PhotoTags[], heroica: string): Map<string, "heroica" | "principal" | "apoyo"> {
  const ratings = new Map<string, "heroica" | "principal" | "apoyo">();
  const ranked = rankPhotos(photos).filter((photo) => photo.filename !== heroica);
  const principales = principalCount(photos.length);
  ratings.set(heroica, "heroica");
  ranked.forEach((photo, index) => ratings.set(photo.filename, index < principales ? "principal" : "apoyo"));
  return ratings;
}

export function buildResult(state: AnalysisState, files: string[], claim: AnalysisClaim, config: RunConfig): AnalysisResult {
  const byName = new Map(state.photos.map((photo) => [photo.filename, photo]));
  const heroica = state.heroica ?? "";
  if (!state.tags || !state.descripcion || !byName.has(heroica) || state.photos.length !== files.length) {
    throw new StepError("internal_error", false);
  }
  const ratings = assignRatings(state.photos, heroica);
  return {
    descripcion: state.descripcion,
    tags: state.tags,
    heroica,
    model: state.model ?? config.model,
    foto_tags: files.map((stem) => {
      const photo = byName.get(`${stem}.jpg`);
      if (!photo) throw new StepError("internal_error", false);
      const { puntuacion: _score, ...fields } = photo;
      return {
        ...fields,
        rating: ratings.get(photo.filename) ?? "apoyo",
        supabase_url: publicImageUrl(config.supabaseUrl, claim.storageBasePath, stem),
      };
    }),
  };
}

// ---------------------------------------------------------------- steps

function progressFor(state: AnalysisState, claim: AnalysisClaim, phase: string): Record<string, unknown> {
  const total = batchesTotal(claim.files.length, claim.batchSize);
  return {
    phase, total: claim.files.length,
    processed: Math.min(claim.files.length, state.nextBatch * claim.batchSize),
    batchesTotal: total, batchesDone: Math.min(total, state.nextBatch),
  };
}

function phaseOf(step: Step): string {
  return step.kind === "batch" ? "photos" : step.kind === "tags" ? "tags" : step.kind === "editorial" ? "description" : "saving";
}

async function runBatch(
  claim: AnalysisClaim, state: AnalysisState, index: number, config: RunConfig, fetcher: typeof fetch,
): Promise<AnalysisState> {
  const stems = claim.files.slice(index * claim.batchSize, (index + 1) * claim.batchSize);
  const content = [
    ...await photoBlocks(stems, claim, config, fetcher),
    { type: "text", text: `Lote ${index + 1} de ${batchesTotal(claim.files.length, claim.batchSize)}: ${stems.length} fotografías.` },
  ];
  const response = await sendVision(
    { model: config.model, system: BATCH_PROMPT, content, schema: BATCH_SCHEMA, maxTokens: MAX_OUTPUT_TOKENS },
    config.apiKey, VISION_TIMEOUT_MS, fetcher,
  );
  const parsed = parseBatch(response.text, stems);
  return {
    ...state,
    nextBatch: index + 1,
    // Replaying a batch (lease takeover) replaces its photos instead of duplicating them.
    photos: [...state.photos.filter((photo) => !parsed.photos.some((p) => p.filename === photo.filename)), ...parsed.photos],
    tagCandidates: [...state.tagCandidates, ...parsed.tags.map(normalizeTag).filter((tag): tag is string => tag !== null)],
    model: response.model,
  };
}

async function runTags(state: AnalysisState, config: RunConfig, fetcher: typeof fetch): Promise<AnalysisState> {
  const ranked = rankTags(state.tagCandidates);
  // Already a clean 8-15 set: no provider call needed.
  if (ranked.length >= TAGS_MIN && ranked.length <= TAGS_MAX) {
    return { ...state, tags: ranked.map(({ tag }) => tag) };
  }
  const response = await sendMessages({
    model: config.model,
    system: TAGS_PROMPT,
    userTexts: [JSON.stringify({
      tags_propuestos: ranked.slice(0, 80).map(({ tag, count }) => ({ tag, lotes: count })),
      descripciones_fotos: state.photos.slice(0, 30).map((photo) => photo.descripcion_corta),
    })],
    schema: TAGS_SCHEMA,
    maxTokens: MAX_OUTPUT_TOKENS,
  }, config.apiKey, TEXT_TIMEOUT_MS, fetcher);
  const data = parseJsonObject(response.text);
  if (!Array.isArray(data.tags_proyecto)) throw new StepError("invalid_response", true);
  const tags = finalizeTags(data.tags_proyecto, ranked);
  if (tags.length < TAGS_MIN) throw new StepError("invalid_response", true);
  return { ...state, tags };
}

export function validateDescription(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const count = words(text);
  // A failed description is a failed job: never succeed with an empty/short text.
  if (count < WORDS_MIN || count > WORDS_MAX) throw new StepError("description_failed", true);
  return text;
}

async function runEditorial(
  claim: AnalysisClaim, state: AnalysisState, config: RunConfig, fetcher: typeof fetch,
): Promise<AnalysisState> {
  const candidates = rankPhotos(state.photos).slice(0, EDITORIAL_IMAGES);
  const stems = candidates.map((photo) => photo.filename.replace(/\.jpg$/u, ""));
  const content = [
    ...await photoBlocks(stems, claim, config, fetcher),
    { type: "text", text: JSON.stringify({
      tags_proyecto: state.tags ?? [],
      descripciones_cortas: candidates.map((photo) => ({ filename: photo.filename, descripcion: photo.descripcion_corta })),
    }) },
  ];
  let response;
  try {
    response = await sendVision(
      { model: config.model, system: EDITORIAL_PROMPT, content, schema: EDITORIAL_SCHEMA, maxTokens: MAX_OUTPUT_TOKENS },
      config.apiKey, VISION_TIMEOUT_MS, fetcher,
    );
  } catch (error) {
    // An unusable answer is a description failure; provider outages keep their own code.
    if (error instanceof ProviderError && error.code === "invalid_response") throw new StepError("description_failed", true);
    throw error;
  }
  let data: Record<string, unknown>;
  try { data = parseJsonObject(response.text); } catch { throw new StepError("description_failed", true); }
  const descripcion = validateDescription(data.descripcion);
  const chosen = typeof data.foto_heroica === "string" ? data.foto_heroica.trim() : "";
  // The model picks among the shown candidates; anything else falls back to the top score.
  const heroica = candidates.some((photo) => photo.filename === chosen) ? chosen : candidates[0].filename;
  return { ...state, heroica, descripcion, model: response.model };
}

// Runs exactly one step. Throws StepError/ProviderError for the worker to map.
export async function runStep(claim: AnalysisClaim, config: RunConfig, fetcher: typeof fetch = fetch): Promise<StepResult> {
  const state = readState(claim.state);
  const step = nextStep(state, claim.files.length, claim.batchSize);
  if (step.kind === "complete") {
    return { kind: "complete", result: buildResult(state, claim.files, claim, config) };
  }
  let next: AnalysisState;
  if (step.kind === "batch") next = await runBatch(claim, state, step.index, config, fetcher);
  else if (step.kind === "tags") next = await runTags(state, config, fetcher);
  else next = await runEditorial(claim, state, config, fetcher);
  const following = nextStep(next, claim.files.length, claim.batchSize);
  return { kind: "checkpoint", state: next, progress: progressFor(next, claim, phaseOf(following)) };
}
