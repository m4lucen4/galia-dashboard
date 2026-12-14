import { createAsyncThunk } from "@reduxjs/toolkit";
import { ProjectDataProps, SupabaseError, ProjectImageData } from "../../types";
import { supabase } from "../../helpers/supabase";
import type { RootState } from "../store";
import { invokeGeneration, safeGenerationIssue } from "@/features/projects/services/publicationGeneration";
import type { GenerationRequest } from "@/features/projects/types/publicationGeneration";
import { removeAllProjectVideoObjects } from "@/features/projects/videos/projectVideosService";
import {
  getProjectStoragePath,
  removeStorageFolder,
} from "@/features/projects/multimediaProject/projectStorage";

// Maximum number of images a project can hold (task odd/tasks/social-video-publishing.md, S11).
export const MAX_PROJECT_IMAGES = 20;

const PROJECT_LANGUAGE_SUMMARY = `translation_settings:project_translation_settings(
  original_language, translations:project_translations(language)
)`;

export function getInitials(firstName: string, lastName: string): string {
  return `${firstName} ${lastName}`
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .split(" ")
    .filter((word): word is string => Boolean(word))
    .map((word: string) => word[0].toUpperCase())
    .join("");
}

export type CreateProjectProps = Omit<
  ProjectDataProps,
  "id" | "created_at" | "updated_at" | "requiredAI" | "prompt" | "publications"
> & {
  images?: File[];
};

export const addProject = createAsyncThunk(
  "projects/addProject",
  async (projectData: CreateProjectProps, { rejectWithValue, getState }) => {
    try {
      const { data: newProject, error } = await supabase
        .from("projects")
        .insert({
          title: projectData.title,
          state: projectData.state,
          description: projectData.description,
          keywords: projectData.keywords,
          user: projectData.user,
          weblink: projectData.weblink,
          image_data: projectData.image_data || [],
          googleMaps: projectData.googleMaps,
          category: projectData.category,
          year: projectData.year,
          showMap: projectData.showMap,
          projectCollaborators: projectData.projectCollaborators,
          nas_folder: projectData.nas_folder ?? null,
        })
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error while creating project: ${error.message}`,
          status: error.code,
        });
      }

      // Start with existing image_data from gallery selection
      const imageData: ProjectImageData[] = [...(projectData.image_data || [])];

      if (
        projectData.images &&
        projectData.images.length > 0 &&
        newProject.id
      ) {
        const imagesToUpload = projectData.images.slice(0, MAX_PROJECT_IMAGES);

        for (const [index, image] of imagesToUpload.entries()) {
          const fileExt = image.name.split(".").pop();
          const fileName = `${newProject.id}/${index}.${fileExt}`;

          const { error: uploadError } = await supabase.storage
            .from("projects-images")
            .upload(fileName, image);

          if (uploadError) {
            console.error("Error uploading image:", uploadError);
            continue;
          }

          const { data: publicUrlData } = supabase.storage
            .from("projects-images")
            .getPublicUrl(fileName);

          if (publicUrlData) {
            imageData.push({
              url: publicUrlData.publicUrl,
              status: "pending",
              processingResult: {
                timestamps: {
                  queued: new Date().toISOString(),
                },
              },
            });
          }
        }

        if (imageData.length > 0) {
          const { error: updateError } = await supabase
            .from("projects")
            .update({ image_data: imageData })
            .eq("id", newProject.id);

          if (updateError) {
            console.error("Error updating project with images:", updateError);
          } else {
            newProject.image_data = imageData;
          }
        }
      }

      // Create Synology folder for photographer users (non-blocking)
      // Skip when project comes from the multimedia pipeline — folder already
      // exists in the NAS and will be renamed after this action resolves.
      const currentUser = (getState() as RootState).auth.user;
      if (
        !projectData.nas_folder &&
        currentUser?.role === "photographer" &&
        currentUser.folder_nas &&
        newProject.id
      ) {
        const initials = getInitials(
          currentUser.first_name,
          currentUser.last_name,
        );
        const folderName = currentUser.odoo_id
          ? `${newProject.id}-${currentUser.odoo_id}-${initials}`
          : `${newProject.id}-${initials}`;
        const synologyFunctionUrl = import.meta.env
          .VITE_SUPABASE_FUNCTION_SYNOLOGY_CREATE_FOLDER;

        fetch(synologyFunctionUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
          },
          body: JSON.stringify({
            folderName,
            emailPrefix: currentUser.folder_nas,
          }),
        }).catch((err) => {
          console.error("Error creating Synology folder:", err);
        });
      }

      return {
        project: newProject,
        message: "Project created successfully",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error while creating project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

// Draft created by "Crear desde multimedia" (spec S4): the project id is needed
// before uploading, because Storage cannot rename folders. It never creates the
// Synology folder that addProject creates for photographers.
export const addMultimediaDraft = createAsyncThunk(
  "projects/addMultimediaDraft",
  async (
    { title, ownerUid }: { title: string; ownerUid: string },
    { rejectWithValue },
  ) => {
    const { data, error } = await supabase
      .from("projects")
      .insert({
        title,
        state: "draft",
        description: "",
        keywords: "",
        user: ownerUid,
        image_data: [],
        showMap: false,
        projectCollaborators: [],
        nas_folder: null,
      })
      .select("id")
      .single();

    if (error || !data) {
      return rejectWithValue({
        message: `Error while creating project: ${error?.message ?? "no data"}`,
        status: error?.code,
      });
    }
    return { projectId: String(data.id) };
  },
);

// Removes the Storage folder and photo rows of a Storage-backed project.
// `ownerUid` is always `projects.user`, also when an admin acts on their behalf.
const removeProjectStorageData = async (
  projectId: string,
  ownerUid: string,
): Promise<void> => {
  const conventionPath = getProjectStoragePath(ownerUid, projectId);
  const prefixes = new Set([conventionPath]);

  const { data: rows, error: rowsError } = await supabase
    .from("project_photos")
    .select("storage_base_path")
    .eq("project_id", projectId)
    .not("storage_base_path", "is", null);
  // 42703 = undefined column: the storage_base_path migration is not applied yet,
  // so no project can have Storage-backed rows. Never block the deletion for it.
  const missingColumn = rowsError?.code === "42703";
  if (rowsError && !missingColumn) throw rowsError;

  for (const row of rows ?? []) {
    const base = (row as { storage_base_path: string }).storage_base_path;
    // Never remove anything outside this project's own folder.
    if (base === conventionPath || base.startsWith(`${conventionPath}/`)) {
      prefixes.add(base);
    }
  }

  for (const prefix of prefixes) await removeStorageFolder(prefix);
  if (missingColumn) return;

  const { error: deleteRowsError } = await supabase
    .from("project_photos")
    .delete()
    .eq("project_id", projectId)
    .not("storage_base_path", "is", null);
  if (deleteRowsError) throw deleteRowsError;
};

// S11: cancelling a draft deletes the project, its project_photos rows and every
// Storage object under {ownerUid}/proyectos/{projectId}. The project row goes last
// so a failed cleanup can be retried.
export const discardMultimediaDraft = createAsyncThunk(
  "projects/discardMultimediaDraft",
  async (
    { projectId, ownerUid }: { projectId: string; ownerUid: string },
    { rejectWithValue },
  ) => {
    try {
      await removeProjectStorageData(projectId, ownerUid);
      await removeAllProjectVideoObjects(projectId);

      const { error } = await supabase
        .from("projects")
        .delete()
        .eq("id", projectId);
      if (error) throw error;

      return { projectId };
    } catch (error: unknown) {
      const detail =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "message" in error
            ? String((error as { message: unknown }).message)
            : "unknown error";
      return rejectWithValue({
        message: `Error discarding draft project: ${detail}`,
        status: 500,
      });
    }
  },
);

export const updateProject = createAsyncThunk(
  "projects/updateProject",
  async (
    projectData: CreateProjectProps & { id: string },
    { rejectWithValue },
  ) => {
    try {
      const imageData = projectData.image_data || [];

      if (projectData.images && projectData.images.length > 0) {
        const imagesToUpload = projectData.images.slice(
          0,
          MAX_PROJECT_IMAGES - imageData.length,
        );

        for (const [index, image] of imagesToUpload.entries()) {
          const fileExt = image.name.split(".").pop();
          const fileName = `${
            projectData.id
          }/${Date.now()}_${index}.${fileExt}`;

          const { error: uploadError } = await supabase.storage
            .from("projects-images")
            .upload(fileName, image);

          if (uploadError) {
            console.error("Error uploading image:", uploadError);
            continue;
          }

          const { data: publicUrlData } = supabase.storage
            .from("projects-images")
            .getPublicUrl(fileName);

          if (publicUrlData) {
            imageData.push({
              url: publicUrlData.publicUrl,
              status: "pending",
              processingResult: {
                timestamps: {
                  queued: new Date().toISOString(),
                },
              },
            });
          }
        }
      }

      const { data: updatedProject, error } = await supabase
        .from("projects")
        .update({
          updated_at: new Date().toISOString(),
          title: projectData.title,
          state: projectData.state,
          description: projectData.description,
          keywords: projectData.keywords,
          weblink: projectData.weblink,
          image_data: imageData,
          googleMaps: projectData.googleMaps,
          category: projectData.category,
          year: projectData.year,
          showMap: projectData.showMap,
          projectCollaborators: projectData.projectCollaborators,
        })
        .eq("id", projectData.id)
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error while updating project: ${error.message}`,
          status: error.code,
        });
      }

      return {
        project: updatedProject,
        message: "Project updated successfully",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error while updating project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

export const fetchProjects = createAsyncThunk(
  "projects/fetchProjects",
  async (_, { rejectWithValue }) => {
    try {
      const { data: projects, error } = await supabase
        .from("projects")
        .select(
          `
          *, id::text,
          ${PROJECT_LANGUAGE_SUMMARY},
          userData:userData(
            id,
            created_at,
            updated_at,
            uid,
            active,
            avatar_url,
            first_name,
            last_name,
            email,
            phone,
            company,
            description,
            vat,
            role,
            language,
            odoo_id,
            folder_nas
          )
        `,
        )
        .order("created_at", { ascending: false });

      if (error) {
        return rejectWithValue({
          message: `Error getting projects list: ${error.message}`,
          status: error.code,
        });
      }

      if (!projects || projects.length === 0) {
        return {
          projects: [],
          message: "Don't have any projects yet",
        };
      }

      return {
        projects: projects,
        message: `${projects.length} projects found`,
      };
    } catch (error: unknown) {
      console.error("Error in fetchProjects:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error ? error.message : "Error retrieving projects",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

export const fetchProjectById = createAsyncThunk(
  "projects/fetchProjectById",
  async (projectId: string, { rejectWithValue }) => {
    try {
      const { data: project, error } = await supabase
        .from("projects")
        .select(
          `
          *,
          userData:userData(
            id,
            uid,
            active,
            avatar_url,
            first_name,
            last_name,
            email,
            phone,
            company,
            description,
            vat,
            role,
            language,
            odoo_id,
            folder_nas
          )
        `,
        )
        .eq("id", projectId)
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error getting project: ${error.message}`,
          status: error.code,
        });
      }

      if (!project) {
        return rejectWithValue({
          message: `Project with id ${projectId} not found`,
          status: 404,
        });
      }

      return {
        project,
        message: "Project found successfully",
      };
    } catch (error: unknown) {
      console.error("Error in fetchProjectById:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error ? error.message : "Error retrieving project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

export const fetchProjectsByUserId = createAsyncThunk(
  "projects/fetchProjectsByUserId",
  async (userId: string, { rejectWithValue }) => {
    try {
      const { data: projects, error } = await supabase
        .from("projects")
        .select(`*, id::text, ${PROJECT_LANGUAGE_SUMMARY}`)
        .or(`user.eq.${userId},assigned.eq.${userId}`)
        .order("created_at", { ascending: false });

      if (error) {
        return rejectWithValue({
          message: `Error getting user's projects: ${error.message}`,
          status: error.code,
        });
      }

      if (!projects || projects.length === 0) {
        return {
          projects: [],
          message: `No projects found for user ${userId}`,
        };
      }

      return {
        projects,
        message: `${projects.length} projects found for user ${userId} (created and assigned)`,
      };
    } catch (error: unknown) {
      console.error("Error in fetchProjectsByUserId:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error retrieving user's projects",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

// Acceptance is not completion: only the worker can materialize previews.
export const updateProjectPreview = createAsyncThunk(
  "projects/updateProjectPreview",
  async ({ actor, request }: { actor: string; request: GenerationRequest }, { rejectWithValue, getState }) => {
    try {
      const { data, error } = await supabase.auth.getUser();
      if (error || data.user?.id !== actor || (getState() as RootState).auth.user?.uid !== actor) {
        return rejectWithValue({ code: "unauthorized" });
      }
      return await invokeGeneration(request);
    } catch (error: unknown) {
      return rejectWithValue(safeGenerationIssue(error));
    }
  },
);

export const updateProjectDraft = createAsyncThunk(
  "projects/updateProjectDraft",
  async (projectId: string, { rejectWithValue }) => {
    try {
      const { data: updatedProject, error } = await supabase
        .from("projects")
        .update({
          updated_at: new Date().toISOString(),
          state: "draft",
        })
        .eq("id", projectId)
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error updating project state: ${error.message}`,
          status: error.code,
        });
      }

      return {
        project: updatedProject,
        message: "Project state updated to draft",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error updating project state",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

export const deleteProject = createAsyncThunk(
  "projects/deleteProject",
  async (projectId: string, { rejectWithValue }) => {
    try {
      const { data: project, error: fetchError } = await supabase
        .from("projects")
        .select("image_data, user")
        .eq("id", projectId)
        .single();

      if (fetchError) {
        return rejectWithValue({
          message: `Error fetching project for deletion: ${fetchError.message}`,
          status: fetchError.code,
        });
      }

      // Project videos live in their own bucket and are not removed by the row cascade.
      // They go first: if their cleanup fails the project stays intact, images included.
      try {
        await removeAllProjectVideoObjects(projectId);
      } catch (videoCleanupError) {
        const detail =
          videoCleanupError instanceof Error
            ? videoCleanupError.message
            : "unknown error";
        return rejectWithValue({
          message: `Error deleting project videos: ${detail}`,
          status: 500,
        });
      }

      // Projects created from multimedia keep their photos in user-media
      // ({owner uid}/proyectos/{id}). Same rule: a failure keeps the project intact.
      if (project?.user) {
        try {
          await removeProjectStorageData(projectId, project.user as string);
        } catch (storageCleanupError) {
          const detail =
            storageCleanupError instanceof Error
              ? storageCleanupError.message
              : "unknown error";
          return rejectWithValue({
            message: `Error deleting project photos: ${detail}`,
            status: 500,
          });
        }
      }

      if (project?.image_data && Array.isArray(project.image_data)) {
        for (const imageInfo of project.image_data) {
          if (imageInfo.url) {
            const urlParts = imageInfo.url.split("/");
            const fileName = urlParts.slice(-2).join("/");

            const { error: deleteImageError } = await supabase.storage
              .from("projects-images")
              .remove([fileName]);

            if (deleteImageError) {
              console.error("Error deleting image:", deleteImageError);
            }
          }
        }
      }

      const { error: deleteError } = await supabase
        .from("projects")
        .delete()
        .eq("id", projectId);

      if (deleteError) {
        return rejectWithValue({
          message: `Error deleting project: ${deleteError.message}`,
          status: deleteError.code,
        });
      }

      return {
        projectId,
        message: "Project deleted successfully",
      };
    } catch (error: unknown) {
      console.error("Error in deleteProject:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error ? error.message : "Error deleting project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);

export const assignProject = createAsyncThunk(
  "projects/assignProject",
  async (
    {
      projectId,
      assignedUserId,
    }: { projectId: string; assignedUserId: string },
    { rejectWithValue },
  ) => {
    try {
      // Fetch original project
      const { data: originalProject, error: fetchError } = await supabase
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .single();

      if (fetchError || !originalProject) {
        return rejectWithValue({
          message: `Error fetching project: ${fetchError?.message}`,
          status: fetchError?.code,
        });
      }

      // Copy images in Storage to the assignee's folder.
      // URLs can be from any bucket; extract bucket + path from the public URL.
      // Strip query params before parsing to avoid corrupt paths.
      const PUBLIC_MARKER = "/object/public/";
      const originalUserId = originalProject.user;

      const newImageData: ProjectImageData[] = [];
      for (const img of originalProject.image_data ?? []) {
        const cleanUrl = img.url.split("?")[0];
        const markerIdx = cleanUrl.indexOf(PUBLIC_MARKER);
        if (markerIdx === -1) continue;
        const bucketAndPath = cleanUrl.slice(markerIdx + PUBLIC_MARKER.length);
        const slashIdx = bucketAndPath.indexOf("/");
        if (slashIdx === -1) continue;
        const bucket = bucketAndPath.slice(0, slashIdx);
        const sourcePath = bucketAndPath.slice(slashIdx + 1);
        const destPath = sourcePath.replace(
          new RegExp(`^${originalUserId}/`),
          `${assignedUserId}/`,
        );
        if (destPath === sourcePath) continue;

        const { error: copyError } = await supabase.storage
          .from(bucket)
          .copy(sourcePath, destPath);

        if (!copyError) {
          const { data: publicUrlData } = supabase.storage
            .from(bucket)
            .getPublicUrl(destPath);
          newImageData.push({ url: publicUrlData.publicUrl, status: "pending" });
        }
      }

      // The database copies project + language records atomically. Storage copies
      // above retain the existing best-effort behavior.
      const { data: newProject, error: insertError } = await supabase
        .rpc("assign_project_with_translations", {
          source_project_id: projectId,
          target_user_id: assignedUserId,
          copied_images: newImageData,
        });

      if (insertError || !newProject) {
        return rejectWithValue({
          message: `Error duplicating project: ${insertError?.message}`,
          status: insertError?.code,
        });
      }

      return { project: newProject };
    } catch (error: unknown) {
      console.error("Error in assignProject:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error ? error.message : "Error assigning project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  },
);
