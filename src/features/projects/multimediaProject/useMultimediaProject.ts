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
  looseFilesToFolderFiles,
  readPhotoMetadata,
  runPipeline,
  selectFolderImages,
  PhotoEtaTracker,
  createAnalysisEtaEstimator,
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
  /** Folder name; '' for loose images (the AI suggests it, S16). */
  title: string;
  /** Loose images: ask the analysis for a title suggestion. */
  suggestTitle: boolean;
}

/** What the user handed over: a dropped folder or loose images (dropped or picked). */
type Source =
  | { kind: "folder"; directory: FileSystemDirectoryEntry }
  | { kind: "files"; files: File[] };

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
  // True when the images came loose (no folder): there is no folder name to show.
  const [isLoose, setIsLoose] = useState(false);
  const [items, setItems] = useState<PhotoItem[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  // Estimated time remaining (ms) of the processing/upload phase and of the AI
  // batches; null while unknown (S17).
  const [pipelineEtaMs, setPipelineEtaMs] = useState<number | null>(null);
  const [analysisEtaMs, setAnalysisEtaMs] = useState<number | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  // False when starting again cannot help (e.g. the daily quota is used up).
  const [canRetryAnalysis, setCanRetryAnalysis] = useState(true);
  const [discardError, setDiscardError] = useState<string | null>(null);
  // True from the drop until the folder has been read and validated (the drop
  // zone is disabled meanwhile, see `isReading`).
  const [isReading, setIsReading] = useState(false);

  const draftRef = useRef<DraftContext | null>(null);
  const metadataRef = useRef<PhotoMetadata>({});
  const stemsRef = useRef<string[]>([]);
  // Incremented to cancel an in-flight polling loop (discard, unmount, new run).
  const runRef = useRef(0);

  // Synchronous in-flight guard for handleDrop: `phase` only changes after the
  // async folder read, so a second drop in between would pass a phase check.
  const dropInFlightRef = useRef(false);
  // True once the component unmounted: stops uploads, polling and state updates.
  const unmountedRef = useRef(false);
  // True while processFolder runs; it then owns the unmount cleanup, sequenced
  // after any in-flight upload so no object is written after the discard.
  const processingRef = useRef(false);
  // True once the draft no longer belongs to this hook's cleanup (handed to the
  // form, kept on purpose, or a discard is running / done).
  const draftSettledRef = useRef(false);

  /** Best-effort discard of the current draft with no UI feedback (unmount path). */
  const discardDraftSilently = useCallback(async () => {
    const draft = draftRef.current;
    if (!draft || draftSettledRef.current) return;
    draftSettledRef.current = true;
    const result = await dispatch(
      discardMultimediaDraft({
        projectId: draft.projectId,
        ownerUid: draft.ownerUid,
      }),
    );
    if (discardMultimediaDraft.fulfilled.match(result)) {
      draftRef.current = null;
    } else {
      console.error(
        "Multimedia draft cleanup after unmount failed:",
        draft.projectId,
        result.payload,
      );
    }
  }, [dispatch]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      runRef.current += 1;
      if (!processingRef.current) void discardDraftSilently();
    };
  }, [discardDraftSilently]);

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

  const updateItem = (index: number, patch: Partial<PhotoItem>) => {
    if (unmountedRef.current) return;
    setItems((previous) =>
      previous.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  };

  const finishWithPrefill = useCallback(
    (result: AnalysisResult | null) => {
      const draft = draftRef.current;
      if (!draft) return;
      runRef.current += 1;
      draftSettledRef.current = true;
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
      if (!draft || unmountedRef.current) return;
      const run = ++runRef.current;
      const cancelled = () => runRef.current !== run;

      setPhase("analyzing");
      setProgress(null);
      setAnalysisEtaMs(null);
      setAnalysisError(null);
      setCanRetryAnalysis(true);

      const fail = (message: string, retryable = true) => {
        setAnalysisError(message);
        setCanRetryAnalysis(retryable);
        setPhase("analysisFailed");
      };

      let jobId: string;
      try {
        jobId = await startProjectPhotoAnalysis(
          draft.projectId,
          stems,
          undefined,
          { suggestTitle: draft.suggestTitle },
        );
      } catch (error) {
        if (!cancelled()) {
          fail(
            errorText(error, t("projects.multimedia.analysis.startError")),
            error instanceof AnalysisStartError ? error.retryable : true,
          );
        }
        return;
      }

      const estimateEta = createAnalysisEtaEstimator();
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
          setAnalysisEtaMs(estimateEta(job.progress));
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
    name: string | null,
    target: UserDataProps,
  ) => {
    processingRef.current = true;
    draftSettledRef.current = false;
    try {
      await runProcessFolder(files, name, target);
    } finally {
      processingRef.current = false;
      // Unmounted meanwhile: the unmount cleanup deferred to us.
      if (unmountedRef.current) await discardDraftSilently();
    }
  };

  /** `name` is the dropped folder's name, or null for loose images (S16). */
  const runProcessFolder = async (
    files: FolderFile[],
    name: string | null,
    target: UserDataProps,
  ) => {
    // projects.title is NOT NULL without a check: '' is a valid placeholder until
    // the AI suggestion (or the user) provides the title.
    const title = name ?? "";
    setPhase("working");
    setFolderName(title);
    setIsLoose(name === null);
    setItems(files.map(({ relativePath }) => ({ path: relativePath, status: "pending" })));

    // The draft goes first: its id names the Storage folder and the files (S4).
    const created = await dispatch(
      addMultimediaDraft({ title, ownerUid: target.uid }),
    );
    if (!addMultimediaDraft.fulfilled.match(created)) {
      if (unmountedRef.current) return;
      setItems([]);
      setPhase("select");
      setDropError(t("projects.multimedia.errors.createDraft"));
      return;
    }

    const { projectId } = created.payload;
    draftRef.current = {
      projectId,
      ownerUid: target.uid,
      title,
      suggestTitle: name === null,
    };
    metadataRef.current = {};
    stemsRef.current = [];
    if (unmountedRef.current) return;
    const basePath = getProjectStoragePath(target.uid, projectId);
    const eta = new PhotoEtaTracker(files.length);
    setPipelineEtaMs(null);

    // S17: one photo is processed at a time, the next one while the previous
    // ones upload (≤ 3 at once). The stem depends on the ORIGINAL index only, so
    // the order of completion never changes the file names.
    const result = await runPipeline({
      count: files.length,
      isCancelled: () => unmountedRef.current,
      prepare: async (index) => {
        const { file } = files[index];
        // EXIF must be read from the original: re-encoding drops it.
        if (!metadataRef.current.year || !metadataRef.current.web) {
          const metadata = await readPhotoMetadata(file);
          metadataRef.current = {
            year: metadataRef.current.year ?? metadata.year,
            web: metadataRef.current.web ?? metadata.web,
          };
        }
        const stem = buildFileStem(projectId, index, target.odoo_id);
        return { stem, processed: await processPhoto(file, stem) };
      },
      upload: ({ stem, processed }) => uploadPhotoVersions(basePath, stem, processed),
      onStatus: (index, status, error) => {
        if (status === "done" || status === "error") {
          const estimate = eta.record();
          if (!unmountedRef.current) setPipelineEtaMs(estimate);
        }
        updateItem(
          index,
          status === "error"
            ? {
                status,
                error: errorText(error, t("projects.multimedia.errors.fileFailed")),
              }
            : // Prepared and waiting for an upload slot reads as "waiting".
              { status },
        );
      },
    });
    const stems = result.succeeded.map((index) =>
      buildFileStem(projectId, index, target.odoo_id),
    );
    const failed = result.failed;

    if (unmountedRef.current) return;
    stemsRef.current = stems;
    if (failed === 0) {
      await startAnalysis(stems);
    } else {
      setPhase("needsDecision");
    }
  };

  /** Common entry of a drop or a picker selection: guards, reads and processes the source. */
  const beginSelection = (source: Source) => {
    if (!owner || phase !== "select" || dropInFlightRef.current) return;
    // Set synchronously, before the first await, and released on every exit path.
    dropInFlightRef.current = true;
    setIsReading(true);
    void (async () => {
      try {
        await readAndProcess(source, owner);
      } finally {
        dropInFlightRef.current = false;
        if (!unmountedRef.current) setIsReading(false);
      }
    })();
  };

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDropError(null);
    if (!owner || phase !== "select" || dropInFlightRef.current) return;

    // Everything below must be read synchronously, before any await.
    const entries = Array.from(event.dataTransfer.items).filter(
      (item) => item.kind === "file",
    );
    if (entries.length === 0) {
      setDropError(t("projects.multimedia.errors.notFolder"));
      return;
    }
    const resolved = entries.map((item) => ({
      entry: item.webkitGetAsEntry(),
      file: item.getAsFile(),
    }));
    const directories = resolved.filter(({ entry }) => entry?.isDirectory);

    if (directories.length > 0) {
      if (resolved.length !== 1) {
        setDropError(t("projects.multimedia.errors.oneFolder"));
        return;
      }
      beginSelection({
        kind: "folder",
        directory: directories[0].entry as FileSystemDirectoryEntry,
      });
      return;
    }

    const files = resolved.flatMap(({ file }) => (file ? [file] : []));
    if (files.length === 0) {
      setDropError(t("projects.multimedia.errors.notFolder"));
      return;
    }
    beginSelection({ kind: "files", files });
  };

  /** Images chosen with the file picker (works on mobile, where there are no folders). */
  const handleFilesSelected = (fileList: FileList | File[] | null) => {
    setDropError(null);
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    beginSelection({ kind: "files", files });
  };

  const readAndProcess = async (source: Source, target: UserDataProps) => {
    let files: FolderFile[];
    if (source.kind === "folder") {
      try {
        files = await readDirectoryEntry(source.directory);
      } catch {
        if (!unmountedRef.current) {
          setDropError(t("projects.multimedia.errors.readFolder"));
        }
        return;
      }
    } else {
      files = looseFilesToFolderFiles(source.files);
    }
    if (unmountedRef.current) return;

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
    await processFolder(
      selection.images,
      source.kind === "folder" ? source.directory.name : null,
      target,
    );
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
    draftSettledRef.current = true;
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
    draftSettledRef.current = false;
    const payload = result.payload as { message?: string } | undefined;
    setDiscardError(payload?.message ?? t("projects.multimedia.errors.discard"));
    setPhase("discardFailed");
  };

  /** Closes without deleting (only offered when the cleanup itself keeps failing). */
  const keepDraftAndClose = () => {
    draftSettledRef.current = true;
    onFinished();
  };

  return {
    phase,
    isLocked,
    isReading,
    dropError,
    folderName,
    isLoose,
    items,
    skipped,
    progress,
    pipelineEtaMs,
    analysisEtaMs,
    analysisError,
    canRetryAnalysis,
    discardError,
    succeededCount: items.filter((item) => item.status === "done").length,
    failedItems: items.filter((item) => item.status === "error"),
    handleDrop,
    handleFilesSelected,
    continueWithSuccessful,
    retryAnalysis,
    continueWithoutAi,
    discard,
    keepDraftAndClose,
  };
};
