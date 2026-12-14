import {
  bitmapToCanvas,
  canvasToJpeg,
  cloneCanvas,
  drawWatermark,
  ensureWatermarkFont,
  releaseCanvas,
  resizeToLongEdge,
  sharpenCanvas,
} from "./canvasOps";
import { PROCESSING, type PhotoVersion } from "./pipelineConfig";

export { readPhotoMetadata, type PhotoMetadata } from "./readPhotoMetadata";

export type ProcessedPhoto = Record<PhotoVersion, Blob>;

async function decodeImage(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(`No se pudo leer la imagen "${file.name}"`);
  }
}

/**
 * Draws the full-size canvas and encodes `alta` (S2).
 *
 * Deviation (S16), only on browsers with a canvas limit: iOS/iPadOS Safari
 * caps a canvas at 16,777,216 px and either fails to create it or returns no
 * JPEG above it, so there the canvas starts at `maxAltaPixels`. Elsewhere `alta`
 * is drawn at full size (S2); if creating or encoding a canvas fails on any
 * browser, the next attempt is capped at `maxAltaPixels` and then reduced by
 * 30 % per retry, down to `minAltaPixels`. So `alta` may be smaller than the
 * original only where the browser cannot handle it, instead of the photo failing; `baja`, `baja_ma` and `min` (long edge 2080 / 200 px) are
 * derived from this canvas and are unaffected in practice (even 4 MP still has a
 * long edge above 2080 px).
 */
/** iOS and iPadOS (which reports itself as macOS with touch) limit canvas area. */
function hasCanvasAreaLimit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  );
}

async function renderAlta(
  bitmap: ImageBitmap,
  track: (canvas: HTMLCanvasElement) => HTMLCanvasElement,
): Promise<{ canvas: HTMLCanvasElement; blob: Blob }> {
  let maxPixels: number = hasCanvasAreaLimit()
    ? PROCESSING.maxAltaPixels
    : Number.POSITIVE_INFINITY;
  for (;;) {
    let canvas: HTMLCanvasElement | null = null;
    try {
      canvas = track(bitmapToCanvas(bitmap, maxPixels));
      const blob = await canvasToJpeg(canvas, PROCESSING.jpegQualityHigh);
      return { canvas, blob };
    } catch (error) {
      if (canvas) releaseCanvas(canvas);
      const attempted = Math.min(bitmap.width * bitmap.height, maxPixels);
      const next =
        attempted > PROCESSING.maxAltaPixels
          ? PROCESSING.maxAltaPixels
          : Math.floor(attempted * 0.7);
      if (next < PROCESSING.minAltaPixels) throw error;
      maxPixels = next;
    }
  }
}

/**
 * Generates the four versions of one photo in the browser (S2, S3).
 * Replicates synology/photo_processor/photo_processor.py: `alta` is the full
 * size re-encoded JPEG (original bytes are never reused, S5), `baja` is
 * sharpened at 2080 px, `baja_ma` is `baja` plus the watermark, `min` is 200 px.
 * Handles a single file; the caller runs files sequentially to bound memory.
 */
export async function processPhoto(
  file: File,
  fileStem: string,
): Promise<ProcessedPhoto> {
  const canvases: HTMLCanvasElement[] = [];
  const track = (canvas: HTMLCanvasElement) => {
    canvases.push(canvas);
    return canvas;
  };

  const bitmap = await decodeImage(file);
  try {
    const { canvas: full, blob: alta } = await renderAlta(bitmap, track);
    bitmap.close();

    const baja = track(resizeToLongEdge(full, PROCESSING.webLongEdge));
    sharpenCanvas(baja);
    const bajaBlob = await canvasToJpeg(baja, PROCESSING.jpegQualityWeb);

    await ensureWatermarkFont();
    const watermarked = track(cloneCanvas(baja));
    drawWatermark(watermarked, fileStem);
    const bajaMa = await canvasToJpeg(watermarked, PROCESSING.jpegQualityWeb);

    const thumb = track(resizeToLongEdge(full, PROCESSING.minLongEdge));
    const min = await canvasToJpeg(thumb, PROCESSING.jpegQualityMin);

    return { alta, baja: bajaBlob, baja_ma: bajaMa, min };
  } finally {
    bitmap.close();
    canvases.forEach(releaseCanvas);
  }
}
