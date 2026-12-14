// API failures of the project photo analysis entry. Extends the publication
// generation table (not editable from here) with the analysis-only codes.
// Only these messages may cross the API boundary: never provider/DB text.
import { failures, safeFailure } from "./publication-generation-errors.ts";

export const analysisFailures = {
  ...failures,
  invalid_project: [422, "Este proyecto no admite el análisis de fotografías.", false],
  too_many_photos: [422, "Un proyecto admite como máximo 100 fotografías. Elimina alguna antes de añadir más.", false],
  quota_exceeded: [429, "Has alcanzado el límite diario de análisis con IA. Inténtalo mañana o continúa sin IA.", false],
  analysis_not_ready: [503, "El análisis con IA no está disponible temporalmente. Inténtalo más tarde o continúa sin IA.", true],
} as const;

export type AnalysisFailureCode = keyof typeof analysisFailures;

export class AnalysisError extends Error {
  readonly code: AnalysisFailureCode;

  constructor(code: AnalysisFailureCode) {
    super(code);
    this.code = code;
  }
}

export function isAnalysisFailureCode(value: string): value is AnalysisFailureCode {
  return Object.hasOwn(analysisFailures, value);
}

export function safeAnalysisFailure(error: unknown) {
  if (error instanceof AnalysisError) {
    const [status, message, retryable] = analysisFailures[error.code];
    return { status, body: { code: error.code, message, retryable } };
  }
  return safeFailure(error);
}
