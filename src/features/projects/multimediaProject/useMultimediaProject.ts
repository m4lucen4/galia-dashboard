import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppDispatch } from "@/redux/hooks";
import {
  addMultimediaDraft,
  discardMultimediaDraft,
} from "@/redux/actions/ProjectActions";
import type { ProjectDataProps, UserDataProps } from "@/types";
import {
  MAX_FOLDER_IMAGES,
  buildFileStem,
  processPhoto,
  readDirectoryEntry,
  readPhotoMetadata,
  selectFolderImages,
  type FolderFile,
  type PhotoMetadata,
} from "../multimediaPipeline";
import {
  ANALYSIS_POLL_INTERVAL_MS,
  ANALYSIS_STALL_TIMEOUT_MS,
  AnalysisStartError,
  buildDraftPrefill,
  fetchAnalysisJob,
  startProjectPhotoAnalysis,
  type AnalysisProgress,
  type AnalysisResult,
} from "./projectPhotoAnalysis";
import { getProjectStoragePath, uploadPhotoVersions } from "./projectStorage";

export type MultimediaPhase =
  | "select"
  | "working"
  | "needsDecision"
  | "analyzing"
  | "analysisFailed"
  | "discarding"
  | "discardFailed";

export type PhotoItemStatus =
  | "pending"
  | "processing"
  | "uploading"
  | "done"
  | "error";

export interface PhotoItem {
  path: string;
  status: PhotoItemStatus;
  error?: string;
}

interface UseMultimediaProjectProps {
  /** Owner of the project and of its Storage folder (the user, or the target user for an admin). */
  owner: UserDataProps | null;
  /** The draft is ready to be edited in the project form (it is NOT discarded). */
  onReady: (draft: ProjectDataProps) => void;
  /** The modal can close: nothing was created, the draft was deleted, or the user chose to keep it. */
  onFinished: () => void;
}

interface DraftContext {
  projectId: string;
  ownerUid: string;
  title: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

const MAX_POLL_FAILURES = 5;

export const useMultimediaProject = ({
  owner,
  onReady,
  onFinished,
}: UseMultimediaProjectProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();

  const [phase, setPhase] = useState<MultimediaPhase>("select");
  const [dropError, setDropError] = useState<string | null>(null);
  const [folderName, setFolderName] = useState("");
  const [items, setItems] = useState<PhotoItem[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  // False when starting again cannot help (e.g. the daily quota is used up).
  const [canRetryAnalysis, setCanRetryAnalysis] = useState(true);
  const [discardError, setDiscardError] = useState<string | null>(null);

  const draftRef = useRef<DraftContext | null>(null);
  const metadataRef = useRef<PhotoMetadata>({});
  const stemsRef = useRef<string[]>([]);
  // Incremented to cancel an in-flight polling loop (discard, unmount, new run).
  const runRef = useRef(0);

  useEffect(
    () => () => {
      runRef.current += 1;
    },
    [],
  );

  const isLocked = phase === "working" || phase === "discarding";

  // Closing the tab while a draft exists (uploading, deciding, analysing or
  // after a failure) would leave an orphan draft behind.
  const hasPendingDraft = phase !== "select";
  useEffect(() => {
    if (!hasPendingDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasPendingDraft]);

  const updateItem = (index: number, patch: Partial<PhotoItem>) =>
    setItems((previous) =>
      previous.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );

  const finishWithPrefill = useCallback(
    (result: AnalysisResult | null) => {
      const draft = draftRef.current;
      if (!draft) return;
      runRef.current += 1;
      onReady(
        buildDraftPrefill({
          projectId: draft.projectId,
          ownerUid: draft.ownerUid,
          title: draft.title,
          year: metadataRef.current.year,
          web: metadataRef.current.web,
          result,
        }),
      );
    },
    [onReady],
  );

  const startAnalysis = useCallback(
    async (stems: string[]) => {
      const draft = draftRef.current;
      if (!draft) return;
      const run = ++runRef.current;
      const cancelled = () => runRef.current !== run;

      setPhase("analyzing");
      setProgress(null);
      setAnalysisError(null);
      setCanRetryAnalysis(true);

      const fail = (message: string, retryable = true) => {
        setAnalysisError(message);
        setCanRetryAnalysis(retryable);
        setPhase("analysisFailed");
      };

      let jobId: string;
      try {
        jobId = await startProjectPhotoAnalysis(draft.projectId, stems);
      } catch (error) {
        if (!cancelled()) {
          fail(
            errorText(error, t("projects.multimedia.analysis.startError")),
            error instanceof AnalysisStartError ? error.retryable : true,
          );
        }
        return;
      }

      let consecutiveFailures = 0;
      // Liveness: the worker bumps updated_at on every step. No change for
      // ANALYSIS_STALL_TIMEOUT_MS means a lost wake or a dead worker; the retry
      // button calls the entry again, which re-wakes (or replaces) the job.
      let lastUpdatedAt: string | null = null;
      let lastChangeAt = Date.now();
      while (!cancelled()) {
        try {
          const job = await fetchAnalysisJob(jobId);
          if (cancelled()) return;
          consecutiveFailures = 0;
          setProgress(job.progress);
          if (job.updated_at !== lastUpdatedAt) {
            lastUpdatedAt = job.updated_at;
            lastChangeAt = Date.now();
          }

          if (job.status === "succeeded" && job.result) {
            finishWithPrefill(job.result);
            return;
          }
          if (job.status === "succeeded" || job.status === "failed") {
            fail(job.error ?? t("projects.multimedia.analysis.genericError"));
            return;
          }
          if (Date.now() - lastChangeAt > ANALYSIS_STALL_TIMEOUT_MS) {
            fail(t("projects.multimedia.analysis.stalled"));
            return;
          }
        } catch {
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_POLL_FAILURES) {
            if (!cancelled()) fail(t("projects.multimedia.analysis.pollError"));
            return;
          }
        }
        await sleep(ANALYSIS_POLL_INTERVAL_MS);
      }
    },
    [finishWithPrefill, t],
  );

  const processFolder = async (
    files: FolderFile[],
    name: string,
    target: UserDataProps,
  ) => {
    setPhase("working");
    setFolderName(name);
    setItems(files.map(({ relativePath }) => ({ path: relativePath, status: "pending" })));

    // The draft goes first: its id names the Storage folder and the files (S4).
    const created = await dispatch(
      addMultimediaDraft({ title: name, ownerUid: target.uid }),
    );
    if (!addMultimediaDraft.fulfilled.match(created)) {
      setItems([]);
      setPhase("select");
      setDropError(t("projects.multimedia.errors.createDraft"));
      return;
    }

    const { projectId } = created.payload;
    draftRef.current = { projectId, ownerUid: target.uid, title: name };
    metadataRef.current = {};
    const basePath = getProjectStoragePath(target.uid, projectId);
    const stems: string[] = [];
    let failed = 0;

    for (const [index, { file }] of files.entries()) {
      updateItem(index, { status: "processing" });
      try {
        // EXIF must be read from the original: re-encoding drops it.
        if (!metadataRef.current.year || !metadataRef.current.web) {
          const metadata = await readPhotoMetadata(file);
          metadataRef.current = {
            year: metadataRef.current.year ?? metadata.year,
            web: metadataRef.current.web ?? metadata.web,
          };
        }
        const stem = buildFileStem(projectId, index, target.odoo_id);
        const processed = await processPhoto(file, stem);
        updateItem(index, { status: "uploading" });
        await uploadPhotoVersions(basePath, stem, processed);
        stems.push(stem);
        updateItem(index, { status: "done" });
      } catch (error) {
        failed += 1;
        updateItem(index, {
          status: "error",
          error: errorText(error, t("projects.multimedia.errors.fileFailed")),
        });
      }
    }

    stemsRef.current = stems;
    if (failed === 0) {
      await startAnalysis(stems);
    } else {
      setPhase("needsDecision");
    }
  };

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDropError(null);
    if (!owner || phase !== "select") return;

    const entries = Array.from(event.dataTransfer.items);
    if (entries.length !== 1) {
      setDropError(t("projects.multimedia.errors.oneFolder"));
      return;
    }
    // Must be read synchronously, before any await.
    const entry = entries[0].webkitGetAsEntry();
    if (!entry?.isDirectory) {
      setDropError(t("projects.multimedia.errors.notFolder"));
      return;
    }

    const directory = entry as FileSystemDirectoryEntry;
    void (async () => {
      let files: FolderFile[];
      try {
        files = await readDirectoryEntry(directory);
      } catch {
        setDropError(t("projects.multimedia.errors.readFolder"));
        return;
      }

      const selection = selectFolderImages(files);
      setSkipped(selection.skipped);
      if (!selection.ok) {
        setDropError(
          selection.reason === "too_many"
            ? t("projects.multimedia.errors.tooMany", {
                count: selection.count,
                max: MAX_FOLDER_IMAGES,
              })
            : t("projects.multimedia.errors.noImages"),
        );
        return;
      }
      await processFolder(selection.images, directory.name, owner);
    })();
  };

  const continueWithSuccessful = () => {
    if (stemsRef.current.length > 0) void startAnalysis(stemsRef.current);
  };

  const retryAnalysis = () => {
    void startAnalysis(stemsRef.current);
  };

  const continueWithoutAi = () => finishWithPrefill(null);

  /** S11: deletes the draft, its photo rows and every Storage object, then closes. */
  const discard = async () => {
    const draft = draftRef.current;
    if (!draft) {
      onFinished();
      return;
    }
    runRef.current += 1;
    setPhase("discarding");
    setDiscardError(null);
    const result = await dispatch(
      discardMultimediaDraft({
        projectId: draft.projectId,
        ownerUid: draft.ownerUid,
      }),
    );
    if (discardMultimediaDraft.fulfilled.match(result)) {
      draftRef.current = null;
      onFinished();
      return;
    }
    const payload = result.payload as { message?: string } | undefined;
    setDiscardError(payload?.message ?? t("projects.multimedia.errors.discard"));
    setPhase("discardFailed");
  };

  /** Closes without deleting (only offered when the cleanup itself keeps failing). */
  const keepDraftAndClose = () => onFinished();

  return {
    phase,
    isLocked,
    dropError,
    folderName,
    items,
    skipped,
    progress,
    analysisError,
    canRetryAnalysis,
    discardError,
    succeededCount: items.filter((item) => item.status === "done").length,
    failedItems: items.filter((item) => item.status === "error"),
    handleDrop,
    continueWithSuccessful,
    retryAnalysis,
    continueWithoutAi,
    discard,
    keepDraftAndClose,
  };
};
