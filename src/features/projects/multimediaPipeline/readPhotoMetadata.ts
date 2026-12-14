import exifr from "exifr";

// Mirrors read_exif_metadata in synology/photo_processor/ai_analyzer.py.
// Must run on the original file: re-encoding drops the metadata (S2, S7).

export interface PhotoMetadata {
  /** Four-digit year the photo was taken, when the file declares one. */
  year?: string;
  /** Web address found in the URL/credit fields, when present. */
  web?: string;
}

const YEAR_FIELDS = ["DateCreated", "CreateDate", "DateTimeOriginal", "ModifyDate"];
const WEB_FIELDS = ["URL", "WebStatement", "Source", "Credit"];

const yearFrom = (value: unknown): string | undefined => {
  if (value instanceof Date) {
    const year = value.getFullYear();
    return Number.isNaN(year) ? undefined : String(year).padStart(4, "0");
  }
  if (value === undefined || value === null || value === "") return undefined;
  return /^(\d{4})/.exec(String(value))?.[1];
};

const webFrom = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  return text.includes("http") || text.includes("www") ? text.trim() : undefined;
};

/** Reads year and web from EXIF/IPTC/XMP. Never throws: returns {} on any failure. */
export async function readPhotoMetadata(file: File): Promise<PhotoMetadata> {
  try {
    const raw = (await exifr.parse(file, {
      tiff: true,
      exif: true,
      iptc: true,
      xmp: true,
      mergeOutput: true,
      reviveValues: true,
    })) as Record<string, unknown> | undefined;
    if (!raw) return {};

    const metadata: PhotoMetadata = {};
    for (const field of YEAR_FIELDS) {
      const year = yearFrom(raw[field]);
      if (year) {
        metadata.year = year;
        break;
      }
    }
    for (const field of WEB_FIELDS) {
      const web = webFrom(raw[field]);
      if (web) {
        metadata.web = web;
        break;
      }
    }
    return metadata;
  } catch {
    return {};
  }
}
