import { supabase } from "@/helpers/supabase";
import {
  PHOTO_VERSIONS,
  type PhotoVersion,
  type ProcessedPhoto,
} from "../multimediaPipeline";

// Storage layout of projects created from multimedia (spec S4):
// user-media/{ownerUid}/proyectos/{projectId}/{alta|baja|baja_ma|min}/{stem}.jpg
export const PROJECT_MEDIA_BUCKET = "user-media";

const LIST_PAGE_SIZE = 1000;
const REMOVE_BATCH_SIZE = 100;

/** Folder that holds every Storage object of a project (`projects.user` is always the owner). */
export const getProjectStoragePath = (
  ownerUid: string,
  projectId: string | number,
): string => `${ownerUid}/proyectos/${projectId}`;

/** Lists every file under `prefix`, recursing into sub-folders and paginating. */
const listFilesRecursive = async (prefix: string): Promise<string[]> => {
  const bucket = supabase.storage.from(PROJECT_MEDIA_BUCKET);
  const files: string[] = [];
  const pending = [prefix];

  while (pending.length > 0) {
    const directory = pending.pop() as string;
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const { data, error } = await bucket.list(directory, {
        limit: LIST_PAGE_SIZE,
        offset,
        sortBy: { column: "name", order: "asc" },
      });
      if (error) throw error;
      const page = data ?? [];
      for (const entry of page) {
        const path = `${directory}/${entry.name}`;
        // Folders come back without an id.
        if ((entry as { id: string | null }).id === null) pending.push(path);
        else files.push(path);
      }
      if (page.length < LIST_PAGE_SIZE) break;
    }
  }
  return files;
};

/**
 * Removes every object under `prefix` and verifies that nothing is left
 * (a Storage RLS denial returns no error, it just removes nothing).
 */
export const removeStorageFolder = async (prefix: string): Promise<void> => {
  const bucket = supabase.storage.from(PROJECT_MEDIA_BUCKET);
  const files = await listFilesRecursive(prefix);

  for (let i = 0; i < files.length; i += REMOVE_BATCH_SIZE) {
    const { error } = await bucket.remove(files.slice(i, i + REMOVE_BATCH_SIZE));
    if (error) throw error;
  }

  if (files.length > 0 && (await listFilesRecursive(prefix)).length > 0) {
    throw new Error(`No se pudieron borrar todos los archivos de ${prefix}`);
  }
};

/** Uploads the four JPEG versions of one photo. Originals are never uploaded (S5). */
export const uploadPhotoVersions = async (
  basePath: string,
  stem: string,
  photo: ProcessedPhoto,
): Promise<void> => {
  const bucket = supabase.storage.from(PROJECT_MEDIA_BUCKET);
  const results = await Promise.all(
    PHOTO_VERSIONS.map((version) =>
      bucket.upload(`${basePath}/${version}/${stem}.jpg`, photo[version], {
        contentType: "image/jpeg",
        upsert: true,
      }),
    ),
  );

  const failed = results.find((result) => result.error);
  if (failed?.error) {
    // Do not leave a half-uploaded photo behind.
    await bucket
      .remove(PHOTO_VERSIONS.map((version) => `${basePath}/${version}/${stem}.jpg`))
      .catch(() => undefined);
    throw failed.error;
  }
};

/** Public URL of one version of a Storage project photo. */
export const getProjectPhotoUrl = (
  basePath: string,
  version: PhotoVersion,
  filename: string,
): string =>
  supabase.storage
    .from(PROJECT_MEDIA_BUCKET)
    .getPublicUrl(`${basePath}/${version}/${filename}`).data.publicUrl;

/**
 * Removes the four versions of one photo (`filename` includes `.jpg`) and
 * verifies they are gone (a Storage RLS denial removes nothing without an error).
 */
export const removePhotoVersions = async (
  basePath: string,
  filename: string,
): Promise<void> => {
  const bucket = supabase.storage.from(PROJECT_MEDIA_BUCKET);
  const { error } = await bucket.remove(
    PHOTO_VERSIONS.map((version) => `${basePath}/${version}/${filename}`),
  );
  if (error) throw error;

  for (const version of PHOTO_VERSIONS) {
    const { data, error: listError } = await bucket.list(`${basePath}/${version}`, {
      search: filename,
      limit: 10,
    });
    if (listError) throw listError;
    if ((data ?? []).some((entry) => entry.name === filename)) {
      throw new Error(`No se pudo borrar ${version}/${filename}`);
    }
  }
};

/** NNN suffix of `{projectId}[-{odoo}]-NNN[.jpg]` (0 when it has none). */
export const stemNumber = (name: string): number => {
  const match = /-(\d+)(?:\.[A-Za-z0-9]+)?$/.exec(name);
  return match ? Number(match[1]) : 0;
};

/** File names (with `.jpg`) stored in a project's `baja` folder, including photos not analysed yet. */
export const listStoredPhotoFilenames = async (basePath: string): Promise<string[]> => {
  const bucket = supabase.storage.from(PROJECT_MEDIA_BUCKET);
  const names: string[] = [];
  for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
    const { data, error } = await bucket.list(`${basePath}/baja`, {
      limit: LIST_PAGE_SIZE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw error;
    const page = data ?? [];
    for (const entry of page) {
      // Folders come back without an id.
      if ((entry as { id: string | null }).id !== null) names.push(entry.name);
    }
    if (page.length < LIST_PAGE_SIZE) break;
  }
  return names;
};
