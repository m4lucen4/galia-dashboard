import { PROCESSING, WATERMARK } from "./pipelineConfig";

// Canvas helpers used by processPhoto. Each function returns a new canvas and
// leaves its input untouched; callers release canvases with `releaseCanvas`.

export const createCanvas = (width: number, height: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

const get2d = (canvas: HTMLCanvasElement, options?: CanvasRenderingContext2DSettings) => {
  const ctx = canvas.getContext("2d", options);
  if (!ctx) throw new Error("No se pudo preparar el lienzo de la imagen");
  return ctx;
};

/** Shrinks a canvas to 0x0 so the browser can reclaim its backing store. */
export const releaseCanvas = (canvas: HTMLCanvasElement) => {
  canvas.width = 0;
  canvas.height = 0;
};

/** Dimensions that keep the aspect ratio and fit `maxPixels`; unchanged when already small enough. */
export function fitToPixelArea(
  width: number,
  height: number,
  maxPixels: number,
): { width: number; height: number } {
  if (width * height <= maxPixels) return { width, height };
  const scale = Math.sqrt(maxPixels / (width * height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/**
 * Draws a bitmap on a canvas with a white background (JPEG has no alpha). When
 * the bitmap has more than `maxPixels` the canvas is scaled down to fit that
 * area instead of being created at full size (browser canvas limits, S16).
 */
export function bitmapToCanvas(
  bitmap: ImageBitmap,
  maxPixels: number = Number.POSITIVE_INFINITY,
): HTMLCanvasElement {
  const { width, height } = fitToPixelArea(bitmap.width, bitmap.height, maxPixels);
  const canvas = createCanvas(width, height);
  const ctx = get2d(canvas);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (width !== bitmap.width || height !== bitmap.height) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
  } else {
    ctx.drawImage(bitmap, 0, 0);
  }
  return canvas;
}

/**
 * Resizes so the long edge equals `longEdge`. Never upscales: a smaller source
 * is copied unchanged. Large reductions are done in halving steps, which keeps
 * far more detail than a single drawImage call.
 */
export function resizeToLongEdge(
  source: HTMLCanvasElement,
  longEdge: number,
): HTMLCanvasElement {
  const { width, height } = source;
  const scale = Math.min(1, longEdge / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  let current = source;
  let ownsCurrent = false;
  while (current.width / 2 >= targetWidth && current.height / 2 >= targetHeight) {
    const next = createCanvas(
      Math.max(1, Math.round(current.width / 2)),
      Math.max(1, Math.round(current.height / 2)),
    );
    const ctx = get2d(next);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(current, 0, 0, next.width, next.height);
    if (ownsCurrent) releaseCanvas(current);
    current = next;
    ownsCurrent = true;
  }

  const result = createCanvas(targetWidth, targetHeight);
  const ctx = get2d(result);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(current, 0, 0, targetWidth, targetHeight);
  if (ownsCurrent) releaseCanvas(current);
  return result;
}

export const cloneCanvas = (source: HTMLCanvasElement) => {
  const copy = createCanvas(source.width, source.height);
  get2d(copy).drawImage(source, 0, 0);
  return copy;
};

// Gaussian weights for sigma ~0.8 on a 3x3 neighbourhood (Synology: radius 0.8).
const KERNEL_EDGE = Math.exp(-1 / (2 * 0.8 * 0.8));
const KERNEL_CORNER = KERNEL_EDGE * KERNEL_EDGE;
const KERNEL_SUM = 1 + 4 * KERNEL_EDGE + 4 * KERNEL_CORNER;

/** Cheap 3x3 unsharp mask: out = src + amount * (src - blur(src)). In place. */
export function sharpenCanvas(
  canvas: HTMLCanvasElement,
  amount: number = PROCESSING.sharpening.amount,
): void {
  const { width, height } = canvas;
  if (width < 3 || height < 3) return;
  const ctx = get2d(canvas);
  const image = ctx.getImageData(0, 0, width, height);
  const src = image.data;
  const out = new Uint8ClampedArray(src.length);
  const wEdge = KERNEL_EDGE / KERNEL_SUM;
  const wCorner = KERNEL_CORNER / KERNEL_SUM;
  const wCenter = 1 / KERNEL_SUM;

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      const i = (y * width + x) * 4;
      const iN = (y0 * width + x) * 4;
      const iS = (y1 * width + x) * 4;
      const iW = (y * width + x0) * 4;
      const iE = (y * width + x1) * 4;
      const iNW = (y0 * width + x0) * 4;
      const iNE = (y0 * width + x1) * 4;
      const iSW = (y1 * width + x0) * 4;
      const iSE = (y1 * width + x1) * 4;
      for (let c = 0; c < 3; c++) {
        const blur =
          src[i + c] * wCenter +
          (src[iN + c] + src[iS + c] + src[iW + c] + src[iE + c]) * wEdge +
          (src[iNW + c] + src[iNE + c] + src[iSW + c] + src[iSE + c]) * wCorner;
        out[i + c] = src[i + c] + amount * (src[i + c] - blur);
      }
      out[i + 3] = src[i + 3];
    }
  }

  ctx.putImageData(new ImageData(out, width, height), 0, 0);
}

const watermarkFontCorrection = (aspectRatio: number) => {
  if (aspectRatio < 1) return 1.25;
  if (aspectRatio <= 1.3) return 1.15;
  if (aspectRatio <= 1.6) return 1.0;
  return 0.95;
};

let fontLoading: Promise<unknown> | null = null;

/** Makes sure the watermark font is usable before drawing text with it. */
export async function ensureWatermarkFont(): Promise<void> {
  if (!fontLoading) {
    fontLoading = document.fonts
      .load(`400 20px "${WATERMARK.fontFamily}"`)
      .catch(() => undefined);
  }
  await fontLoading;
}

/** Draws the two-line watermark bottom-left, as add_watermark does in Synology. */
export function drawWatermark(canvas: HTMLCanvasElement, fileStem: string): void {
  const { width, height } = canvas;
  const ctx = get2d(canvas);

  const diagonal = Math.sqrt(width ** 2 + height ** 2);
  const baseFontSize = (diagonal * WATERMARK.fontSizePercent) / 100;
  const fontSize = Math.max(
    Math.floor(baseFontSize * watermarkFontCorrection(width / height)),
    10,
  );
  const margin = Math.max(Math.floor((width * WATERMARK.marginPercent) / 100), 10);

  ctx.font = `400 ${fontSize}px "${WATERMARK.fontFamily}", monospace`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  const line1 = WATERMARK.line1;
  const line2 = `${WATERMARK.line2Prefix}${fileStem}`;
  const m1 = ctx.measureText(line1);
  const m2 = ctx.measureText(line2);
  const ascent1 = m1.actualBoundingBoxAscent;
  const ascent2 = m2.actualBoundingBoxAscent;
  const height1 = ascent1 + m1.actualBoundingBoxDescent;
  const height2 = ascent2 + m2.actualBoundingBoxDescent;
  const lineSpacing = Math.floor(fontSize * 0.3);
  const totalHeight = height1 + lineSpacing + height2;

  const x = margin;
  const top1 = height - margin - totalHeight;
  const top2 = top1 + height1 + lineSpacing;
  const baseline1 = top1 + ascent1;
  const baseline2 = top2 + ascent2;

  ctx.fillStyle = `rgba(${WATERMARK.shadowColor}, ${WATERMARK.shadowOpacity})`;
  ctx.fillText(line1, x + WATERMARK.shadowOffset, baseline1 + WATERMARK.shadowOffset);
  ctx.fillText(line2, x + WATERMARK.shadowOffset, baseline2 + WATERMARK.shadowOffset);

  ctx.fillStyle = `rgba(${WATERMARK.color}, ${WATERMARK.opacity})`;
  ctx.fillText(line1, x, baseline1);
  ctx.fillText(line2, x, baseline2);
}

export const canvasToJpeg = (
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error("No se pudo codificar la imagen como JPEG")),
      "image/jpeg",
      quality,
    );
  });
