// Project photo analysis: request parsing, Claude vision calls, batch merge,
// rating selection and result assembly. Pure of persistence: runStep() returns
// what the worker must checkpoint, complete or fail.
import { ANTHROPIC_MESSAGES_URL, ANTHROPIC_VERSION, extractMessagesText, MESSAGES_EFFORT, ProviderError } from "./anthropic-messages.ts";
import { sanitizeDiagnostic } from "./publication-generation-diagnostics.ts";
import { GenerationError } from "./publication-generation-errors.ts";
import {
  ATMOSFERA_MOOD, BATCH_PROMPT, BATCH_SCHEMA, EDITORIAL_PROMPT, EDITORIAL_SCHEMA, EDITORIAL_TITLE_PROMPT,
  EDITORIAL_TITLE_SCHEMA, ILUMINACION, TAGS_PROMPT, TAGS_SCHEMA, TIPO_PLANO, TITLE_MAX_CHARS,
} from "./project-photo-analysis-prompts.ts";
import type { AnalysisClaim, AnalysisMode, ImageSource } from "./project-photo-analysis-store.ts";

export const STORAGE_BUCKET = "user-media";
export const MAX_FILES = 100;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // Anthropic per-image limit

// Time budget (one worker invocation must finish inside the Edge wall clock). The
// slowest step is a vision step: the image download phase of the whole step (at most
// IMAGE_DOWNLOAD_CONCURRENCY images at a time, IMAGE_PHASE_TIMEOUT_MS for all of them)
// + the provider calls. A parallel step runs its batch calls concurrently, so its
// duration is the slowest batch, not the sum: each call keeps its own VISION_TIMEOUT_MS.
// A new claim may only start while the elapsed time leaves room for that step plus the
// claim/checkpoint RPCs and base64 encoding (NEW_CLAIM_MARGIN_MS):
//   NEW_CLAIM_BUDGET_MS + IMAGE_PHASE_TIMEOUT_MS + VISION_TIMEOUT_MS + margin = 150 s.
export const WORKER_WALL_CLOCK_MS = 150_000;
export const IMAGE_FETCH_TIMEOUT_MS = 20_000; // one image (headers + body)
export const IMAGE_PHASE_TIMEOUT_MS = 30_000; // every image of one step
export const IMAGE_DOWNLOAD_CONCURRENCY = 8;
// Raw JPEG bytes a parallel step may hold at once (the first batch of a step is exempt, so a
// single batch of 8 x 5 MB images still works as before). Batches that would exceed it are
// deferred to the next step, never failed.
export const MAX_STEP_IMAGE_BYTES = 40 * 1024 * 1024;
export const VISION_TIMEOUT_MS = 90_000;
export const TEXT_TIMEOUT_MS = 45_000;
export const NEW_CLAIM_MARGIN_MS = 20_000;
export const NEW_CLAIM_BUDGET_MS =
  WORKER_WALL_CLOCK_MS - IMAGE_PHASE_TIMEOUT_MS - Math.max(VISION_TIMEOUT_MS, TEXT_TIMEOUT_MS) - NEW_CLAIM_MARGIN_MS;
export const MAX_RETRY_DELAY_SECONDS = 60;
export const MAX_DESCRIPTION_ATTEMPTS = 3;
const MAX_ERROR_BODY_BYTES = 4096;
const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 413, 422]);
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
  /** "create" (default, whole project) or "add" (only the new photos of a Storage project). */
  mode: AnalysisMode;
  /** Create mode only: the editorial step also returns a project title (`result.titulo`). Default false. */
  suggestTitle: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const stemPattern = /^[A-Za-z0-9_-]{1,120}$/u;

export function parseAnalysisRequest(value: unknown): AnalysisRequest {
  if (!record(value) || Object.keys(value).some((key) => !["projectId", "fileStems", "mode", "suggestTitle"].includes(key))) {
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
  if (value.mode !== undefined && value.mode !== "create" && value.mode !== "add") {
    throw new GenerationError("invalid_request");
  }
  if (value.suggestTitle !== undefined && typeof value.suggestTitle !== "boolean") {
    throw new GenerationError("invalid_request");
  }
  const mode: AnalysisMode = value.mode ?? "create";
  // A title is an output of the create-mode editorial step; add mode has none.
  if (mode === "add" && value.suggestTitle === true) throw new GenerationError("invalid_request");
  return { projectId: id, fileStems: stems as string[], mode, suggestTitle: value.suggestTitle === true };
}

// ---------------------------------------------------------------- errors

export type StepErrorCode =
  | "provider_unavailable" | "provider_refusal" | "provider_rejected" | "provider_auth"
  | "invalid_response" | "image_unavailable" | "image_too_large" | "description_failed" | "internal_error";

export const stepMessages: Record<StepErrorCode, string> = {
  provider_unavailable: "El proveedor de IA no está disponible. Inténtalo de nuevo.",
  provider_refusal: "La IA no ha podido analizar estas imágenes.",
  provider_rejected: "El proveedor de IA ha rechazado la solicitud. Inténtalo más tarde o continúa sin IA.",
  provider_auth: "El análisis con IA no está disponible por un problema de configuración. Continúa sin IA.",
  invalid_response: "La IA no ha devuelto un análisis válido. Inténtalo de nuevo.",
  image_unavailable: "No se han podido leer las imágenes subidas. Vuelve a subirlas.",
  image_too_large: "Una imagen supera el tamaño máximo permitido para el análisis. Vuelve a subirla.",
  description_failed: "No se ha podido generar la descripción del proyecto.",
  internal_error: "No se ha podido completar el análisis.",
};

// Worker-only diagnostics: logged and stored in the hidden batch_state, never returned
// to clients. `reason` is the provider's error type (closed charset), `message` is
// truncated provider text.
export interface StepDiagnostic {
  httpStatus?: number;
  reason?: string;
  message?: string;
  retryAfterSeconds?: number;
}

export interface StepErrorOptions {
  /** Replaces the generic Spanish message of the code (safe, client-visible text). */
  userMessage?: string;
  diagnostic?: StepDiagnostic;
}

export class StepError extends Error {
  readonly code: StepErrorCode;
  readonly retry: boolean;
  readonly userMessage?: string;
  readonly diagnostic?: StepDiagnostic;
  constructor(code: StepErrorCode, retry: boolean, options: StepErrorOptions = {}) {
    super(code);
    this.code = code;
    this.retry = retry;
    this.userMessage = options.userMessage;
    this.diagnostic = options.diagnostic;
  }
}

// Non-2xx answer of the provider (status, error type and retry-after survive; the
// body is never returned to the browser).
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly providerMessage?: string;
  readonly retryAfterSeconds?: number;
  constructor(status: number, reason: string, providerMessage?: string, retryAfterSeconds?: number) {
    super(`provider_http_${status}`);
    this.status = status;
    this.reason = reason;
    this.providerMessage = providerMessage;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// 400/401/403/404/413/422 will fail again with the same request: fail the job at once
// with a specific code. 429, 5xx (incl. 529) and anything else stay retryable.
export function classifyProviderStatus(status: number): { code: StepErrorCode; retry: boolean } {
  if (!NON_RETRYABLE_STATUSES.has(status)) return { code: "provider_unavailable", retry: true };
  return { code: status === 401 || status === 403 ? "provider_auth" : "provider_rejected", retry: false };
}

export function toStepError(error: unknown): StepError {
  if (error instanceof StepError) return error;
  if (error instanceof ProviderHttpError) {
    const { code, retry } = classifyProviderStatus(error.status);
    return new StepError(code, retry, {
      diagnostic: {
        httpStatus: error.status, reason: error.reason,
        ...(error.providerMessage ? { message: error.providerMessage } : {}),
        ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      },
    });
  }
  if (error instanceof ProviderError) {
    const { httpStatus, reason } = error.diagnostic;
    return new StepError(error.code, error.code !== "provider_refusal", {
      diagnostic: { ...(httpStatus !== undefined ? { httpStatus } : {}), reason },
    });
  }
  return new StepError("internal_error", false);
}

// Backoff of the SQL (15 s x attempt) raised to the provider's retry-after, capped.
// The SQL applies the same formula; this value schedules the in-process re-wake.
export function retryDelaySeconds(attempt: number, retryAfterSeconds?: number): number {
  return Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(15 * attempt, retryAfterSeconds ?? 0));
}

// Retry-After is delta-seconds or an HTTP date.
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const seconds = /^\d{1,6}$/u.test(raw) ? Number(raw) : (Date.parse(raw) - now) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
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

// Marker of a permanent batch failure (see AnalysisState.permanentFailure). `jobId` scopes it to the job that
// wrote it: a resumed job copies the batch_state but has another id, so it ignores the marker and retries.
export interface PermanentFailure {
  jobId: string;
  code: StepErrorCode;
  userMessage?: string;
  diagnostic?: StepDiagnostic;
}

function readPermanentFailure(value: unknown): PermanentFailure | undefined {
  if (!record(value) || typeof value.jobId !== "string" || typeof value.code !== "string" ||
    !Object.hasOwn(stepMessages, value.code)) return undefined;
  const diagnostic: StepDiagnostic = {};
  if (record(value.diagnostic)) {
    const source = value.diagnostic;
    if (typeof source.httpStatus === "number" && Number.isFinite(source.httpStatus)) diagnostic.httpStatus = source.httpStatus;
    if (typeof source.reason === "string" && /^[a-z_]{1,64}$/u.test(source.reason)) diagnostic.reason = source.reason;
    if (typeof source.message === "string") diagnostic.message = source.message.slice(0, 200);
    if (typeof source.retryAfterSeconds === "number" && Number.isFinite(source.retryAfterSeconds)) {
      diagnostic.retryAfterSeconds = source.retryAfterSeconds;
    }
  }
  return {
    jobId: value.jobId,
    code: value.code as StepErrorCode,
    ...(typeof value.userMessage === "string" && value.userMessage ? { userMessage: value.userMessage.slice(0, 300) } : {}),
    ...(Object.keys(diagnostic).length > 0 ? { diagnostic } : {}),
  };
}

export interface AnalysisState {
  nextBatch: number;
  photos: PhotoTags[];
  tagCandidates: string[];
  tags?: string[];
  heroica?: string;
  descripcion?: string;
  /** Suggested project title (only when the job asked for one and the model's title was valid). */
  titulo?: string;
  /** Model of the editorial call (the job's main model). */
  model?: string;
  /** Model of the per-photo batch calls (latest batch response; the main model once the fallback happened). */
  batchModel?: string;
  /** The provider rejected the request for the batch model (400/404/422) and the main model took over:
   *  every later step of the job (and a resume that carries this state) goes straight to the main model. */
  batchModelFallback?: boolean;
  /** A batch failed permanently while others succeeded: the successes are checkpointed together with this
   *  marker and the next claim of THIS job (same `jobId`) fails with it without calling the provider. */
  permanentFailure?: PermanentFailure;
  // Description retries: corrective feedback for the next prompt (persisted across claims).
  descriptionAttempts?: number;
  descriptionFeedback?: { words: number; previous: string };
}

export interface RunConfig {
  supabaseUrl: string;
  apiKey: string;
  /** Main model: tags consolidation, editorial description, heroica and title. */
  model: string;
  /** Per-photo batch calls (fast model). */
  batchModel: string;
  /** Batches analysed concurrently by one step (1-6). */
  parallelBatches: number;
  imageSource: ImageSource;
}

export interface FailedBatch { index: number; code: StepErrorCode; retry: boolean; httpStatus?: number; reason?: string }

export type StepResult =
  | {
    kind: "checkpoint"; state: AnalysisState; progress: Record<string, unknown>;
    /** Parallel step where some batches failed with retryable errors only while others were checkpointed:
     *  seconds the worker waits before waking itself (provider retry-after / backoff). Never set when a
     *  failure is permanent (the state then carries `permanentFailure` and the job fails at the next claim). */
    retryDelaySeconds?: number;
    /** Batches of this step that failed (and will run again); for the worker log only. */
    failedBatches?: FailedBatch[];
  }
  | { kind: "complete"; result: AnalysisResult | AddAnalysisResult };

type FotoTag = Omit<PhotoTags, "puntuacion"> & { rating: "heroica" | "principal" | "apoyo"; supabase_url: string };

export interface AnalysisResult {
  descripcion: string;
  /** Present only for jobs started with suggestTitle and only when the title passed validation. */
  titulo?: string;
  tags: string[];
  heroica: string;
  /** Model of the editorial call (main model). */
  model: string;
  /** Model of the per-photo batch calls (additive field). */
  batchModel: string;
  foto_tags: FotoTag[];
}

// Add mode: only the per-photo analysis of the added stems; ratings are never "heroica".
export interface AddAnalysisResult {
  mode: "add";
  /** Model of the per-photo batch calls (additive field). */
  batchModel: string;
  foto_tags: Array<Omit<FotoTag, "rating"> & { rating: "principal" | "apoyo" }>;
}

type Step = { kind: "batch"; indices: number[] } | { kind: "tags" } | { kind: "editorial" } | { kind: "complete" };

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
    ...(typeof source.titulo === "string" ? { titulo: source.titulo } : {}),
    ...(typeof source.model === "string" ? { model: source.model } : {}),
    ...(typeof source.batchModel === "string" ? { batchModel: source.batchModel } : {}),
    ...(source.batchModelFallback === true ? { batchModelFallback: true } : {}),
    ...(readPermanentFailure(source.permanentFailure) ? { permanentFailure: readPermanentFailure(source.permanentFailure) } : {}),
    ...(typeof source.descriptionAttempts === "number" && Number.isInteger(source.descriptionAttempts) &&
      source.descriptionAttempts >= 0 ? { descriptionAttempts: source.descriptionAttempts } : {}),
    ...(record(source.descriptionFeedback) && typeof source.descriptionFeedback.words === "number" &&
      typeof source.descriptionFeedback.previous === "string"
      ? { descriptionFeedback: {
        words: source.descriptionFeedback.words, previous: source.descriptionFeedback.previous.slice(0, 6000),
      } } : {}),
  };
}

export function batchStems(files: string[], batchSize: number, index: number): string[] {
  return files.slice(index * batchSize, (index + 1) * batchSize);
}

// A batch is done when every one of its photos has been analysed. Derived from the photos
// (not from a counter) so that batches finished out of order by a parallel step survive a
// partial failure and are never analysed twice; nextBatch only mirrors the contiguous prefix.
export function completedBatches(state: AnalysisState, files: string[], batchSize: number): Set<number> {
  const have = new Set(state.photos.map((photo) => photo.filename));
  const done = new Set<number>();
  for (let index = 0; index < batchesTotal(files.length, batchSize); index++) {
    if (batchStems(files, batchSize, index).every((stem) => have.has(`${stem}.jpg`))) done.add(index);
  }
  return done;
}

export function contiguousBatches(done: Set<number>): number {
  let count = 0;
  while (done.has(count)) count++;
  return count;
}

// The next step: up to `parallel` pending batches (lowest indices first), then the single-call steps.
export function nextStep(
  state: AnalysisState, files: string[], batchSize: number, mode: AnalysisMode = "create", parallel = 1,
): Step {
  const done = completedBatches(state, files, batchSize);
  const pending: number[] = [];
  for (let index = 0; index < batchesTotal(files.length, batchSize) && pending.length < Math.max(1, parallel); index++) {
    if (!done.has(index)) pending.push(index);
  }
  if (pending.length > 0) return { kind: "batch", indices: pending };
  // Add mode has no tags and no editorial step: the batches are the whole analysis.
  if (mode === "add") return { kind: "complete" };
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

// Reads a body without ever holding more than `max` bytes: false when it is larger.
// Content-Length is only a hint (absent with chunked/compressed bodies), so the
// stream itself is capped.
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

// At most `max` tasks run at once; the rest wait in FIFO order (so the first batch's images
// are downloaded first and its provider call can start while later images still download).
export function createLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (active < max) active++;
    else await new Promise<void>((resolve) => queue.push(resolve)); // the slot is handed over
    try { return await task(); } finally {
      const next = queue.shift();
      if (next) next(); else active--;
    }
  };
}

// Raw image bytes held by the batches of one step (see MAX_STEP_IMAGE_BYTES).
export class StepBytes {
  used = 0;
  readonly max: number;
  constructor(max: number) { this.max = max; }
}

// Marks a batch that did not fit the step's memory budget: it runs in a later step.
class BatchDeferred extends Error {
  constructor() { super("batch_deferred"); }
}

class BatchBytes {
  taken = 0;
  deferred = false;
  private closed = false;
  private readonly step: StepBytes;
  private readonly exempt: boolean;
  constructor(step: StepBytes, exempt: boolean) { this.step = step; this.exempt = exempt; }
  take(bytes: number): boolean {
    // After release() nothing may be added: a late sibling download would leak its bytes.
    if (this.deferred || this.closed) return false;
    if (!this.exempt && this.step.used + bytes > this.step.max) {
      this.deferred = true;
      this.release();
      return false;
    }
    this.step.used += bytes;
    this.taken += bytes;
    return true;
  }
  release() {
    this.closed = true;
    this.step.used -= this.taken;
    this.taken = 0;
  }
}

// Download bounds shared by every image of one step.
interface ImageContext {
  limit: <T>(task: () => Promise<T>) => Promise<T>;
  /** Absolute time (ms) by which every image of the step must have been read. */
  deadline: number;
  bytes?: BatchBytes;
  /** Aborted when the batch fails so its sibling downloads stop (set per photoBlocks call). */
  signal?: AbortSignal;
}

function newImageContext(bytes?: BatchBytes, shared?: Pick<ImageContext, "limit" | "deadline">): ImageContext {
  return {
    limit: shared?.limit ?? createLimiter(IMAGE_DOWNLOAD_CONCURRENCY),
    deadline: shared?.deadline ?? Date.now() + IMAGE_PHASE_TIMEOUT_MS,
    ...(bytes ? { bytes } : {}),
  };
}

async function imageBlock(
  url: string, stem: string, source: ImageSource, fetcher: typeof fetch, context: ImageContext,
): Promise<ContentBlock> {
  if (source === "url") return { type: "image", source: { type: "url", url } };
  return await context.limit(() => downloadImage(url, stem, fetcher, context));
}

async function downloadImage(
  url: string, stem: string, fetcher: typeof fetch, context: ImageContext,
): Promise<ContentBlock> {
  if (context.bytes?.deferred) throw new BatchDeferred();
  if (context.signal?.aborted) throw new StepError("image_unavailable", true); // a sibling already failed
  // The per-image timeout covers headers and body; the phase deadline bounds the whole step.
  const timeout = Math.min(IMAGE_FETCH_TIMEOUT_MS, context.deadline - Date.now());
  if (timeout <= 0) throw new StepError("image_unavailable", true);
  let response: Response;
  const signal = context.signal ? AbortSignal.any([AbortSignal.timeout(timeout), context.signal]) : AbortSignal.timeout(timeout);
  try { response = await fetcher(url, { signal }); } catch {
    throw new StepError("image_unavailable", true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new StepError("image_unavailable", true);
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== undefined && type !== "image/jpeg") {
    await response.body?.cancel();
    throw new StepError("image_unavailable", false);
  }
  let bytes: Uint8Array | null;
  try { bytes = await readCapped(response, MAX_IMAGE_BYTES); } catch {
    throw new StepError("image_unavailable", true);
  }
  // `stem` already matched the strict stem pattern, so it is safe in a client message.
  if (bytes === null) {
    throw new StepError("image_too_large", false, {
      userMessage: `La imagen ${stem}.jpg supera el límite de ${MAX_IMAGE_BYTES / (1024 * 1024)} MB para el análisis. Vuelve a subirla.`,
    });
  }
  if (bytes.length === 0) throw new StepError("image_unavailable", false);
  if (context.signal?.aborted) throw new StepError("image_unavailable", true); // the batch is gone: take nothing
  if (context.bytes && !context.bytes.take(bytes.length)) throw new BatchDeferred();
  return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: toBase64(bytes) } };
}

// Image, then its label, for each photo (same layout as the Synology analyzer).
async function photoBlocks(
  stems: string[], claim: AnalysisClaim, config: RunConfig, fetcher: typeof fetch, context: ImageContext,
): Promise<ContentBlock[]> {
  // One controller per batch: the first failed image aborts the sibling downloads (their bytes are
  // never taken after the batch released them and their limiter slots free at once).
  const controller = new AbortController();
  const scoped: ImageContext = { ...context, signal: controller.signal };
  let images: ContentBlock[];
  try {
    images = await Promise.all(stems.map((stem) =>
      imageBlock(publicImageUrl(config.supabaseUrl, claim.storageBasePath, stem), stem, config.imageSource, fetcher, scoped)
    ));
  } catch (error) {
    controller.abort();
    throw error;
  }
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

// Status, error type and a truncated message of a provider error (bounded read).
// Only the worker log and the hidden batch_state ever see them; clients get the
// fixed Spanish message of the mapped code.
async function providerHttpError(response: Response): Promise<ProviderHttpError> {
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
  let reason = "http_error";
  let message: string | undefined;
  try {
    const body = await readCapped(response, MAX_ERROR_BODY_BYTES);
    const parsed: unknown = body ? JSON.parse(new TextDecoder().decode(body)) : null;
    const detail = record(parsed) && record(parsed.error) ? parsed.error : {};
    if (typeof detail.type === "string" && /^[a-z_]{1,64}$/u.test(detail.type)) reason = detail.type;
    if (typeof detail.message === "string") {
      message = [...detail.message].map((char) => (char.codePointAt(0)! < 32 || char === "\u007f" ? " " : char))
        .join("").replace(/\s+/gu, " ").trim().slice(0, 200) || undefined;
    }
  } catch {
    // Unreadable body: the status alone classifies the failure.
  }
  return new ProviderHttpError(response.status, reason, message, retryAfter);
}

// Text and image calls share this transport (the shared sendMessages() hides the
// status class and retry-after that the worker needs).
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
  if (!response.ok) throw await providerHttpError(response);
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

// Ratings of an added set (no heroica): rank the added photos by score (ties keep upload
// order); the first principalCount(n) are "principal", the rest "apoyo". principalCount(n)
// is the create-mode rule applied to the added set: clamp(round(20 % of n), 3, 8), at most
// n - 1 (so n = 1 -> apoyo, n = 2 -> 1 principal, n = 3 -> 2, n >= 4 -> 3..8).
export function assignAddRatings(photos: PhotoTags[]): Map<string, "principal" | "apoyo"> {
  const ratings = new Map<string, "principal" | "apoyo">();
  const principales = principalCount(photos.length);
  rankPhotos(photos).forEach((photo, index) => ratings.set(photo.filename, index < principales ? "principal" : "apoyo"));
  return ratings;
}

// Model of the batch calls as reported: what the provider answered, or the main model after a fallback.
function reportedBatchModel(state: AnalysisState, config: RunConfig): string {
  return state.batchModel ?? (state.batchModelFallback ? config.model : config.batchModel);
}

export function buildAddResult(
  state: AnalysisState, files: string[], claim: AnalysisClaim, config: RunConfig,
): AddAnalysisResult {
  const byName = new Map(state.photos.map((photo) => [photo.filename, photo]));
  if (state.photos.length !== files.length) throw new StepError("internal_error", false);
  const ratings = assignAddRatings(state.photos);
  return {
    mode: "add",
    batchModel: reportedBatchModel(state, config),
    foto_tags: files.map((stem) => {
      const photo = byName.get(`${stem}.jpg`);
      if (!photo) throw new StepError("internal_error", false);
      // The internal score never leaves the worker.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { puntuacion: _score, ...fields } = photo;
      return {
        ...fields,
        rating: ratings.get(photo.filename) ?? "apoyo",
        supabase_url: publicImageUrl(config.supabaseUrl, claim.storageBasePath, stem),
      };
    }),
  };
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
    // Only when requested; an invalid title was never stored, so the key is simply absent.
    ...(claim.suggestTitle === true && state.titulo ? { titulo: state.titulo } : {}),
    tags: state.tags,
    heroica,
    model: state.model ?? config.model,
    batchModel: reportedBatchModel(state, config),
    foto_tags: files.map((stem) => {
      const photo = byName.get(`${stem}.jpg`);
      if (!photo) throw new StepError("internal_error", false);
      // The internal score never leaves the worker.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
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
  const done = completedBatches(state, claim.files, claim.batchSize);
  let processed = 0;
  for (const index of done) processed += batchStems(claim.files, claim.batchSize, index).length;
  return { phase, total: claim.files.length, processed, batchesTotal: total, batchesDone: done.size };
}

function phaseOf(step: Step): string {
  return step.kind === "batch" ? "photos" : step.kind === "tags" ? "tags" : step.kind === "editorial" ? "description" : "saving";
}

interface BatchOutput { index: number; photos: PhotoTags[]; tags: string[]; model: string; viaMain: boolean }

// Batch-model fallback shared by the batches of one step: set the first time the provider rejects the
// request for the batch model, so batches that have not called the provider yet go straight to the main model.
interface BatchModelState { fallback: boolean }

// The provider refused the request parameters (400/404/422: output_config.effort, json_schema, unknown
// model). 401/403 (auth), 413, 429/5xx and image errors are NOT parameter rejections: no fallback.
const FALLBACK_STATUSES = new Set([400, 404, 422]);
function isParameterRejection(error: unknown): error is ProviderHttpError {
  return error instanceof ProviderHttpError && FALLBACK_STATUSES.has(error.status);
}

// One batch: its images (shared download bounds), one provider call on the batch model, parsing. A
// parameter rejection for the batch model is retried once, at once, with the main model.
async function runBatch(
  claim: AnalysisClaim, index: number, config: RunConfig, fetcher: typeof fetch, context: ImageContext,
  models: BatchModelState,
): Promise<BatchOutput> {
  try {
    const stems = batchStems(claim.files, claim.batchSize, index);
    const content = [
      ...await photoBlocks(stems, claim, config, fetcher, context),
      { type: "text", text: `Lote ${index + 1} de ${batchesTotal(claim.files.length, claim.batchSize)}: ${stems.length} fotografías.` },
    ];
    const send = (model: string) => sendVision(
      { model, system: BATCH_PROMPT, content, schema: BATCH_SCHEMA, maxTokens: MAX_OUTPUT_TOKENS },
      config.apiKey, VISION_TIMEOUT_MS, fetcher,
    );
    let viaMain = models.fallback || config.batchModel === config.model;
    let response;
    try {
      response = await send(viaMain ? config.model : config.batchModel);
    } catch (error) {
      if (viaMain || !isParameterRejection(error)) throw error;
      models.fallback = true;
      viaMain = true;
      // Operator log only: status and error type, never the key or the provider message.
      console.warn(JSON.stringify({
        event: "project_photo_analysis_batch_model_fallback", jobId: claim.jobId, batch: index,
        batchModel: config.batchModel, fallbackModel: config.model, httpStatus: error.status, reason: error.reason,
      }));
      response = await send(config.model);
    }
    const parsed = parseBatch(response.text, stems);
    return {
      index, photos: parsed.photos, viaMain, model: response.model,
      tags: parsed.tags.map(normalizeTag).filter((tag): tag is string => tag !== null),
    };
  } finally {
    context.bytes?.release(); // the request has been sent (or the batch is abandoned)
  }
}

// With several failures one error represents the step: a permanent one (it fails the job anyway),
// otherwise the one that asks for the longest wait.
function representativeFailure(failures: Array<{ index: number; error: StepError }>): StepError {
  const permanent = failures.find((failure) => !failure.error.retry);
  if (permanent) return permanent.error;
  return failures.reduce((best, failure) =>
    (failure.error.diagnostic?.retryAfterSeconds ?? 0) > (best.error.diagnostic?.retryAfterSeconds ?? 0) ? failure : best).error;
}

interface BatchesOutcome { state: AnalysisState; retryDelaySeconds?: number; failedBatches?: FailedBatch[] }

// Runs the given batches concurrently (their provider calls overlap; images are downloaded through
// one bounded pool) and merges the successful ones in batch order into one checkpoint.
//  - every batch ok: all merged;
//  - NO batch succeeded: the step fails with the representative error (permanent first, else the longest
//    retry-after): same lease, SQL attempt counting, backoff and permanent-failure rules as before;
//  - some failed, only retryable errors: the successes are kept, the failed batches stay pending and run
//    again in the next step after `retryDelaySeconds` (retry-after raised backoff, capped);
//  - some failed, at least one permanent: the successes are kept AND the state carries `permanentFailure`;
//    the worker checkpoints it (the checkpoint RPC releases the lease, so the same lease cannot be used for
//    a fail afterwards) and the next claim of this job fails it at once, without calling the provider;
//  - a batch that did not fit the step's memory budget is deferred, not failed.
export async function runBatches(
  claim: AnalysisClaim, state: AnalysisState, indices: number[], config: RunConfig, fetcher: typeof fetch,
  shared: StepBytes = new StepBytes(MAX_STEP_IMAGE_BYTES),
): Promise<BatchesOutcome> {
  const images = newImageContext();
  const models: BatchModelState = { fallback: state.batchModelFallback === true };
  const settled = await Promise.allSettled(indices.map((index, position) =>
    runBatch(claim, index, config, fetcher, newImageContext(new BatchBytes(shared, position === 0), images), models)
  ));
  const succeeded: BatchOutput[] = [];
  const failures: Array<{ index: number; error: StepError }> = [];
  settled.forEach((outcome, position) => {
    if (outcome.status === "fulfilled") succeeded.push(outcome.value);
    else if (!(outcome.reason instanceof BatchDeferred)) failures.push({ index: indices[position], error: toStepError(outcome.reason) });
  });
  if (succeeded.length === 0) {
    throw failures.length > 0 ? representativeFailure(failures) : new StepError("internal_error", true);
  }
  succeeded.sort((a, b) => a.index - b.index); // merge in batch order, whatever finished first
  const analysed = new Set(succeeded.flatMap((batch) => batch.photos.map((photo) => photo.filename)));
  // Replaying a batch (lease takeover) replaces its photos instead of duplicating them.
  const photos = [...state.photos.filter((photo) => !analysed.has(photo.filename)), ...succeeded.flatMap((batch) => batch.photos)];
  // After a fallback the reported batch model is the main model (what the later batches use).
  const batchModel = models.fallback
    ? succeeded.filter((batch) => batch.viaMain).at(-1)?.model ?? config.model
    : succeeded[succeeded.length - 1].model;
  const merged: AnalysisState = {
    ...state,
    photos,
    tagCandidates: [...state.tagCandidates, ...succeeded.flatMap((batch) => batch.tags)],
    batchModel,
    ...(models.fallback ? { batchModelFallback: true } : {}),
  };
  delete merged.permanentFailure; // a marker of another job (resume) is stale
  merged.nextBatch = contiguousBatches(completedBatches(merged, claim.files, claim.batchSize));
  if (failures.length === 0) return { state: merged };
  const retryable = failures.every((failure) => failure.error.retry);
  const retryAfter = Math.max(0, ...failures.map((failure) => failure.error.diagnostic?.retryAfterSeconds ?? 0));
  if (!retryable) {
    const error = representativeFailure(failures);
    merged.permanentFailure = {
      jobId: claim.jobId, code: error.code,
      ...(error.userMessage ? { userMessage: error.userMessage } : {}),
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  }
  return {
    state: merged,
    // Retryable-only failures wait like a first attempt would (15 s, raised to retry-after, max 60 s).
    ...(retryable ? { retryDelaySeconds: retryDelaySeconds(1, retryAfter || undefined) } : {}),
    failedBatches: failures.map(({ index, error }) => ({
      index, code: error.code, retry: error.retry,
      ...(error.diagnostic?.httpStatus !== undefined ? { httpStatus: error.diagnostic.httpStatus } : {}),
      ...(error.diagnostic?.reason !== undefined ? { reason: error.diagnostic.reason } : {}),
    })),
  };
}

async function runTags(state: AnalysisState, config: RunConfig, fetcher: typeof fetch): Promise<AnalysisState> {
  const ranked = rankTags(state.tagCandidates);
  // Already a clean 8-15 set: no provider call needed.
  if (ranked.length >= TAGS_MIN && ranked.length <= TAGS_MAX) {
    return { ...state, tags: ranked.map(({ tag }) => tag) };
  }
  const response = await sendVision({
    model: config.model,
    system: TAGS_PROMPT,
    content: [{
      type: "text",
      text: JSON.stringify({
        tags_propuestos: ranked.slice(0, 80).map(({ tag, count }) => ({ tag, lotes: count })),
        descripciones_fotos: state.photos.slice(0, 30).map((photo) => photo.descripcion_corta),
      }),
    }],
    schema: TAGS_SCHEMA,
    maxTokens: MAX_OUTPUT_TOKENS,
  }, config.apiKey, TEXT_TIMEOUT_MS, fetcher);
  const data = parseJsonObject(response.text);
  if (!Array.isArray(data.tags_proyecto)) throw new StepError("invalid_response", true);
  const tags = finalizeTags(data.tags_proyecto, ranked);
  if (tags.length < TAGS_MIN) throw new StepError("invalid_response", true);
  return { ...state, tags };
}

// Project title from the editorial answer: whitespace collapsed, surrounding quotes and trailing
// periods removed (style rules the model sometimes breaks), then validated: non-empty and at
// most TITLE_MAX_CHARS characters. Anything else -> null (never truncated, never fails the job).
export function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(/\s+/gu, " ").trim()
    .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/gu, "").trim()
    .replace(/\.+$/u, "").trim();
  return title.length > 0 && [...title].length <= TITLE_MAX_CHARS ? title : null;
}

export function wordCount(value: string): number {
  return words(value);
}

export function validateDescription(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const count = words(text);
  // A failed description is a failed job: never succeed with an empty/short text.
  if (count < WORDS_MIN || count > WORDS_MAX) throw new StepError("description_failed", true);
  return text;
}

// Re-prompt data after an out-of-range description (empty when the last try was fine).
export function correctionFor(feedback: AnalysisState["descriptionFeedback"]): Record<string, unknown> {
  if (!feedback) return {};
  const direction = feedback.words < WORDS_MIN ? "demasiado corta" : "demasiado larga";
  return {
    correccion: `Tu respuesta anterior tenía ${feedback.words} palabras (${direction}). ` +
      `La descripción debe tener entre ${WORDS_MIN} y ${WORDS_MAX} palabras; apunta a unas 320.`,
    descripcion_anterior: feedback.previous,
  };
}

async function runEditorial(
  claim: AnalysisClaim, state: AnalysisState, config: RunConfig, fetcher: typeof fetch,
): Promise<AnalysisState> {
  const suggestTitle = claim.suggestTitle === true;
  const candidates = rankPhotos(state.photos).slice(0, EDITORIAL_IMAGES);
  const stems = candidates.map((photo) => photo.filename.replace(/\.jpg$/u, ""));
  const content = [
    ...await photoBlocks(stems, claim, config, fetcher, newImageContext()),
    { type: "text", text: JSON.stringify({
      tags_proyecto: state.tags ?? [],
      descripciones_cortas: candidates.map((photo) => ({ filename: photo.filename, descripcion: photo.descripcion_corta })),
      ...correctionFor(state.descriptionFeedback),
    }) },
  ];
  let response;
  try {
    response = await sendVision(
      {
        model: config.model,
        system: suggestTitle ? EDITORIAL_TITLE_PROMPT : EDITORIAL_PROMPT,
        content,
        schema: suggestTitle ? EDITORIAL_TITLE_SCHEMA : EDITORIAL_SCHEMA,
        maxTokens: MAX_OUTPUT_TOKENS,
      },
      config.apiKey, VISION_TIMEOUT_MS, fetcher,
    );
  } catch (error) {
    // An unusable answer is a description failure; provider outages keep their own code.
    if (error instanceof ProviderError && error.code === "invalid_response") throw new StepError("description_failed", true);
    throw error;
  }
  let data: Record<string, unknown>;
  try { data = parseJsonObject(response.text); } catch { throw new StepError("description_failed", true); }
  const text = typeof data.descripcion === "string" ? data.descripcion.trim() : "";
  const count = words(text);
  if (count < WORDS_MIN || count > WORDS_MAX) {
    // Wrong length: checkpoint feedback (word count) so the next claim re-prompts with
    // it instead of repeating the same request; bounded by descriptionAttempts.
    const attempts = (state.descriptionAttempts ?? 0) + 1;
    if (attempts >= MAX_DESCRIPTION_ATTEMPTS) throw new StepError("description_failed", false);
    return {
      ...state, model: response.model, descriptionAttempts: attempts,
      descriptionFeedback: { words: count, previous: text.slice(0, 6000) },
    };
  }
  const descripcion = validateDescription(text);
  const chosen = typeof data.foto_heroica === "string" ? data.foto_heroica.trim() : "";
  // The model picks among the shown candidates; anything else falls back to the top score.
  const heroica = candidates.some((photo) => photo.filename === chosen) ? chosen : candidates[0].filename;
  const done: AnalysisState = { ...state, heroica, descripcion, model: response.model };
  // An invalid title never fails the job: it is simply omitted (the client keeps an empty title).
  const titulo = suggestTitle ? cleanTitle(data.titulo) : null;
  if (titulo) done.titulo = titulo; else delete done.titulo;
  delete done.descriptionFeedback;
  delete done.descriptionAttempts;
  return done;
}

// Runs exactly one step (a step is up to `parallelBatches` batches, or tags, or editorial).
// Throws StepError/ProviderError for the worker to map.
export async function runStep(claim: AnalysisClaim, config: RunConfig, fetcher: typeof fetch = fetch): Promise<StepResult> {
  const state = readState(claim.state);
  // A previous step of this job kept its successful batches and recorded a permanent batch failure:
  // fail with that error now (no provider call); the worker's fail path keeps batch_state for the resume.
  if (state.permanentFailure && state.permanentFailure.jobId === claim.jobId) {
    const { code, userMessage, diagnostic } = state.permanentFailure;
    throw new StepError(code, false, { userMessage, diagnostic });
  }
  const mode: AnalysisMode = claim.mode === "add" ? "add" : "create";
  const parallel = config.parallelBatches;
  const step = nextStep(state, claim.files, claim.batchSize, mode, parallel);
  if (step.kind === "complete") {
    return {
      kind: "complete",
      result: mode === "add" ? buildAddResult(state, claim.files, claim, config) : buildResult(state, claim.files, claim, config),
    };
  }
  let next: AnalysisState;
  let extra: Pick<Extract<StepResult, { kind: "checkpoint" }>, "retryDelaySeconds" | "failedBatches"> = {};
  if (step.kind === "batch") {
    const { state: merged, ...rest } = await runBatches(claim, state, step.indices, config, fetcher);
    next = merged;
    extra = rest;
  } else if (step.kind === "tags") next = await runTags(state, config, fetcher);
  else next = await runEditorial(claim, state, config, fetcher);
  const following = nextStep(next, claim.files, claim.batchSize, mode, parallel);
  return { kind: "checkpoint", state: next, progress: progressFor(next, claim, phaseOf(following)), ...extra };
}
