import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "@/helpers/supabase";
import { MAX_PROJECT_IMAGES } from "@/redux/actions/ProjectActions";
import type { ProjectDataProps, ProjectImageData } from "@/types";

// Client of the backend contract in docs/project-photo-analysis.md (S7).

export type AnalysisStatus = "queued" | "running" | "succeeded" | "failed";

export interface AnalysisProgress {
  phase?: "queued" | "photos" | "tags" | "description" | "saving" | "done";
  total?: number;
  processed?: number;
  batchesTotal?: number;
  batchesDone?: number;
}

export interface AnalysisFotoTag {
  filename: string;
  rating: "heroica" | "principal" | "apoyo";
  supabase_url?: string;
  descripcion_corta?: string;
}

export interface AnalysisResult {
  /** Only with `suggestTitle` (S16); absent when the AI title was invalid. */
  titulo?: string;
  descripcion: string;
  tags: string[];
  heroica: string;
  foto_tags: AnalysisFotoTag[];
}

export interface AnalysisJob {
  id: string;
  project_id: number | string;
  status: AnalysisStatus;
  progress: AnalysisProgress | null;
  result: AnalysisResult | null;
  error_code: string | null;
  error: string | null;
  /** Changes on every claim/checkpoint/failure of the worker: the liveness signal. */
  updated_at: string;
}

export const ANALYSIS_POLL_INTERVAL_MS = 3000;
/**
 * A queued/running job whose `updated_at` does not change for this long is
 * treated as stuck (a healthy step takes under 2 minutes, a retry backoff 1).
 */
export const ANALYSIS_STALL_TIMEOUT_MS = 3 * 60 * 1000;

const JOB_COLUMNS =
  "id, project_id, status, progress, result, error_code, error, files, storage_base_path, updated_at, completed_at";

const FALLBACK_START_ERROR = "No se pudo iniciar el análisis.";

/** Start failure with the server's error code (e.g. `quota_exceeded`, `analysis_not_ready`). */
export class AnalysisStartError extends Error {
  readonly code?: string;
  readonly retryable: boolean;

  constructor(message: string, code?: string, retryable = true) {
    super(message);
    this.name = "AnalysisStartError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** Starts (or reuses) the analysis job for the given stems and returns its id. */
export async function startProjectPhotoAnalysis(
  projectId: string,
  fileStems: string[],
  mode?: "add",
  options: { suggestTitle?: boolean } = {},
): Promise<string> {
  // `mode: "add"` (S14) analyses only the new photos of an existing project.
  // `suggestTitle` (S16) is create-mode only: the result may carry `titulo`.
  const body: Record<string, unknown> = { projectId, fileStems };
  if (mode) body.mode = mode;
  if (options.suggestTitle && !mode) body.suggestTitle = true;
  const { data, error } = await supabase.functions.invoke(
    "analyze-project-photos",
    { body },
  );

  if (error) {
    let message = FALLBACK_START_ERROR;
    let code: string | undefined;
    let retryable = true;
    if (error instanceof FunctionsHttpError) {
      const body = (await error.context.json().catch(() => null)) as {
        message?: string;
        code?: string;
        retryable?: boolean;
      } | null;
      if (body?.message) message = body.message;
      if (typeof body?.code === "string") code = body.code;
      if (typeof body?.retryable === "boolean") retryable = body.retryable;
    }
    throw new AnalysisStartError(message, code, retryable);
  }

  const jobId = (data as { jobId?: string } | null)?.jobId;
  if (!jobId) throw new Error(FALLBACK_START_ERROR);
  return jobId;
}

export async function fetchAnalysisJob(jobId: string): Promise<AnalysisJob> {
  // select("*") is rejected by the column grants: list the columns.
  const { data, error } = await supabase
    .from("project_photo_analysis_jobs")
    .select(JOB_COLUMNS)
    .eq("id", jobId)
    .single();
  if (error) throw error;
  return data as unknown as AnalysisJob;
}

/**
 * An AI draft whose analysis finished but whose form was never saved (tab closed
 * or reloaded after the upload): still a Storage draft with no description,
 * keywords or publication images.
 */
export function isUnappliedAiDraft(project: ProjectDataProps): boolean {
  return (
    project.photo_storage === "storage" &&
    project.state === "draft" &&
    !project.description?.trim() &&
    !project.keywords?.trim() &&
    (project.image_data?.length ?? 0) === 0
  );
}

/** Result of the project's latest create-mode analysis, or null unless it succeeded. */
export async function fetchLatestCreateAnalysisResult(
  projectId: string,
): Promise<AnalysisResult | null> {
  const { data, error } = await supabase
    .from("project_photo_analysis_jobs")
    .select("status, result")
    .eq("project_id", projectId)
    .eq("mode", "create")
    .eq("status", "succeeded")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const job = data as { status: AnalysisStatus; result: AnalysisResult | null } | null;
  return job?.status === "succeeded" && job.result?.descripcion ? job.result : null;
}

/** Form fields of an unapplied AI draft, filled from its analysis (same rules as creation). */
export function buildRecoveredFields(
  project: ProjectDataProps,
  result: AnalysisResult,
): Pick<ProjectDataProps, "title" | "description" | "keywords" | "image_data"> {
  return {
    title: project.title?.trim() ? project.title : (result.titulo?.trim().slice(0, 80) ?? ""),
    description: result.descripcion,
    keywords: result.tags.join(", "),
    image_data: selectProjectImages(result),
  };
}

/** Heroica first, then principales; capped at the project image limit. */
export function selectProjectImages(result: AnalysisResult): ProjectImageData[] {
  const rank = (rating: string) =>
    rating === "heroica" ? 0 : rating === "principal" ? 1 : 2;
  return result.foto_tags
    .filter(
      (tag) =>
        tag.supabase_url && (tag.rating === "heroica" || tag.rating === "principal"),
    )
    .sort((a, b) => rank(a.rating) - rank(b.rating))
    .slice(0, MAX_PROJECT_IMAGES)
    .map((tag) => ({ url: tag.supabase_url as string, status: "pending" as const }));
}

export interface DraftPrefillInput {
  projectId: string;
  ownerUid: string;
  /** Folder name, or '' for loose images (the AI title in `result.titulo` is used then). */
  title: string;
  year?: string;
  web?: string;
  result?: AnalysisResult | null;
}

/** Form data of the draft: AI output when available, otherwise title/year/web only. */
export function buildDraftPrefill({
  projectId,
  ownerUid,
  title,
  year,
  web,
  result,
}: DraftPrefillInput): ProjectDataProps {
  // A dropped folder keeps its name (no suggestion is requested for it). With
  // loose images the title is the AI suggestion, or '' so the user must type one.
  const suggested = result?.titulo?.trim().slice(0, 80) ?? "";
  return {
    id: projectId,
    user: ownerUid,
    title: title || suggested,
    state: "draft",
    photo_storage: "storage",
    description: result?.descripcion ?? "",
    keywords: result ? result.tags.join(", ") : "",
    weblink: web ?? "",
    year: year ?? "",
    image_data: result ? selectProjectImages(result) : [],
  };
}
