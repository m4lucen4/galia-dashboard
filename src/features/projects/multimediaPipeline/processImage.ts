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
 * Deviation (S16): iOS Safari (and some mobile browsers) cap a canvas at
 * 16,777,216 px and either fail to create it or return no JPEG above it. The
 * canvas is therefore limited to `maxAltaPixels`, and if creating or encoding it
 * still fails the area is reduced by 30 % and retried, down to `minAltaPixels`.
 * So `alta` may be smaller than the original on those browsers instead of the
 * photo failing; `baja`, `baja_ma` and `min` (long edge 2080 / 200 px) are
 * derived from this canvas and are unaffected in practice (even 4 MP still has a
 * long edge above 2080 px).
 */
async function renderAlta(
  bitmap: ImageBitmap,
  track: (canvas: HTMLCanvasElement) => HTMLCanvasElement,
): Promise<{ canvas: HTMLCanvasElement; blob: Blob }> {
  let maxPixels: number = PROCESSING.maxAltaPixels;
  for (;;) {
    let canvas: HTMLCanvasElement | null = null;
    try {
      canvas = track(bitmapToCanvas(bitmap, maxPixels));
      const blob = await canvasToJpeg(canvas, PROCESSING.jpegQualityHigh);
      return { canvas, blob };
    } catch (error) {
      if (canvas) releaseCanvas(canvas);
      const attempted = Math.min(bitmap.width * bitmap.height, maxPixels);
      const next = Math.floor(attempted * 0.7);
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
