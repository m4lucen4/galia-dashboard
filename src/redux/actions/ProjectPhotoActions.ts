import { createAsyncThunk } from "@reduxjs/toolkit";
import { supabase } from "../../helpers/supabase";
import type { FotoTag } from "../../features/projects/hooks/usePhotoProcessor";
import {
  getProjectStoragePath,
  removePhotoVersions,
} from "../../features/projects/multimediaProject/projectStorage";

function ratingToNumber(rating: string): number | null {
  if (rating === "heroica") return 10.0;
  if (rating === "principal") return 7.0;
  return null;
}

export const deleteProjectPhoto = createAsyncThunk(
  "projectPhotos/delete",
  async (
    { projectId, filename }: { projectId: string; filename: string },
    { rejectWithValue },
  ) => {
    const { error } = await supabase
      .from("project_photos")
      .delete()
      .eq("project_id", projectId)
      .eq("filename", filename);

    if (error) {
      return rejectWithValue({ message: error.message });
    }

    return filename;
  },
);

export const addProjectPhotos = createAsyncThunk(
  "projectPhotos/add",
  async (
    {
      projectId,
      fotoTags,
      nasBasePath,
    }: { projectId: string; fotoTags: FotoTag[]; nasBasePath?: string },
    { rejectWithValue },
  ) => {
    const rows = fotoTags.map((ft) => ({
      project_id: projectId,
      filename: ft.filename,
      description: ft.descripcion_corta,
      iluminacion: ft.iluminacion,
      tipo_plano: ft.tipo_plano,
      atmosfera_mood: ft.atmosfera_mood,
      materiales_visibles: ft.materiales_visibles,
      elementos_arquitectonicos: ft.elementos_arquitectonicos,
      rating: ratingToNumber(ft.rating),
      nas_base_path: nasBasePath ?? null,
      supabase_url: ft.supabase_url ?? null,
    }));

    const { error } = await supabase.from("project_photos").insert(rows);

    if (error) {
      return rejectWithValue({ message: error.message });
    }

    return rows.length;
  },
);

// S14: removes one photo of a Storage project: its `image_data` entry (if any),
// its 4 Storage objects and its `project_photos` row. Every step is idempotent,
// so a failed removal can simply be repeated (the photo stays listed until the
// row is gone). `image_data` is updated on its own, never together with the
// unsaved form fields.
export const removeStorageProjectPhoto = createAsyncThunk(
  "projectPhotos/removeStorage",
  async (
    {
      projectId,
      ownerUid,
      basePath,
      filename,
      knownUrls,
    }: {
      projectId: string;
      ownerUid: string;
      basePath: string;
      filename: string;
      /** Public `baja` URLs that identify this photo in `image_data`. */
      knownUrls: string[];
    },
    { rejectWithValue },
  ) => {
    try {
      const ownFolder = getProjectStoragePath(ownerUid, projectId);
      if (
        (basePath !== ownFolder && !basePath.startsWith(`${ownFolder}/`)) ||
        filename.includes("/")
      ) {
        throw new Error("Foto fuera de la carpeta del proyecto");
      }

      const { data: project, error: projectError } = await supabase
        .from("projects")
        .select("image_data")
        .eq("id", projectId)
        .single();
      if (projectError) throw projectError;

      const current = Array.isArray(project?.image_data)
        ? (project.image_data as { url?: string }[])
        : [];
      const next = current.filter((entry) => !entry.url || !knownUrls.includes(entry.url));
      if (next.length !== current.length) {
        const { error } = await supabase
          .from("projects")
          .update({ image_data: next })
          .eq("id", projectId);
        if (error) throw error;
      }

      await removePhotoVersions(basePath, filename);

      const { error: rowError } = await supabase
        .from("project_photos")
        .delete()
        .eq("project_id", projectId)
        .eq("storage_base_path", basePath)
        .eq("filename", filename);
      if (rowError) throw rowError;

      return { filename, removedUrls: knownUrls };
    } catch (error: unknown) {
      console.error("Error removing storage project photo:", error);
      return rejectWithValue({
        message: error instanceof Error ? error.message : "Error removing photo",
      });
    }
  },
);
