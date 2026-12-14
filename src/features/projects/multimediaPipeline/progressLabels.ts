import { useTranslation } from "react-i18next";

// Texts of the progress UI shared by the creation modal and the add-photos
// section (spec S17): current phase + estimated time remaining.

interface AnalysisProgressLike {
  phase?: string;
  total?: number;
  processed?: number;
  batchesTotal?: number;
  batchesDone?: number;
}

export const useProgressLabels = () => {
  const { t } = useTranslation();

  /** "~2 min restantes" / "~30 s restantes"; null when the estimate is unknown. */
  const formatEta = (ms: number | null | undefined): string | null => {
    if (ms == null || !Number.isFinite(ms)) return null;
    const seconds = Math.max(0, ms) / 1000;
    const value =
      seconds < 60
        ? { key: "etaSeconds", value: Math.max(5, Math.ceil(seconds / 5) * 5) }
        : { key: "etaMinutes", value: Math.ceil(seconds / 60) };
    return t("projects.multimedia.pipeline.eta", {
      time: t(`projects.multimedia.pipeline.${value.key}`, { value: value.value }),
    });
  };

  /** "Procesando y subiendo 3/12 · ~2 min restantes" */
  const processingLabel = (done: number, total: number, etaMs: number | null) =>
    [t("projects.multimedia.pipeline.working", { done, total }), formatEta(etaMs)]
      .filter(Boolean)
      .join(" · ");

  /** "Analizando con IA · lote 2 de 5 · 8 de 40 fotos · ~1 min restantes" */
  const analysisLabel = (
    progress: AnalysisProgressLike | null,
    etaMs: number | null,
  ) => {
    const phase = progress?.phase ?? "queued";
    const parts: Array<string | null> = [];
    if (phase === "photos" && progress?.batchesTotal) {
      parts.push(
        t("projects.multimedia.analysis.batch", {
          current: Math.min((progress.batchesDone ?? 0) + 1, progress.batchesTotal),
          total: progress.batchesTotal,
        }),
      );
    } else {
      parts.push(t(`projects.multimedia.analysis.phase.${phase}`));
    }
    if (phase === "photos" && progress?.total) {
      parts.push(
        t("projects.multimedia.analysis.photos", {
          processed: progress.processed ?? 0,
          total: progress.total,
        }),
      );
    }
    parts.push(formatEta(etaMs));
    return parts.filter(Boolean).join(" · ");
  };

  return { formatEta, processingLabel, analysisLabel };
};
