import { supabase } from "./supabase";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const STORAGE_BUCKET = "user-media";

/** Size names accepted by the NAS serve-photo Edge Function. */
export type ArchivePhotoSize = "min" | "baja_ma";

/**
 * NAS size name -> Storage version folder. Identity today (the Storage layout
 * mirrors the Synology versions: alta | baja | baja_ma | min); kept explicit so
 * the mapping lives in one place. `alta` and `baja` are also valid folders.
 */
const STORAGE_VERSION: Record<ArchivePhotoSize, string> = {
  min: "min",
  baja_ma: "baja_ma",
};

export interface ArchivePhotoUrlSource {
  id: number;
  filename: string;
  nas_base_path?: string | null;
  storage_base_path?: string | null;
}

/**
 * Image URL for an Archive photo.
 * - Storage rows (storage_base_path set): public URL in the `user-media` bucket.
 * - NAS rows: serve-photo Edge Function URL (requires the user's access token).
 */
export function archivePhotoUrl(
  photo: ArchivePhotoUrlSource,
  token: string,
  size: ArchivePhotoSize = "baja_ma",
): string {
  if (photo.storage_base_path) {
    return supabase.storage
      .from(STORAGE_BUCKET)
      .getPublicUrl(
        `${photo.storage_base_path}/${STORAGE_VERSION[size]}/${photo.filename}`,
      ).data.publicUrl;
  }
  return `${SUPABASE_URL}/functions/v1/serve-photo?id=${photo.id}&size=${size}&token=${token}`;
}
