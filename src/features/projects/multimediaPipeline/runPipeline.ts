import { PIPELINE } from "./pipelineConfig";

// Spec S17: processing of photo N+1 overlaps the upload of earlier photos.
// Shared by the creation flow and the add-photos flow.

export type PipelineStatus =
  | "processing" // being prepared (sequential: one at a time)
  | "pending" // prepared, waiting for an upload slot
  | "uploading"
  | "done"
  | "error";

export interface PipelineOptions<TPrepared> {
  /** Number of photos; `index` always refers to the original position (it names the file). */
  count: number;
  /** Heavy step (decode, resize, watermark, encode). Runs strictly one at a time. */
  prepare: (index: number) => Promise<TPrepared>;
  /** Uploads one prepared photo; must reject if it could not be fully uploaded. */
  upload: (prepared: TPrepared, index: number) => Promise<void>;
  /**
   * Polled between steps. Once true: no photo is prepared or uploaded any more,
   * queued photos are dropped, and the run only waits for the work already in flight.
   */
  isCancelled: () => boolean;
  onStatus: (index: number, status: PipelineStatus, error?: unknown) => void;
  maxConcurrentUploads?: number;
  /** Max photos prepared and waiting for an upload slot (memory bound). */
  maxQueuedPhotos?: number;
}

export interface PipelineResult {
  /** Original indexes that finished uploading, ascending (not completion order). */
  succeeded: number[];
  failed: number;
  /** True when `isCancelled()` stopped the run; the remaining photos were not processed. */
  cancelled: boolean;
}

/**
 * Runs the pipeline and resolves once every in-flight prepare/upload has
 * settled (never rejects: each photo's failure is reported through `onStatus`).
 * After a cancellation nothing new starts, so the caller can safely delete
 * everything that was uploaded.
 */
export async function runPipeline<TPrepared>(
  options: PipelineOptions<TPrepared>,
): Promise<PipelineResult> {
  const {
    count,
    prepare,
    upload,
    isCancelled,
    onStatus,
    maxConcurrentUploads = PIPELINE.maxConcurrentUploads,
    maxQueuedPhotos = PIPELINE.maxQueuedPhotos,
  } = options;

  const queue: Array<{ index: number; prepared: TPrepared }> = [];
  const uploads = new Set<Promise<void>>();
  const succeeded: number[] = [];
  let failed = 0;

  // The producer loop sleeps here until an upload settles (single-threaded: the
  // condition check and the registration happen in the same tick).
  let wake: (() => void) | null = null;
  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const waitForChange = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });

  const pump = () => {
    while (
      !isCancelled() &&
      uploads.size < maxConcurrentUploads &&
      queue.length > 0
    ) {
      const { index, prepared } = queue.shift() as (typeof queue)[number];
      onStatus(index, "uploading");
      const task: Promise<void> = (async () => {
        try {
          await upload(prepared, index);
          succeeded.push(index);
          onStatus(index, "done");
        } catch (error) {
          failed += 1;
          onStatus(index, "error", error);
        }
      })().finally(() => {
        uploads.delete(task);
        pump();
        notify();
      });
      uploads.add(task);
    }
  };

  for (let index = 0; index < count; index++) {
    // Bounded memory: do not prepare another photo while too many wait for upload.
    while (queue.length >= maxQueuedPhotos && !isCancelled()) {
      await waitForChange();
    }
    if (isCancelled()) break;

    onStatus(index, "processing");
    let prepared: TPrepared;
    try {
      prepared = await prepare(index);
    } catch (error) {
      failed += 1;
      onStatus(index, "error", error);
      continue;
    }
    if (isCancelled()) break; // the prepared photo is dropped, never uploaded

    queue.push({ index, prepared });
    onStatus(index, "pending");
    pump();
  }

  // Drain: wait for queued photos to start and for every upload to settle. After
  // a cancellation the queue is abandoned and only in-flight uploads are awaited.
  while ((queue.length > 0 && !isCancelled()) || uploads.size > 0) {
    await waitForChange();
  }
  queue.length = 0;

  return {
    succeeded: succeeded.sort((a, b) => a - b),
    failed,
    cancelled: isCancelled(),
  };
}
