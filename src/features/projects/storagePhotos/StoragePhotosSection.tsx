import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ExclamationTriangleIcon,
  PhotoIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { Alert } from "@/components/shared/ui/Alert";
import { PillButton } from "@/components/shared/ui/PillButton";
import { projectLegendClassName, projectPanelClassName } from "../components/projectFormStyles";
import { MAX_FOLDER_IMAGES } from "../multimediaPipeline";
import { useStoragePhotos, type UploadItem } from "./useStoragePhotos";
import type { PhotoRating, StoragePhoto } from "./storagePhotosService";

interface StoragePhotosSectionProps {
  projectId: string;
  ownerUid: string;
  onPhotoRemoved: (urls: string[]) => void;
  registerCloseGuard?: (guard: (() => boolean) | null) => void;
}

const RATING_STYLE: Record<PhotoRating, string> = {
  heroica: "bg-[#010000] text-[#d8e4d6]",
  principal: "border border-[#010000] text-[#010000]",
  apoyo: "border border-[#010000]/35 text-[#010000]/70",
};

const ITEM_STYLE: Record<UploadItem["status"], string> = {
  pending: "text-[#010000]/50",
  processing: "text-[#010000]",
  uploading: "text-[#010000]",
  done: "font-medium text-green-700",
  error: "text-red-700",
};

const ErrorBox = ({ message }: { message: string }) => (
  <div role="alert" className="flex items-start gap-2 rounded-2xl border border-red-800/25 bg-red-50 px-4 py-3">
    <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-red-500" aria-hidden="true" />
    <p className="text-sm text-red-700">{message}</p>
  </div>
);

export const StoragePhotosSection: React.FC<StoragePhotosSectionProps> = ({
  projectId,
  ownerUid,
  onPhotoRemoved,
  registerCloseGuard,
}) => {
  const { t } = useTranslation();
  const manager = useStoragePhotos({
    projectId,
    ownerUid,
    onPhotoRemoved,
    registerCloseGuard,
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [toRemove, setToRemove] = useState<StoragePhoto | null>(null);

  const { phase, items, progress } = manager;
  const dropEnabled =
    phase === "idle" && manager.loadState === "ready" && manager.pendingStems.length === 0;
  const processedCount = items.filter(
    (item) => item.status === "done" || item.status === "error",
  ).length;
  const failedItems = items.filter((item) => item.status === "error");

  return (
    <fieldset className={projectPanelClassName}>
      <legend className={projectLegendClassName}>{t("projects.storagePhotos.title")}</legend>

      <p className="text-sm text-[#010000]/65">
        {t("projects.storagePhotos.help")}{" "}
        <span className="font-mono">
          ({manager.storedCount}/{manager.maxPhotos})
        </span>
      </p>

      {manager.loadState === "loading" && (
        <p className="text-sm text-[#010000]/65" role="status">
          {t("projects.storagePhotos.loading")}
        </p>
      )}
      {manager.loadState === "error" && (
        <div className="space-y-3">
          <ErrorBox message={t("projects.storagePhotos.errors.load")} />
          <PillButton variant="outline" onClick={() => void manager.reload()}>
            {t("projects.storagePhotos.reload")}
          </PillButton>
        </div>
      )}

      {manager.loadState === "ready" && manager.photos.length === 0 && (
        <p className="text-sm text-[#010000]/65">{t("projects.storagePhotos.empty")}</p>
      )}

      {manager.photos.length > 0 && (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-2 2xl:grid-cols-3">
          {manager.photos.map((photo) => (
            <li
              key={photo.filename}
              className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-[#010000]/20 bg-white/30"
            >
              <img
                src={photo.thumbUrl}
                alt={photo.description || photo.filename}
                loading="lazy"
                className="aspect-4/3 w-full object-cover"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-2 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${RATING_STYLE[photo.rating]}`}
                  >
                    {t(`projects.storagePhotos.rating.${photo.rating}`)}
                  </span>
                  <button
                    type="button"
                    onClick={() => setToRemove(photo)}
                    disabled={!manager.canRemove || manager.busy}
                    aria-label={t("projects.storagePhotos.removeLabel", { name: photo.filename })}
                    className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-[#010000]/40 hover:bg-[#010000] hover:text-[#d8e4d6] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[#010000] focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <TrashIcon className="size-4" aria-hidden="true" />
                  </button>
                </div>
                <p className="line-clamp-3 text-xs leading-snug text-[#010000]/75">
                  {photo.description || t("projects.storagePhotos.noDescription")}
                </p>
                <p className="truncate font-mono text-[11px] text-[#010000]/50">
                  {manager.removing === photo.filename
                    ? t("projects.storagePhotos.removing")
                    : photo.filename}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}

      {manager.removeError && <ErrorBox message={manager.removeError} />}

      {manager.pendingStems.length > 0 && phase === "idle" && (
        <div className="space-y-3 rounded-2xl border border-[#010000]/25 bg-white/30 p-4">
          <p className="text-sm">
            {t("projects.storagePhotos.pending", { count: manager.pendingStems.length })}
          </p>
          <div className="flex flex-wrap gap-3">
            <PillButton onClick={manager.retryAnalysis}>
              {t("projects.storagePhotos.analyzePending")}
            </PillButton>
            <PillButton variant="outline" onClick={() => void manager.discardPending()} disabled={manager.discarding}>
              {t("projects.storagePhotos.discardPending")}
            </PillButton>
          </div>
        </div>
      )}

      <div
        onDragOver={(event) => {
          event.preventDefault();
          if (dropEnabled) setIsDraggingOver(true);
        }}
        onDragLeave={dropEnabled ? () => setIsDraggingOver(false) : undefined}
        onDrop={(event) => {
          event.preventDefault();
          setIsDraggingOver(false);
          if (dropEnabled) manager.handleDrop(event);
        }}
        aria-disabled={!dropEnabled}
        className={`flex flex-col items-center justify-center gap-2 rounded-[28px] border-[1.5px] border-dashed px-5 py-8 text-center transition-colors ${
          dropEnabled
            ? isDraggingOver
              ? "border-[#010000] bg-[#010000]/10"
              : "border-[#010000]/50 bg-white/25"
            : "border-[#010000]/25 bg-white/15 opacity-60"
        }`}
      >
        <PhotoIcon className="h-9 w-9 text-[#010000]/45" aria-hidden="true" />
        <p className="text-sm font-semibold">{t("projects.storagePhotos.dropTitle")}</p>
        <p className="font-mono text-xs text-[#010000]/80">
          {t("projects.storagePhotos.limits", {
            max: manager.maxPhotos,
            perBatch: MAX_FOLDER_IMAGES,
          })}
        </p>
        <p className="text-xs text-[#010000]/55">{t("projects.multimedia.originalsNote")}</p>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            manager.handlePickFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <PillButton
          variant="outline"
          onClick={() => inputRef.current?.click()}
          disabled={!dropEnabled}
        >
          <PhotoIcon className="size-4 shrink-0" aria-hidden="true" />
          {t("projects.storagePhotos.add")}
        </PillButton>
      </div>

      {manager.notice && (
        <div role="alert" className="flex items-start gap-2 rounded-2xl border border-red-800/25 bg-red-50 px-4 py-3">
          <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-red-500" aria-hidden="true" />
          <p className="text-sm text-red-700">{manager.notice}</p>
        </div>
      )}

      {manager.skipped.length > 0 && (
        <details className="rounded-2xl border border-[#010000]/25 bg-white/30 px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium">
            {t("projects.multimedia.skipped", { count: manager.skipped.length })}
          </summary>
          <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto font-mono text-xs text-[#010000]/70">
            {manager.skipped.map((path) => (
              <li key={path} className="truncate">{path}</li>
            ))}
          </ul>
        </details>
      )}

      {phase === "working" && items.length > 0 && (
        <div className="space-y-3" role="status">
          <p className="text-sm font-medium">
            {t("projects.multimedia.progress", { done: processedCount, total: items.length })}
          </p>
          <progress
            className="h-2 w-full"
            value={processedCount}
            max={items.length}
            aria-label={t("projects.multimedia.progressLabel")}
          />
          <p className="text-xs text-[#010000]/65">{t("projects.storagePhotos.locked")}</p>
          <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
            {items.map((item) => (
              <li key={item.path} className={`flex justify-between gap-3 ${ITEM_STYLE[item.status]}`}>
                <span className="truncate">{item.path}</span>
                <span className="shrink-0">
                  {item.status === "error"
                    ? item.error
                    : item.status === "done"
                      ? "✓"
                      : t(`projects.multimedia.status.${item.status}`)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {phase !== "working" && failedItems.length > 0 && (
        <ul className="space-y-1 rounded-2xl border border-red-800/25 bg-red-50 px-4 py-3 text-xs text-red-700">
          {failedItems.map((item) => (
            <li key={item.path} className="truncate">
              {item.path}: {item.error}
            </li>
          ))}
        </ul>
      )}

      {phase === "analyzing" && (
        <div className="space-y-2" role="status">
          <p className="text-sm font-medium">{t("projects.storagePhotos.analyzing")}</p>
          <p className="text-xs text-[#010000]/65">
            {progress?.phase
              ? t(`projects.multimedia.analysis.phase.${progress.phase}`)
              : t("projects.multimedia.analysis.phase.queued")}
            {progress?.total
              ? ` · ${t("projects.multimedia.analysis.photos", {
                  processed: progress.processed ?? 0,
                  total: progress.total,
                })}`
              : ""}
          </p>
        </div>
      )}

      {phase === "analysisFailed" && (
        <div className="space-y-3">
          <ErrorBox message={manager.analysisError ?? t("projects.multimedia.analysis.genericError")} />
          <p className="text-sm text-[#010000]/70">{t("projects.storagePhotos.analysisFailedHint")}</p>
          <div className="flex flex-wrap gap-3">
            <PillButton onClick={manager.retryAnalysis} disabled={manager.discarding}>
              {t("projects.multimedia.analysis.retry")}
            </PillButton>
            <PillButton variant="outline" onClick={() => void manager.discardPending()} disabled={manager.discarding}>
              {manager.discarding
                ? t("projects.storagePhotos.discarding")
                : t("projects.storagePhotos.discardPending")}
            </PillButton>
          </div>
        </div>
      )}

      {toRemove && (
        <Alert
          title={t("projects.storagePhotos.removeTitle")}
          description={t("projects.storagePhotos.removeDescription", {
            name: toRemove.filename,
          })}
          onAccept={() => {
            const photo = toRemove;
            setToRemove(null);
            void manager.removePhoto(photo);
          }}
          onCancel={() => setToRemove(null)}
        />
      )}
    </fieldset>
  );
};
