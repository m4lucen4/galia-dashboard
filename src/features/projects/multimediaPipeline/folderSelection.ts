import {
  ACCEPTED_IMAGE_EXTENSIONS,
  ACCEPTED_IMAGE_MIME_TYPES,
  IGNORED_FILE_NAMES,
  MAX_FOLDER_IMAGES,
} from "./pipelineConfig";

export interface FolderFile {
  file: File;
  relativePath: string;
}

export type FolderSelection =
  | { ok: true; images: FolderFile[]; skipped: string[] }
  | { ok: false; reason: "empty"; skipped: string[] }
  | { ok: false; reason: "too_many"; count: number; skipped: string[] };

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
};

const baseNameOf = (path: string) => path.split("/").pop() ?? path;

const isIgnored = (path: string) => {
  const name = baseNameOf(path).toLowerCase();
  return name.startsWith(".") || IGNORED_FILE_NAMES.includes(name);
};

const isAcceptedImage = ({ file, relativePath }: FolderFile) =>
  ACCEPTED_IMAGE_EXTENSIONS.includes(extensionOf(relativePath)) &&
  (file.type === "" || ACCEPTED_IMAGE_MIME_TYPES.includes(file.type));

const naturalCompare = new Intl.Collator("es", {
  numeric: true,
  sensitivity: "base",
}).compare;

/**
 * Splits a dropped folder into the images the pipeline will process and the
 * files it skips, and enforces the per-folder limit (S6) before any work.
 * Images keep a stable natural order so their NNN numbering is predictable.
 */
export function selectFolderImages(files: FolderFile[]): FolderSelection {
  const candidates = files.filter((entry) => !isIgnored(entry.relativePath));
  const images = candidates
    .filter(isAcceptedImage)
    .sort((a, b) => naturalCompare(a.relativePath, b.relativePath));
  const skipped = candidates
    .filter((entry) => !isAcceptedImage(entry))
    .map((entry) => entry.relativePath);

  if (images.length === 0) return { ok: false, reason: "empty", skipped };
  if (images.length > MAX_FOLDER_IMAGES) {
    return { ok: false, reason: "too_many", count: images.length, skipped };
  }
  return { ok: true, images, skipped };
}

/** Recursively reads every file inside a dropped directory entry. */
export async function readDirectoryEntry(
  dirEntry: FileSystemDirectoryEntry,
  basePath = "",
): Promise<FolderFile[]> {
  const reader = dirEntry.createReader();
  const readBatch = (): Promise<FileSystemEntry[]> =>
    new Promise((resolve, reject) => reader.readEntries(resolve, reject));

  const entries: FileSystemEntry[] = [];
  let batch: FileSystemEntry[];
  do {
    batch = await readBatch();
    entries.push(...batch);
  } while (batch.length > 0);

  const results: FolderFile[] = [];
  for (const entry of entries) {
    const entryPath = basePath ? `${basePath}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      );
      results.push({ file, relativePath: entryPath });
    } else if (entry.isDirectory) {
      results.push(
        ...(await readDirectoryEntry(entry as FileSystemDirectoryEntry, entryPath)),
      );
    }
  }
  return results;
}

/** Builds the final file stem: `{projectId}-{odooId}-NNN`, or `{projectId}-NNN` without odoo id (S4). */
export function buildFileStem(
  projectId: string | number,
  index: number,
  odooId?: string | number | null,
): string {
  const sequence = String(index + 1).padStart(3, "0");
  return odooId ? `${projectId}-${odooId}-${sequence}` : `${projectId}-${sequence}`;
}
