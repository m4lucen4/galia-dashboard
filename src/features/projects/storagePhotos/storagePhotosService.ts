import { supabase } from "@/helpers/supabase";
import { getProjectPhotoUrl } from "../multimediaProject/projectStorage";

// Data access of the Storage photo manager (spec S14).

export type PhotoRating = "heroica" | "principal" | "apoyo";

export interface StoragePhoto {
  /** `{stem}.jpg` */
  filename: string;
  /** `{ownerUid}/proyectos/{projectId}` */
  basePath: string;
  description: string;
  rating: PhotoRating;
  /** Public `baja` URL stored in the row, when present. */
  supabaseUrl: string | null;
  thumbUrl: string;
  /** Public `baja` URL computed from the path (what `image_data` holds). */
  bajaUrl: string;
}

// project_photos.rating: heroica 10, principal 7, apoyo null.
const ratingOf = (value: number | null): PhotoRating => {
  if (value !== null && value >= 9) return "heroica";
  if (value !== null && value >= 6) return "principal";
  return "apoyo";
};

const RATING_ORDER: Record<PhotoRating, number> = { heroica: 0, principal: 1, apoyo: 2 };

const naturalCompare = new Intl.Collator("es", { numeric: true }).compare;

/** Rows of the project whose files live in Storage, heroica first. */
export const fetchStoragePhotos = async (
  projectId: string,
): Promise<StoragePhoto[]> => {
  const { data, error } = await supabase
    .from("project_photos")
    .select("filename, description, rating, storage_base_path, supabase_url")
    .eq("project_id", projectId)
    .not("storage_base_path", "is", null);
  if (error) throw error;

  return (data ?? [])
    .map((row) => {
      const basePath = row.storage_base_path as string;
      const filename = row.filename as string;
      return {
        filename,
        basePath,
        description: (row.description as string | null) ?? "",
        rating: ratingOf(row.rating as number | null),
        supabaseUrl: (row.supabase_url as string | null) ?? null,
        thumbUrl: getProjectPhotoUrl(basePath, "min", filename),
        bajaUrl: getProjectPhotoUrl(basePath, "baja", filename),
      };
    })
    .sort(
      (a, b) =>
        RATING_ORDER[a.rating] - RATING_ORDER[b.rating] ||
        naturalCompare(a.filename, b.filename),
    );
};

/** `odoo_id` of the project owner (`projects.user`); null when the owner has none. */
export const fetchOwnerOdooId = async (
  ownerUid: string,
): Promise<string | number | null> => {
  const { data, error } = await supabase
    .from("userData")
    .select("odoo_id")
    .eq("uid", ownerUid)
    .maybeSingle();
  if (error) throw error;
  return (data?.odoo_id as string | number | null | undefined) ?? null;
};
