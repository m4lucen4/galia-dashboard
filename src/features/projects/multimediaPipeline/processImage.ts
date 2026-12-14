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
    const full = track(bitmapToCanvas(bitmap));
    bitmap.close();

    const alta = await canvasToJpeg(full, PROCESSING.jpegQualityHigh);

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
