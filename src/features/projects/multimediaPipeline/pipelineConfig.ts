// Image pipeline parameters, mirrored from the former Synology processor
// (synology/photo_processor/config.json) so new projects keep the same output.
// Spec: odd/tasks/multimedia-project-pipeline.md, S2, S3, S6.

export const MAX_FOLDER_IMAGES = 100;

export const ACCEPTED_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];
export const ACCEPTED_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

// Files the operating system drops into folders; ignored without warning.
export const IGNORED_FILE_NAMES = [".ds_store", "thumbs.db", "desktop.ini"];

export type PhotoVersion = "alta" | "baja" | "baja_ma" | "min";
export const PHOTO_VERSIONS: PhotoVersion[] = ["alta", "baja", "baja_ma", "min"];

export const PROCESSING = {
  jpegQualityHigh: 0.95,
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
