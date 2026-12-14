// Image pipeline parameters, mirrored from the former Synology processor
// (synology/photo_processor/config.json) so new projects keep the same output,
// except `alta`, which is JPEG q90 instead of q95 (S17: much smaller uploads,
// visually equivalent).
// Spec: odd/tasks/multimedia-project-pipeline.md, S2, S3, S6, S17.

export const MAX_FOLDER_IMAGES = 100;

export const ACCEPTED_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];
export const ACCEPTED_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

// Files the operating system drops into folders; ignored without warning.
export const IGNORED_FILE_NAMES = [".ds_store", "thumbs.db", "desktop.ini"];

export type PhotoVersion = "alta" | "baja" | "baja_ma" | "min";
export const PHOTO_VERSIONS: PhotoVersion[] = ["alta", "baja", "baja_ma", "min"];

export const PROCESSING = {
  // `alta`: q90 (the Synology processor used q95; changed in S17 for upload speed).
  jpegQualityHigh: 0.9,
  jpegQualityWeb: 0.8,
  jpegQualityMin: 0.4,
  webLongEdge: 2080,
  minLongEdge: 200,
  sharpening: { amount: 0.25 },
  // Deviation from the Synology processor (S16): `alta` is not always full size.
  // iOS Safari limits a canvas to 16,777,216 px (4096x4096) and fails or returns
  // nothing above it. There (or after any canvas failure) `alta` is scaled down
  // to fit this area; other browsers keep the full size (see processImage).
  maxAltaPixels: 16_777_216,
  // Smallest area the fallback retries reach before giving up with an error.
  minAltaPixels: 4_194_304,
} as const;

export const WATERMARK = {
  fontFamily: "Roboto Mono",
  fontSizePercent: 2.5,
  opacity: 0.8,
  color: "255, 255, 255",
  shadowColor: "0, 0, 0",
  shadowOpacity: 0.5,
  shadowOffset: 2,
  marginPercent: 3,
  line1: "mocklab©",
  line2Prefix: "Ref: ",
} as const;

// Concurrency of the browser pipeline (S17). Photos are PROCESSED one at a time
// (each one needs several full-size canvases), but the next photo is processed
// while the previous ones upload. Memory stays bounded: at most one photo being
// processed + `maxQueuedPhotos` processed and waiting + `maxConcurrentUploads`
// uploading (each photo's 4 versions already upload in parallel).
export const PIPELINE = {
  maxConcurrentUploads: 3,
  maxQueuedPhotos: 3,
} as const;
