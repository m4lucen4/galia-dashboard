import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  PreviewProjectDataProps,
  ProjectImageData,
  SocialNetworksCheck,
  SupabaseError,
  UpdatePreviewProjectProps,
  UpdateProjectPublishingProps,
} from "../../types";
import { supabase } from "../../helpers/supabase";
import { removeAllPublicationVariantObjects } from "@/features/postPreview/services/publicationMediaVariants";
import type { RootState } from "../store";

export type CreateProjectProps = Omit<
  PreviewProjectDataProps,
  "id" | "created_at" | "updated_at"
> & {
  images?: File[];
};

export const fetchPreviewProjects = createAsyncThunk(
  "projectsPreview/fetchProjects",
  async (_, { rejectWithValue }) => {
    try {
      const { data: projects, error } = await supabase
        .from("projectsPreview")
        .select("*")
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
  }
);

export const fetchPreviewProjectById = createAsyncThunk(
  "projectsPreview/fetchProjectById",
  async (projectId: string, { rejectWithValue }) => {
    try {
      const { data: project, error } = await supabase
        .from("projectsPreview")
        .select("*")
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
  }
);

export const fetchPreviewProjectsByUserId = createAsyncThunk(
  "projectsPreview/fetchProjectsByUserId",
  async (userId: string, { rejectWithValue, getState, signal }) => {
    try {
      const verifyActor = async () => {
        const { data, error } = await supabase.auth.getUser();
        if (error || data.user?.id !== userId || (getState() as RootState).auth.user?.uid !== userId) {
          throw new Error("Unauthorized preview listing");
        }
      };
      await verifyActor();
      const projects: PreviewProjectDataProps[] = [];
      const pageSize = 200;
      for (let offset = 0; ;) {
        // This read-only RPC filters on auth.uid() inside SQL, including fresh
        // parent/assignment checks. Never fetch all previews and filter locally.
        const { data, error, count } = await supabase
          .rpc("preview_projects_for_current_user", {}, { count: "exact" })
          .select("*,id::text,project_id::text")
          .order("created_at", { ascending: false }).order("id", { ascending: false })
          .range(offset, offset + pageSize - 1).abortSignal(signal);
        if (error) throw new Error("Error retrieving user's projects");
        if (!Array.isArray(data) || !Number.isSafeInteger(count) || count === null || count < 0
          || (data.length === 0 && offset < count)) throw new Error("Incomplete preview listing");
        for (const row of data) {
          if (!row || typeof row.id !== "string" || !/^[1-9]\d*$/.test(row.id)
            || (row.project_id !== null && (typeof row.project_id !== "string" || !/^-?\d+$/.test(row.project_id)))) {
            throw new Error("Invalid preview identity");
          }
          projects.push(row as PreviewProjectDataProps);
        }
        offset += data.length;
        // Follow the exact count even if PostgREST caps pages below our request.
        if (offset >= count) break;
        await verifyActor();
      }
      await verifyActor();

      if (projects.length === 0) {
        return {
          projects: [],
          message: `No projects found for user ${userId}`,
        };
      }

      return {
        projects,
        message: `${projects.length} projects found for user ${userId}`,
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
  }
);

export const updateProjectPublishing = createAsyncThunk(
  "projectsPreview/updateProjectPublishing",
  async (data: UpdateProjectPublishingProps, { rejectWithValue }) => {
    try {
      const { projectId, publishDate, checkSocialNetworks, publishNow } = data;

      const updateData: {
        publishDate?: string | null;
        checkSocialNetworks?: SocialNetworksCheck;
        state?: string;
      } = {};

      if (publishDate !== undefined) {
        updateData.publishDate = publishDate === "" ? null : publishDate;
      }

      if (checkSocialNetworks !== undefined) {
        updateData.checkSocialNetworks = checkSocialNetworks;
      }

      const hasPublishDate = publishDate && publishDate !== "";
      const hasSocialNetworks =
        checkSocialNetworks?.instagram || checkSocialNetworks?.linkedln;

      if (hasPublishDate && hasSocialNetworks) {
        updateData.state = "scheduled";
      } else {
        updateData.state = "preview";
      }

      const { data: updatedProject, error } = await supabase
        .from("projectsPreview")
        .update(updateData)
        .eq("id", projectId)
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error updating project publishing info: ${error.message}`,
          status: error.code,
        });
      }

      // Only trigger instant publication webhook if publishNow is explicitly true
      if (publishNow === true) {
        const webhookUrl = `${
          import.meta.env.VITE_SUPABASE_FUNCTION_N8N_INSTANT_PUBLICATION
        }?id=${projectId}`;

        try {
          const webhookResponse = await fetch(webhookUrl, {
            method: "GET",
            headers: {
              Accept: "application/json",
            },
          });

          if (!webhookResponse.ok) {
            console.error(
              "Error calling instant publication webhook:",
              await webhookResponse.text()
            );
          }
        } catch (webhookError) {
          console.error(
            "Failed to call instant publication workflow:",
            webhookError
          );
        }
      }

      return {
        project: updatedProject,
        message: "Project publishing info updated successfully",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error updating project publishing info",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  }
);

export const updatePreviewProject = createAsyncThunk(
  "projectsPreview/updateProject",
  async (data: UpdatePreviewProjectProps, { rejectWithValue }) => {
    try {
      const { projectId, description_rich, image_data, versions, video_id } =
        data;

      const updateData: {
        description_rich?: string;
        image_data?: Array<ProjectImageData>;
        versions?: any[];
        video_id?: string | null;
      } = {};

      if (description_rich !== undefined) {
        updateData.description_rich = description_rich;
      }

      if (image_data !== undefined) {
        updateData.image_data = image_data;
      }

      if (versions !== undefined) {
        updateData.versions = versions;
      }

      if (video_id !== undefined) {
        updateData.video_id = video_id;
      }

      const { data: updatedProject, error } = await supabase
        .from("projectsPreview")
        .update(updateData)
        .eq("id", projectId)
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error updating project: ${error.message}`,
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
          error instanceof Error ? error.message : "Error updating project",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  }
);

export const deletePreviewProject = createAsyncThunk(
  "projectsPreview/deleteProject",
  async (projectId: string, { rejectWithValue }) => {
    try {
      // Variant objects first: once the row is gone the bucket policy denies their removal.
      try {
        await removeAllPublicationVariantObjects(projectId);
      } catch (variantError) {
        return rejectWithValue({
          message: `Error eliminando las imágenes adaptadas de la publicación: ${
            variantError instanceof Error ? variantError.message : String(variantError)
          }`,
          status: 500,
        });
      }

      const { error } = await supabase
        .from("projectsPreview")
        .delete()
        .eq("id", projectId);

      if (error) {
        return rejectWithValue({
          message: `Error eliminando el proyecto: ${error.message}`,
          status: error.code,
        });
      }

      return {
        projectId,
        message: "Proyecto eliminado correctamente",
      };
    } catch (error: unknown) {
      console.error("Error en deletePreviewProject:", error);
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error al eliminar el proyecto",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  }
);

export const resetProjectToPreview = createAsyncThunk(
  "projectsPreview/resetProjectToPreview",
  async (projectId: string, { rejectWithValue }) => {
    try {
      const updateData = {
        state: "preview",
        publishDate: null,
        checkSocialNetworks: null,
        instagramResult: null,
        linkedlnResult: null,
      };

      const { data: updatedProject, error } = await supabase
        .from("projectsPreview")
        .update(updateData)
        .eq("id", projectId)
        .select()
        .single();

      if (error) {
        return rejectWithValue({
          message: `Error resetting project to preview: ${error.message}`,
          status: error.code,
        });
      }

      return {
        project: updatedProject,
        message: "Project reset to preview successfully",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error resetting project to preview",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  }
);

export const updateMainVersion = createAsyncThunk(
  "projectsPreview/updateMainVersion",
  async (
    { projectId, versionId }: { projectId: string; versionId: string },
    { rejectWithValue }
  ) => {
    try {
      // First, fetch the current project to get the versions array
      const { data: project, error: fetchError } = await supabase
        .from("projectsPreview")
        .select("versions")
        .eq("id", projectId)
        .single();

      if (fetchError) {
        return rejectWithValue({
          message: `Error fetching project: ${fetchError.message}`,
          status: fetchError.code,
        });
      }

      if (!project?.versions || project.versions.length === 0) {
        return rejectWithValue({
          message: "No versions found for this project",
          status: 404,
        });
      }

      // Update the versions array: set the selected version as main and others as false
      const updatedVersions = project.versions.map((version: any) => ({
        ...version,
        main: version.id === versionId,
      }));

      // Update the project with the new versions array
      const { data: updatedProject, error: updateError } = await supabase
        .from("projectsPreview")
        .update({ versions: updatedVersions })
        .eq("id", projectId)
        .select()
        .single();

      if (updateError) {
        return rejectWithValue({
          message: `Error updating main version: ${updateError.message}`,
          status: updateError.code,
        });
      }

      return {
        project: updatedProject,
        message: "Main version updated successfully",
      };
    } catch (error: unknown) {
      const appError: SupabaseError = {
        message:
          error instanceof Error
            ? error.message
            : "Error updating main version",
        status: 500,
      };
      return rejectWithValue(appError);
    }
  }
);
