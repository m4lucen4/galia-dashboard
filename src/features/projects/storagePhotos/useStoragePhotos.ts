import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppDispatch } from "@/redux/hooks";
import { removeStorageProjectPhoto } from "@/redux/actions/ProjectPhotoActions";
import {
  MAX_FOLDER_IMAGES,
  buildFileStem,
  looseFilesToFolderFiles,
  processPhoto,
  readDirectoryEntry,
  runPipeline,
  selectFolderImages,
  PhotoEtaTracker,
  createAnalysisEtaEstimator,
  type FolderFile,
} from "../multimediaPipeline";
import {
  ANALYSIS_POLL_INTERVAL_MS,
  ANALYSIS_STALL_TIMEOUT_MS,
  AnalysisStartError,
  fetchAnalysisJob,
  startProjectPhotoAnalysis,
  type AnalysisProgress,
} from "../multimediaProject/projectPhotoAnalysis";
import {
  getProjectStoragePath,
  listStoredPhotoFilenames,
  removePhotoVersions,
  stemNumber,
  uploadPhotoVersions,
} from "../multimediaProject/projectStorage";
import {
  fetchOwnerOdooId,
  fetchStoragePhotos,
  type PhotoRating,
  type StoragePhoto,
} from "./storagePhotosService";

// Spec S14: manage the photos of a Storage project (add / remove).

export const MAX_PROJECT_PHOTOS = 100;
const MAX_POLL_FAILURES = 5;

export type StoragePhotosPhase = "idle" | "working" | "analyzing" | "analysisFailed";

export interface UploadItem {
  path: string;
  status: "pending" | "processing" | "uploading" | "done" | "error";
  error?: string;
}

interface UseStoragePhotosProps {
  projectId: string;
  /** `projects.user`: owner of the files, also when an admin edits the project. */
  ownerUid: string;
  /** Public `baja` URLs of a removed photo, to drop them from the form's image list. */
  onPhotoRemoved: (urls: string[]) => void;
  /** The drawer asks this before closing; false blocks the close. */
  registerCloseGuard?: (guard: (() => boolean) | null) => void;
  /** false for projects that are not Storage-backed: nothing is loaded or guarded. Default true. */
  enabled?: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

const stemOf = (filename: string) => filename.replace(/\.jpg$/i, "");

export const useStoragePhotos = ({
  projectId,
  ownerUid,
  onPhotoRemoved,
  registerCloseGuard,
  enabled = true,
}: UseStoragePhotosProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const basePath = getProjectStoragePath(ownerUid, projectId);

  const [photos, setPhotos] = useState<StoragePhoto[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  // Photos uploaded to Storage that have no analysis row yet.
  const [pendingStems, setPendingStems] = useState<string[]>([]);
  const [phase, setPhase] = useState<StoragePhotosPhase>("idle");
  const [items, setItems] = useState<UploadItem[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  // Estimated time remaining (ms); null while unknown (S17).
  const [pipelineEtaMs, setPipelineEtaMs] = useState<number | null>(null);
  const [analysisEtaMs, setAnalysisEtaMs] = useState<number | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const unmountedRef = useRef(false);
  const runRef = useRef(0);
  const inFlightRef = useRef(false);
  const busyRef = useRef(false);
  const pendingRef = useRef<string[]>([]);
  const onRemovedRef = useRef(onPhotoRemoved);

  useEffect(() => {
    onRemovedRef.current = onPhotoRemoved;
  }, [onPhotoRemoved]);

  const busy = phase === "working" || removing !== null || discarding;
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  // Uploading/removing must not be interrupted: closing the drawer (and a
  // draft discard that follows) would race with the writes.
  useEffect(() => {
    if (!enabled) return;
    registerCloseGuard?.(() => {
      if (!busyRef.current) return true;
      setNotice(t("projects.storagePhotos.busyClose"));
      return false;
    });
    return () => registerCloseGuard?.(null);
  }, [enabled, registerCloseGuard, t]);

  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      runRef.current += 1;
    };
  }, []);

  const setPending = (stems: string[]) => {
    pendingRef.current = stems;
    if (!unmountedRef.current) setPendingStems(stems);
  };

  /** Reloads the rows and detects uploaded files that were never analysed. */
  const loadPhotos = useCallback(async (): Promise<{
    rows: StoragePhoto[];
    storedFilenames: string[];
  }> => {
    const [rows, storedFilenames] = await Promise.all([
      fetchStoragePhotos(projectId),
      listStoredPhotoFilenames(basePath),
    ]);
    return { rows, storedFilenames };
  }, [projectId, basePath]);

  const refresh = useCallback(async () => {
    try {
      const { rows, storedFilenames } = await loadPhotos();
      if (unmountedRef.current) return;
      setPhotos(rows);
      const analysed = new Set(rows.map((row) => row.filename));
      setPending(
        storedFilenames.filter((name) => !analysed.has(name)).map(stemOf),
      );
      setLoadState("ready");
    } catch (error) {
      console.error("Error loading project photos:", error);
      if (!unmountedRef.current) setLoadState("error");
    }
  }, [loadPhotos]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);

  const counts = useMemo(() => {
    const result: Record<PhotoRating, number> = { heroica: 0, principal: 0, apoyo: 0 };
    photos.forEach((photo) => {
      result[photo.rating] += 1;
    });
    return result;
  }, [photos]);

  /** Rating by public `baja` URL, to mark the publication images that are project photos. */
  const ratingByUrl = useMemo(() => {
    const map = new Map<string, PhotoRating>();
    photos.forEach((photo) => {
      map.set(photo.bajaUrl, photo.rating);
      if (photo.supabaseUrl) map.set(photo.supabaseUrl, photo.rating);
    });
    return map;
  }, [photos]);

  const startAnalysis = useCallback(
    async (stems: string[]) => {
      if (unmountedRef.current || stems.length === 0) return;
      const run = ++runRef.current;
      const cancelled = () => runRef.current !== run;

      setPhase("analyzing");
      setProgress(null);
      setAnalysisEtaMs(null);
      setAnalysisError(null);

      const fail = (message: string) => {
        setAnalysisError(message);
        setPhase("analysisFailed");
      };

      let jobId: string;
      try {
        jobId = await startProjectPhotoAnalysis(projectId, stems, "add");
      } catch (error) {
        if (cancelled()) return;
        const code = error instanceof AnalysisStartError ? error.code : undefined;
        if (code === "quota_exceeded") {
          fail(t("projects.storagePhotos.errors.quota"));
        } else if (code === "too_many_photos") {
          fail(
            t("projects.storagePhotos.errors.tooManyServer", {
              max: MAX_PROJECT_PHOTOS,
            }),
          );
        } else {
          fail(errorText(error, t("projects.multimedia.analysis.startError")));
        }
        return;
      }

      const estimateEta = createAnalysisEtaEstimator();
      let consecutiveFailures = 0;
      // Same liveness rule as the creation flow: no updated_at change for
      // ANALYSIS_STALL_TIMEOUT_MS means a lost wake; retrying re-wakes the job.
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

          if (job.status === "succeeded") {
            // The backend already upserted the project_photos rows.
            await refresh();
            if (cancelled()) return;
            setPhase("idle");
            setItems([]);
            return;
          }
          if (job.status === "failed") {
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
    [projectId, refresh, t],
  );

  const updateItem = (index: number, patch: Partial<UploadItem>) => {
    if (unmountedRef.current) return;
    setItems((previous) =>
      previous.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  };

  const totalLimitMessage = (current: number, adding: number) =>
    t("projects.storagePhotos.errors.totalLimit", {
      current,
      adding,
      total: current + adding,
      max: MAX_PROJECT_PHOTOS,
    });

  const addFiles = useCallback(
    async (files: FolderFile[]) => {
      if (inFlightRef.current || phase !== "idle" || pendingRef.current.length > 0) return;
      inFlightRef.current = true;
      setNotice(null);
      setSkipped([]);
      setPhase("working");
      try {
        const selection = selectFolderImages(files);
        setSkipped(selection.skipped);
        if (!selection.ok) {
          setPhase("idle");
          setNotice(
            selection.reason === "too_many"
              ? totalLimitMessage(photos.length, selection.count)
              : t("projects.multimedia.errors.noImages"),
          );
          return;
        }
        const images = selection.images;

        // Authoritative count and numbering, read right before processing.
        const { rows, storedFilenames } = await loadPhotos();
        const known = new Set([...rows.map((r) => r.filename), ...storedFilenames]);
        if (known.size + images.length > MAX_PROJECT_PHOTOS) {
          setPhotos(rows);
          setPhase("idle");
          setNotice(totalLimitMessage(known.size, images.length));
          return;
        }
        const highest = [...known].reduce(
          (max, name) => Math.max(max, stemNumber(name)),
          0,
        );
        const odooId = await fetchOwnerOdooId(ownerUid);

        setItems(images.map(({ relativePath }) => ({ path: relativePath, status: "pending" })));
        const eta = new PhotoEtaTracker(images.length);
        setPipelineEtaMs(null);

        // S17: one photo is processed at a time, the next one while the previous
        // ones upload (≤ 3 at once). The stem depends on the ORIGINAL index only.
        const result = await runPipeline({
          count: images.length,
          isCancelled: () => unmountedRef.current,
          prepare: async (index) => {
            const stem = buildFileStem(projectId, highest + index, odooId);
            return { stem, processed: await processPhoto(images[index].file, stem) };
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
          buildFileStem(projectId, highest + index, odooId),
        );

        if (unmountedRef.current) return;
        if (stems.length === 0) {
          setPhase("idle");
          setNotice(t("projects.storagePhotos.errors.allFailed"));
          return;
        }
        setPending(stems);
        if (stems.length < images.length) {
          setNotice(
            t("projects.storagePhotos.errors.someFailed", {
              count: images.length - stems.length,
            }),
          );
        }
        inFlightRef.current = false;
        await startAnalysis(stems);
      } catch (error) {
        console.error("Error adding project photos:", error);
        if (!unmountedRef.current) {
          setPhase("idle");
          setNotice(t("projects.storagePhotos.errors.addFailed"));
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [phase, photos.length, loadPhotos, ownerUid, projectId, basePath, startAnalysis, t],
  );

  /** Drop of a folder and/or loose files. Entries must be read synchronously. */
  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    if (phase !== "idle" || inFlightRef.current) return;
    const entries = Array.from(event.dataTransfer.items)
      .map((item) => (item.kind === "file" ? item.webkitGetAsEntry() : null))
      .filter((entry): entry is FileSystemEntry => entry !== null);
    if (entries.length === 0) return;

    inFlightRef.current = true;
    void (async () => {
      try {
        const files: FolderFile[] = [];
        const looseFiles: File[] = [];
        for (const entry of entries) {
          if (entry.isDirectory) {
            files.push(...(await readDirectoryEntry(entry as FileSystemDirectoryEntry)));
          } else if (entry.isFile) {
            const file = await new Promise<File>((resolve, reject) =>
              (entry as FileSystemFileEntry).file(resolve, reject),
            );
            looseFiles.push(file);
          }
        }
        files.push(...looseFilesToFolderFiles(looseFiles));
        inFlightRef.current = false;
        await addFiles(files);
      } catch {
        if (!unmountedRef.current) setNotice(t("projects.multimedia.errors.readFolder"));
      } finally {
        inFlightRef.current = false;
      }
    })();
  };

  const handlePickFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    // Same unique-path rule as the creation modal (repeated names get a suffix).
    void addFiles(looseFilesToFolderFiles(Array.from(fileList)));
  };

  const retryAnalysis = () => {
    void startAnalysis(pendingRef.current);
  };

  /** Deletes uploaded files whose analysis did not complete. */
  const discardPending = async () => {
    if (discarding || phase === "working") return;
    runRef.current += 1;
    setDiscarding(true);
    setAnalysisError(null);
    try {
      for (const stem of pendingRef.current) {
        await removePhotoVersions(basePath, `${stem}.jpg`);
      }
      setPending([]);
      setPhase("idle");
      setItems([]);
    } catch (error) {
      console.error("Error discarding pending photos:", error);
      setAnalysisError(t("projects.storagePhotos.errors.discardPending"));
      setPhase("analysisFailed");
      await refresh();
    } finally {
      if (!unmountedRef.current) setDiscarding(false);
    }
  };

  const removePhoto = async (photo: StoragePhoto) => {
    if (removing || busyRef.current) return;
    setRemoving(photo.filename);
    setRemoveError(null);
    const result = await dispatch(
      removeStorageProjectPhoto({
        projectId,
        ownerUid,
        basePath: photo.basePath,
        filename: photo.filename,
        knownUrls: [photo.bajaUrl, photo.supabaseUrl].filter(
          (url): url is string => Boolean(url),
        ),
      }),
    );
    if (unmountedRef.current) {
      if (removeStorageProjectPhoto.fulfilled.match(result)) {
        onRemovedRef.current(result.payload.removedUrls);
      }
      return;
    }
    if (removeStorageProjectPhoto.fulfilled.match(result)) {
      setPhotos((previous) => previous.filter((p) => p.filename !== photo.filename));
      onRemovedRef.current(result.payload.removedUrls);
    } else {
      setRemoveError(t("projects.storagePhotos.errors.remove"));
    }
    setRemoving(null);
  };

  const processedCount = items.filter(
    (item) => item.status === "done" || item.status === "error",
  ).length;

  return {
    enabled,
    photos,
    counts,
    ratingByUrl,
    processedCount,
    loadState,
    phase,
    busy,
    items,
    skipped,
    notice,
    progress,
    pipelineEtaMs,
    analysisEtaMs,
    analysisError,
    pendingStems,
    removing,
    removeError,
    discarding,
    canRemove: phase === "idle" || phase === "analysisFailed",
    maxPhotos: MAX_PROJECT_PHOTOS,
    maxPerSelection: MAX_FOLDER_IMAGES,
    storedCount: photos.length + pendingStems.length,
    handleDrop,
    handlePickFiles,
    retryAnalysis,
    discardPending,
    removePhoto,
    reload: refresh,
  };
};

export type StoragePhotosManager = ReturnType<typeof useStoragePhotos>;
