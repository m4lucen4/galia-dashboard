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
 * Remaining time of the AI photo-batch phase, estimated by STEPS: the server
 * analyses several batches per step, so `batchesDone` advances in jumps
 * (4 + 4 + 4 + 1 for 13 batches), not one at a time. Each poll where it
 * increases counts as one completed step; the batches per step are the largest
 * jump observed (the parallelism), the step duration is the average time since
 * this run started (a jump seen late, or two steps seen in one poll, shift
 * both numbers together). remaining = ceil(batches left / batches per step)
 * × average step duration, minus the part of the current step already elapsed.
 * Hidden until one step has completed, outside the batch phase (later phases
 * have no batch count) and when the batches are done. Call it on every poll.
 */
export const createAnalysisEtaEstimator = (now: () => number = Date.now) => {
  const startedAt = now();
  let baseDone: number | null = null;
  let baseAt = startedAt;
  let lastDone = 0;
  let lastJumpAt = startedAt;
  let steps = 0;
  let batchesPerStep = 0;

  return (progress: BatchProgress | null): number | null => {
    if (!progress || progress.phase !== "photos") return null;
    const total = progress.batchesTotal;
    const done = progress.batchesDone ?? 0;
    if (!total) return null;
    const at = now();
    if (baseDone === null) {
      // A resumed job may already have batches done: only count what happens now.
      baseDone = done;
      lastDone = done;
      baseAt = done === 0 ? startedAt : at;
      lastJumpAt = baseAt;
    } else if (done > lastDone) {
      steps += 1;
      batchesPerStep = Math.max(batchesPerStep, done - lastDone);
      lastDone = done;
      lastJumpAt = at;
    }
    if (steps < 1 || done >= total) return null;
    const averageStep = (lastJumpAt - baseAt) / steps;
    const remainingSteps = Math.ceil((total - done) / batchesPerStep);
    return Math.max(0, remainingSteps * averageStep - Math.min(averageStep, at - lastJumpAt));
  };
};
