import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
} from "@headlessui/react";
import {
  ArrowLeftIcon,
  PhotoIcon,
  PlusIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { Alert } from "@/components/shared/ui/Alert";
import { PillButton } from "@/components/shared/ui/PillButton";
import { MAX_FOLDER_IMAGES, useProgressLabels } from "../multimediaPipeline";
import { ErrorBox } from "./ErrorBox";
import { PhotoRatingIcon } from "./PhotoRatingIcon";
import { useRatingDescription } from "./useRatingDescription";
import type { PhotoRating, StoragePhoto } from "./storagePhotosService";
import type { StoragePhotosManager, UploadItem } from "./useStoragePhotos";

export type StoragePhotosView = "manage" | "add";

interface StoragePhotosModalProps {
  manager: StoragePhotosManager;
  /** `add` opens straight on the add-photos area (drop zone + file picker). */
  initialView: StoragePhotosView;
  onClose: () => void;
}

type Filter = "all" | PhotoRating;

const FILTERS: Filter[] = ["all", "heroica", "principal", "apoyo"];

const ITEM_STYLE: Record<UploadItem["status"], string> = {
  pending: "text-[#010000]/50",
  processing: "text-[#010000]",
  uploading: "text-[#010000]",
  done: "font-medium text-green-700",
  error: "text-red-700",
};

// Remove is always visible where there is no hover (touch); with a pointer it
// appears on hover and on keyboard focus.
const REMOVE_BUTTON_CLASS =
  "absolute right-1 bottom-1 inline-flex size-9 items-center justify-center rounded-full border border-[#d8e4d6]/60 bg-[#010000] text-[#d8e4d6] shadow-sm transition-opacity hover:bg-[#3a3a3a] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[#010000] disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100";

export const StoragePhotosModal: React.FC<StoragePhotosModalProps> = ({
  manager,
  initialView,
  onClose,
}) => {
  const { t } = useTranslation();
  const describe = useRatingDescription();
  const { processingLabel, analysisLabel } = useProgressLabels();
  const inputRef = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<StoragePhotosView>(initialView);
  const [filter, setFilter] = useState<Filter>("all");
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [toRemove, setToRemove] = useState<StoragePhoto | null>(null);

  const { phase, items, counts } = manager;
  const isFull = manager.storedCount >= manager.maxPhotos;
  const dropEnabled =
    phase === "idle" &&
    manager.loadState === "ready" &&
    manager.pendingStems.length === 0 &&
    !manager.busy &&
    !isFull;
  const failedItems = items.filter((item) => item.status === "error");
  const visiblePhotos =
    filter === "all"
      ? manager.photos
      : manager.photos.filter((photo) => photo.rating === filter);
  const countOf = (value: Filter) => (value === "all" ? manager.photos.length : counts[value]);
  const filterLabel = (value: Filter) =>
    value === "all"
      ? t("projects.storagePhotos.modal.all")
      : t(`projects.storagePhotos.modal.filter.${value}`);
  const glyph = (value: Filter) => (value === "heroica" ? "★ " : value === "principal" ? "● " : "");

  return (
    <Dialog
      open
      onClose={onClose}
      className="relative z-55 font-['Hanken_Grotesk',system-ui,sans-serif] text-[#010000]"
    >
      <DialogBackdrop className="fixed inset-0 bg-[#010000]/45" />
      <div className="fixed inset-0 z-10 w-screen overflow-y-auto">
        <div className="flex min-h-full items-center justify-center p-2 sm:p-4">
          <DialogPanel className="relative flex max-h-[calc(100dvh-1rem)] w-full max-w-4xl flex-col overflow-hidden rounded-[28px] border-[1.5px] border-[#010000] bg-[#d8e4d6] text-left shadow-xl sm:max-h-[calc(100dvh-2rem)]">
            <div className="flex shrink-0 items-center gap-3 border-b border-[#010000]/20 px-4 py-4 sm:px-7 sm:py-5">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[#010000]">
                <PhotoIcon className="size-5 text-white" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-xl font-semibold tracking-tight">
                  {t("projects.storagePhotos.modal.title")}
                </DialogTitle>
                <p className="mt-0.5 font-mono text-xs text-[#010000]/65">
                  {manager.storedCount}/{manager.maxPhotos}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t("projects.storagePhotos.modal.close")}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-[#010000]/40 hover:bg-[#010000] hover:text-[#d8e4d6] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[#010000]"
              >
                <XMarkIcon className="size-5" aria-hidden="true" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-5 sm:px-7">
              {manager.notice && <ErrorBox message={manager.notice} />}
              {manager.removeError && <ErrorBox message={manager.removeError} />}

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

              {/* Pending / failed analysis and running progress, in both views. */}
              {manager.pendingStems.length > 0 && phase === "idle" && (
                <div className="space-y-3 rounded-2xl border border-[#010000]/25 bg-white/30 p-4">
                  <p className="text-sm">
                    {t("projects.storagePhotos.pending", { count: manager.pendingStems.length })}
                  </p>
                  <div className="flex flex-wrap gap-3">
                    <PillButton onClick={manager.retryAnalysis} disabled={manager.discarding}>
                      {t("projects.storagePhotos.summary.retry")}
                    </PillButton>
                    <PillButton
                      variant="outline"
                      onClick={() => void manager.discardPending()}
                      disabled={manager.discarding}
                    >
                      {manager.discarding
                        ? t("projects.storagePhotos.discarding")
                        : t("projects.storagePhotos.discardPending")}
                    </PillButton>
                  </div>
                </div>
              )}

              {phase === "working" && items.length > 0 && (
                <div className="space-y-3" role="status">
                  <p className="text-sm font-medium">
                    {processingLabel(manager.processedCount, items.length, manager.pipelineEtaMs)}
                  </p>
                  <progress
                    className="h-2 w-full"
                    value={manager.processedCount}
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
                    {analysisLabel(manager.progress, manager.analysisEtaMs)}
                  </p>
                </div>
              )}

              {phase === "analysisFailed" && (
                <div className="space-y-3">
                  <ErrorBox
                    message={manager.analysisError ?? t("projects.multimedia.analysis.genericError")}
                  />
                  <p className="text-sm text-[#010000]/70">
                    {t("projects.storagePhotos.analysisFailedHint")}
                  </p>
                  <div className="flex flex-wrap gap-3">
                    <PillButton onClick={manager.retryAnalysis} disabled={manager.discarding}>
                      {t("projects.storagePhotos.summary.retry")}
                    </PillButton>
                    <PillButton
                      variant="outline"
                      onClick={() => void manager.discardPending()}
                      disabled={manager.discarding}
                    >
                      {manager.discarding
                        ? t("projects.storagePhotos.discarding")
                        : t("projects.storagePhotos.discardPending")}
                    </PillButton>
                  </div>
                </div>
              )}

              {view === "add" ? (
                <div className="space-y-4">
                  <PillButton
                    variant="outline"
                    className="min-h-10 px-4 py-2"
                    onClick={() => setView("manage")}
                  >
                    <ArrowLeftIcon className="size-4 shrink-0" aria-hidden="true" />
                    {t("projects.storagePhotos.modal.back", { count: manager.photos.length })}
                  </PillButton>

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
                    {isFull && (
                      <p className="text-xs font-medium">
                        {t("projects.storagePhotos.errors.full", { max: manager.maxPhotos })}
                      </p>
                    )}
                  </div>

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
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div
                      role="group"
                      aria-label={t("projects.storagePhotos.modal.filterLabel")}
                      className="flex flex-wrap gap-2"
                    >
                      {FILTERS.map((value) => {
                        const active = filter === value;
                        return (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setFilter(value)}
                            className={`inline-flex min-h-10 items-center rounded-full border-[1.5px] border-[#010000] px-4 text-sm font-medium focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[#010000] ${
                              active
                                ? "bg-[#010000] text-[#d8e4d6]"
                                : "hover:bg-[#010000]/10"
                            }`}
                          >
                            <span aria-hidden="true">{glyph(value)}</span>
                            {filterLabel(value)}
                            <span className="ml-1.5 font-mono text-xs">({countOf(value)})</span>
                          </button>
                        );
                      })}
                    </div>
                    <PillButton className="min-h-10 px-4 py-2" onClick={() => setView("add")}>
                      <PlusIcon className="size-4 shrink-0" aria-hidden="true" />
                      {t("projects.storagePhotos.add")}
                    </PillButton>
                  </div>

                  {manager.loadState === "ready" && manager.photos.length === 0 && (
                    <p className="text-sm text-[#010000]/65">{t("projects.storagePhotos.empty")}</p>
                  )}
                  {manager.photos.length > 0 && visiblePhotos.length === 0 && (
                    <p className="text-sm text-[#010000]/65">{t("projects.storagePhotos.modal.emptyFilter")}</p>
                  )}

                  {visiblePhotos.length > 0 && (
                    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                      {visiblePhotos.map((photo) => {
                        const isRemoving = manager.removing === photo.filename;
                        return (
                          <li
                            key={photo.filename}
                            title={[photo.filename, describe(photo.rating), photo.description]
                              .filter(Boolean)
                              .join("\n")}
                            className="group relative aspect-square min-w-0 overflow-hidden rounded-xl border border-[#010000]/20 bg-white/30"
                          >
                            <img
                              src={photo.thumbUrl}
                              alt={photo.description ? `${photo.filename}. ${photo.description}` : photo.filename}
                              loading="lazy"
                              className="size-full object-cover"
                            />
                            {photo.rating === "apoyo" ? (
                              <span className="sr-only">{describe(photo.rating)}</span>
                            ) : (
                              <PhotoRatingIcon rating={photo.rating} className="absolute top-1 left-1" />
                            )}
                            {isRemoving ? (
                              <span
                                role="status"
                                className="absolute inset-0 flex items-center justify-center bg-[#010000]/60 px-1 text-center text-xs font-medium text-[#d8e4d6]"
                              >
                                {t("projects.storagePhotos.removing")}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setToRemove(photo)}
                                disabled={!manager.canRemove || manager.busy}
                                aria-label={t("projects.storagePhotos.removeLabel", { name: photo.filename })}
                                title={t("projects.storagePhotos.removeLabel", { name: photo.filename })}
                                className={REMOVE_BUTTON_CLASS}
                              >
                                <TrashIcon className="size-4" aria-hidden="true" />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>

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
          </DialogPanel>
        </div>
      </div>
    </Dialog>
  );
};
