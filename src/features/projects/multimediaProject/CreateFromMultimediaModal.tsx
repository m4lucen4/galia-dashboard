import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
} from "@headlessui/react";
import {
  ExclamationTriangleIcon,
  FolderArrowDownIcon,
  XCircleIcon,
} from "@heroicons/react/24/outline";
import { PillButton } from "@/components/shared/ui/PillButton";
import type { ProjectDataProps, UserDataProps } from "@/types";
import { UserSearchSelector } from "../components/UserSearchSelector";
import { MAX_FOLDER_IMAGES } from "../multimediaPipeline";
import {
  useMultimediaProject,
  type PhotoItemStatus,
} from "./useMultimediaProject";

interface CreateFromMultimediaModalProps {
  /** Signed-in user. Admins pick the owner of the project among `users`. */
  user: UserDataProps;
  users: UserDataProps[];
  /** The draft is ready: the caller opens it in the project form. */
  onReady: (draft: ProjectDataProps) => void;
  /** Nothing is left to do here (no draft was created, or it was deleted). */
  onClose: () => void;
}

const STATUS_STYLE: Record<PhotoItemStatus, string> = {
  pending: "text-[#010000]/50",
  processing: "text-[#010000]",
  uploading: "text-[#010000]",
  done: "font-medium text-green-700",
  error: "text-red-700",
};

const Spinner = () => (
  <svg
    className="h-5 w-5 shrink-0 animate-spin text-[#010000]/70"
    xmlns="http://www.w3.org/2000/svg"
    fill="none"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
  </svg>
);

export const CreateFromMultimediaModal: React.FC<CreateFromMultimediaModalProps> = ({
  user,
  users,
  onReady,
  onClose,
}) => {
  const { t } = useTranslation();
  const isAdmin = user.role === "admin";
  const [selectedOwnerUid, setSelectedOwnerUid] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const owner = isAdmin
    ? (users.find((entry) => entry.uid === selectedOwnerUid) ?? null)
    : user;

  const project = useMultimediaProject({ owner, onReady, onFinished: onClose });
  const {
    phase,
    isLocked,
    items,
    skipped,
    progress,
    succeededCount,
    failedItems,
  } = project;

  const hasDraft = phase !== "select";
  const dropEnabled =
    phase === "select" && owner !== null && !project.isReading;
  const processedCount = items.filter(
    (item) => item.status === "done" || item.status === "error",
  ).length;

  // Esc / backdrop only close an empty modal: with a draft the user must choose explicitly.
  const handleDialogClose = () => {
    if (!hasDraft) onClose();
  };

  return (
    <Dialog
      open
      onClose={handleDialogClose}
      className="relative z-55 font-['Hanken_Grotesk'] text-[#010000]"
    >
      <DialogBackdrop className="fixed inset-0 bg-[#010000]/45" />
      <div className="fixed inset-0 z-10 w-screen overflow-y-auto [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&_button]:focus-visible:outline-[#010000]">
        <div className="flex min-h-full items-center justify-center p-4">
          <DialogPanel className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-3xl flex-col overflow-hidden rounded-[28px] border-[1.5px] border-[#010000] bg-[#d8e4d6] text-left shadow-xl">
            <div className="shrink-0 border-b border-[#010000]/20 px-5 py-5 sm:px-7">
              <div className="flex items-center gap-3">
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[#010000]">
                  <FolderArrowDownIcon className="size-5 text-white" aria-hidden="true" />
                </div>
                <div>
                  <DialogTitle className="text-xl font-semibold tracking-tight">
                    {t("projects.multimedia.title")}
                  </DialogTitle>
                  <p className="mt-1 text-sm leading-relaxed text-[#010000]/65">
                    {t("projects.multimedia.description")}
                  </p>
                </div>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-5 sm:px-7">
              {phase === "select" && (
                <>
                  {isAdmin && (
                    <div className="space-y-2">
                      <p className="text-sm text-[#010000]/70">
                        {t("projects.multimedia.ownerHint")}
                      </p>
                      <UserSearchSelector
                        users={users}
                        selectedUser={selectedOwnerUid}
                        onUserSelect={setSelectedOwnerUid}
                        includeAllRoles
                      />
                    </div>
                  )}

                  <div
                    // preventDefault even when disabled, so a folder dropped before
                    // choosing the owner is ignored instead of opened by the browser.
                    onDragOver={(event) => {
                      event.preventDefault();
                      if (dropEnabled) setIsDraggingOver(true);
                    }}
                    onDragLeave={dropEnabled ? () => setIsDraggingOver(false) : undefined}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (!dropEnabled) return;
                      setIsDraggingOver(false);
                      project.handleDrop(event);
                    }}
                    aria-disabled={!dropEnabled}
                    aria-busy={project.isReading}
                    className={`flex flex-col items-center justify-center rounded-[28px] border-[1.5px] border-dashed px-5 py-10 text-center transition-colors sm:py-14 ${
                      dropEnabled
                        ? isDraggingOver
                          ? "border-[#010000] bg-[#010000]/10"
                          : "border-[#010000]/50 bg-white/25"
                        : "cursor-not-allowed border-[#010000]/25 bg-white/15 opacity-50"
                    }`}
                  >
                    <FolderArrowDownIcon
                      className={`mb-3 h-12 w-12 ${isDraggingOver ? "text-[#010000]" : "text-[#010000]/45"}`}
                      aria-hidden="true"
                    />
                    <p className="text-base font-semibold">
                      {t("projects.multimedia.dropTitle")}
                    </p>
                    <p className="mt-2 text-sm text-[#010000]/65">
                      {t("projects.multimedia.dropHint")}
                    </p>
                    <div className="mt-4 flex flex-col items-center gap-2">
                      <span className="text-xs text-[#010000]/55">
                        {t("projects.multimedia.or")}
                      </span>
                      {/* Visible picker for phones and for people who do not drag.
                          Plain multi-file input: no webkitdirectory (not on mobile). */}
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept="image/jpeg,image/png,image/webp"
                        className="hidden"
                        tabIndex={-1}
                        onChange={(event) => {
                          project.handleFilesSelected(event.target.files);
                          // Lets the same selection be chosen again after an error.
                          event.target.value = "";
                        }}
                      />
                      <PillButton
                        type="button"
                        variant="outline"
                        disabled={!dropEnabled}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        {t("projects.multimedia.pickImages")}
                      </PillButton>
                    </div>
                    <p className="mt-4 font-mono text-xs text-[#010000]/80">
                      {t("projects.multimedia.limits", { max: MAX_FOLDER_IMAGES })}
                    </p>
                    <p className="mt-2 text-xs text-[#010000]/55">
                      {t("projects.multimedia.originalsNote")}
                    </p>
                    {isAdmin && !owner && (
                      <p className="mt-3 text-xs font-medium text-[#010000]/70">
                        {t("projects.multimedia.selectOwnerFirst")}
                      </p>
                    )}
                  </div>
                </>
              )}

              {project.dropError && (
                <div role="alert" className="flex items-start gap-2 rounded-2xl border border-red-800/25 bg-red-50 px-4 py-3">
                  <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-red-500" aria-hidden="true" />
                  <p className="text-sm text-red-700">{project.dropError}</p>
                </div>
              )}

              {skipped.length > 0 && (
                <details className="rounded-2xl border border-[#010000]/25 bg-white/30 px-4 py-3 text-sm">
                  <summary className="cursor-pointer font-medium">
                    {t("projects.multimedia.skipped", { count: skipped.length })}
                  </summary>
                  <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto font-mono text-xs text-[#010000]/70">
                    {skipped.map((path) => (
                      <li key={path} className="truncate">{path}</li>
                    ))}
                  </ul>
                </details>
              )}

              {hasDraft && (
                <div className="space-y-4">
                  <p className="text-sm">
                    {project.isLoose ? (
                      <span className="font-medium">
                        {t("projects.multimedia.looseImages", { count: items.length })}
                      </span>
                    ) : (
                      <>
                        <span className="text-[#010000]/65">{t("projects.multimedia.folder")}: </span>
                        <span className="font-mono font-medium">{project.folderName}</span>
                      </>
                    )}
                  </p>

                  {phase === "working" && (
                    <div className="space-y-2 rounded-2xl border border-amber-800/25 bg-amber-50 px-4 py-3">
                      <div className="flex items-start gap-2">
                        <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                        <p className="text-sm font-medium text-amber-800">
                          {t("projects.multimedia.locked")}
                        </p>
                      </div>
                      <progress
                        className="h-1.5 w-full"
                        max={items.length}
                        value={processedCount}
                        aria-label={t("projects.multimedia.progressLabel")}
                      />
                      <p className="font-mono text-xs text-amber-800">
                        {t("projects.multimedia.progress", {
                          done: processedCount,
                          total: items.length,
                        })}
                      </p>
                    </div>
                  )}

                  <ul className="max-h-56 space-y-1.5 overflow-y-auto rounded-2xl border border-[#010000]/20 bg-white/25 p-4 text-xs">
                    {items.map((item) => (
                      <li key={item.path} className="flex items-center justify-between gap-3">
                        <span className="min-w-0 truncate font-mono text-[#010000]/75">{item.path}</span>
                        <span className={`shrink-0 ${STATUS_STYLE[item.status]}`}>
                          {item.status === "error"
                            ? `✗ ${item.error ?? ""}`
                            : item.status === "done"
                              ? "✓"
                              : t(`projects.multimedia.status.${item.status}`)}
                        </span>
                      </li>
                    ))}
                  </ul>

                  {phase === "needsDecision" && (
                    <div role="alert" className="space-y-2 rounded-[28px] border border-red-800/25 bg-red-50 p-5">
                      <div className="flex items-center gap-2">
                        <XCircleIcon className="h-5 w-5 shrink-0 text-red-500" aria-hidden="true" />
                        <p className="text-sm font-semibold text-red-700">
                          {t("projects.multimedia.failedTitle", { count: failedItems.length })}
                        </p>
                      </div>
                      <p className="text-sm text-red-700">
                        {succeededCount > 0
                          ? t("projects.multimedia.failedHint", { ok: succeededCount })
                          : t("projects.multimedia.allFailed")}
                      </p>
                    </div>
                  )}

                  {phase === "analyzing" && (
                    <div className="flex items-center gap-3 rounded-[28px] border border-[#010000]/25 bg-white/25 px-5 py-4" role="status">
                      <Spinner />
                      <div>
                        <p className="text-base font-semibold">
                          {t("projects.multimedia.analysis.title")}
                        </p>
                        <p className="mt-1 text-sm text-[#010000]/65">
                          {t(`projects.multimedia.analysis.phase.${progress?.phase ?? "queued"}`)}
                          {progress?.total
                            ? ` · ${t("projects.multimedia.analysis.photos", {
                                processed: progress.processed ?? 0,
                                total: progress.total,
                              })}`
                            : ""}
                        </p>
                        <p className="mt-1 text-xs text-[#010000]/55">
                          {t("projects.multimedia.analysis.hint")}
                        </p>
                      </div>
                    </div>
                  )}

                  {phase === "analysisFailed" && (
                    <div role="alert" className="space-y-2 rounded-[28px] border border-red-800/25 bg-red-50 p-5">
                      <div className="flex items-center gap-2">
                        <XCircleIcon className="h-5 w-5 shrink-0 text-red-500" aria-hidden="true" />
                        <p className="text-sm font-semibold text-red-700">
                          {t("projects.multimedia.analysis.failedTitle")}
                        </p>
                      </div>
                      <p className="text-sm text-red-700">{project.analysisError}</p>
                      {project.canRetryAnalysis && (
                        <p className="text-xs text-red-700/80">
                          {t("projects.multimedia.analysis.failedHint")}
                        </p>
                      )}
                    </div>
                  )}

                  {phase === "discarding" && (
                    <div className="flex items-center gap-3 rounded-[28px] border border-[#010000]/25 bg-white/25 px-5 py-4" role="status">
                      <Spinner />
                      <p className="text-sm font-medium">{t("projects.multimedia.discarding")}</p>
                    </div>
                  )}

                  {phase === "discardFailed" && (
                    <div role="alert" className="space-y-2 rounded-[28px] border border-red-800/25 bg-red-50 p-5">
                      <div className="flex items-center gap-2">
                        <XCircleIcon className="h-5 w-5 shrink-0 text-red-500" aria-hidden="true" />
                        <p className="text-sm font-semibold text-red-700">
                          {t("projects.multimedia.discardFailedTitle")}
                        </p>
                      </div>
                      <p className="text-sm text-red-700">{project.discardError}</p>
                      <p className="text-xs text-red-700/80">
                        {t("projects.multimedia.discardFailedHint")}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap justify-end gap-3 border-t border-[#010000]/20 px-5 py-4 sm:px-7">
              {phase === "select" && (
                <PillButton variant="outline" onClick={onClose}>
                  {t("projects.multimedia.close")}
                </PillButton>
              )}
              {phase === "working" && (
                <PillButton variant="outline" disabled>
                  {t("projects.multimedia.working")}
                </PillButton>
              )}
              {phase === "needsDecision" && (
                <>
                  <PillButton variant="outline" onClick={() => void project.discard()}>
                    {t("projects.multimedia.cancelAndDelete")}
                  </PillButton>
                  {succeededCount > 0 && (
                    <PillButton onClick={project.continueWithSuccessful}>
                      {t("projects.multimedia.continueWithSuccessful", { count: succeededCount })}
                    </PillButton>
                  )}
                </>
              )}
              {phase === "analyzing" && (
                <PillButton variant="outline" onClick={() => void project.discard()}>
                  {t("projects.multimedia.cancelAndDelete")}
                </PillButton>
              )}
              {phase === "analysisFailed" && (
                <>
                  <PillButton variant="outline" onClick={() => void project.discard()}>
                    {t("projects.multimedia.cancelAndDelete")}
                  </PillButton>
                  <PillButton variant="outline" onClick={project.continueWithoutAi}>
                    {t("projects.multimedia.analysis.continueWithoutAi")}
                  </PillButton>
                  {project.canRetryAnalysis && (
                    <PillButton onClick={project.retryAnalysis}>
                      {t("projects.multimedia.analysis.retry")}
                    </PillButton>
                  )}
                </>
              )}
              {phase === "discarding" && (
                <PillButton variant="outline" disabled>
                  {t("projects.multimedia.discarding")}
                </PillButton>
              )}
              {phase === "discardFailed" && (
                <>
                  <PillButton variant="outline" onClick={project.keepDraftAndClose}>
                    {t("projects.multimedia.closeKeepingDraft")}
                  </PillButton>
                  <PillButton onClick={() => void project.discard()}>
                    {t("projects.multimedia.retryDiscard")}
                  </PillButton>
                </>
              )}
            </div>
            {isLocked && <span className="sr-only" aria-live="polite">{t("projects.multimedia.locked")}</span>}
          </DialogPanel>
        </div>
      </div>
    </Dialog>
  );
};
