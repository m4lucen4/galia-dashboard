// Time-remaining estimates shown next to the progress (spec S17).

/** Moving average over the last completed photos (processed + uploaded, or failed). */
const ETA_WINDOW = 5;
/** The estimate is hidden until this many photos have completed. */
const ETA_MIN_COMPLETED = 2;

/**
 * Remaining time of the processing/upload phase, from a moving average of the
 * time between completions (photos overlap, so this is the real throughput).
 * Returns null while unknown.
 */
export class PhotoEtaTracker {
  private readonly times: number[] = [];
  private readonly total: number;
  private readonly now: () => number;

  constructor(total: number, now: () => number = Date.now) {
    this.total = total;
    this.now = now;
    this.times.push(this.now());
  }

  /** Call when a photo finishes (done or error). Returns the new estimate in ms. */
  record(): number | null {
    this.times.push(this.now());
    return this.estimate();
  }

  estimate(): number | null {
    const completed = this.times.length - 1;
    if (completed < ETA_MIN_COMPLETED || completed >= this.total) return null;
    const window = this.times.slice(-(ETA_WINDOW + 1));
    const average = (window[window.length - 1] - window[0]) / (window.length - 1);
    return Math.max(0, average * (this.total - completed));
  }
}

interface BatchProgress {
  phase?: string;
  batchesTotal?: number;
  batchesDone?: number;
}

/**
 * Remaining time of the AI photo-batch phase: elapsed time per completed batch
 * since this run started (batches may complete several at a time, so this is an
 * average). Hidden until one batch has completed, and outside the batch phase
 * (later phases have no batch count). Call `observe` on every poll.
 */
export const createAnalysisEtaEstimator = (now: () => number = Date.now) => {
  const startedAt = now();
  let baseDone: number | null = null;
  let baseAt = startedAt;

  return (progress: BatchProgress | null): number | null => {
    if (!progress || progress.phase !== "photos") return null;
    const total = progress.batchesTotal;
    const done = progress.batchesDone ?? 0;
    if (!total) return null;
    if (baseDone === null) {
      // A resumed job may already have batches done: only count what happens now.
      baseDone = done;
      baseAt = done === 0 ? startedAt : now();
    }
    const completed = done - baseDone;
    if (completed < 1 || done >= total) return null;
    return ((now() - baseAt) / completed) * (total - done);
  };
};
