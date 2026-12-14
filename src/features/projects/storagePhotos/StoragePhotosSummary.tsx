import { useTranslation } from "react-i18next";
import { PillButton } from "@/components/shared/ui/PillButton";
import { useProgressLabels } from "../multimediaPipeline";
import { ErrorBox } from "./ErrorBox";
import type { StoragePhotosManager } from "./useStoragePhotos";

interface StoragePhotosSummaryProps {
  manager: StoragePhotosManager;
  /** Opens the management modal (`add` = straight to the add-photos view). */
  onOpen: (view: "manage" | "add") => void;
  /** While the modal is open it shows the notices itself. */
  modalOpen: boolean;
}

/**
 * Spec S18: the whole photo manager in the form is one line, "Fotos del
 * proyecto: N · ★ X heroica · ● Y principales" + "Gestionar fotos", or a short
 * status (uploading, analysing, pending analysis, removing) with its action.
 */
export const StoragePhotosSummary: React.FC<StoragePhotosSummaryProps> = ({
  manager,
  onOpen,
  modalOpen,
}) => {
  const { t } = useTranslation();
  const { processingLabel, analysisLabel } = useProgressLabels();
  const { phase, loadState, counts, pendingStems } = manager;

  let text: string;
  let action: React.ReactNode = null;
  const retry = (
    <PillButton
      className="min-h-10 px-4 py-2"
      onClick={manager.retryAnalysis}
      disabled={manager.discarding}
    >
      {t("projects.storagePhotos.summary.retry")}
    </PillButton>
  );

  if (phase === "working") {
    text = processingLabel(manager.processedCount, manager.items.length, manager.pipelineEtaMs);
    action = (
      <PillButton variant="outline" className="min-h-10 px-4 py-2" onClick={() => onOpen("add")}>
        {t("projects.storagePhotos.summary.viewProgress")}
      </PillButton>
    );
  } else if (phase === "analyzing") {
    text = analysisLabel(manager.progress, manager.analysisEtaMs);
    action = (
      <PillButton variant="outline" className="min-h-10 px-4 py-2" onClick={() => onOpen("add")}>
        {t("projects.storagePhotos.summary.viewProgress")}
      </PillButton>
    );
  } else if (manager.discarding) {
    text = t("projects.storagePhotos.discarding");
  } else if (manager.removing) {
    text = t("projects.storagePhotos.summary.removing");
  } else if (phase === "analysisFailed") {
    text = t("projects.storagePhotos.summary.failed");
    action = retry;
  } else if (pendingStems.length > 0) {
    text = t("projects.storagePhotos.summary.pending");
    action = retry;
  } else if (loadState === "loading") {
    text = t("projects.storagePhotos.loading");
  } else if (loadState === "error") {
    text = t("projects.storagePhotos.errors.load");
    action = (
      <PillButton variant="outline" className="min-h-10 px-4 py-2" onClick={() => void manager.reload()}>
        {t("projects.storagePhotos.reload")}
      </PillButton>
    );
  } else {
    text = [
      t("projects.storagePhotos.summary.label", { count: manager.photos.length }),
      t("projects.storagePhotos.summary.heroica", { count: counts.heroica }),
      t("projects.storagePhotos.summary.principal", { count: counts.principal }),
    ].join(" · ");
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-2xl border border-[#010000]/20 bg-white/30 px-4 py-3">
        <p className="min-w-0 text-sm font-medium" role="status">
          {text}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {action}
          <PillButton
            variant="outline"
            className="min-h-10 px-4 py-2"
            onClick={() => onOpen("manage")}
            disabled={loadState === "loading"}
          >
            {t("projects.storagePhotos.summary.manage")}
          </PillButton>
        </div>
      </div>
      {!modalOpen && manager.notice && <ErrorBox message={manager.notice} />}
      {!modalOpen && manager.removeError && <ErrorBox message={manager.removeError} />}
    </div>
  );
};
