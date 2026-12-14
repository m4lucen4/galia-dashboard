import { createAsyncThunk } from "@reduxjs/toolkit";
import { supabase } from "../../helpers/supabase";
import i18n from "../../i18n";
import { FileItem, FolderItem, UploadProgress } from "../../types";

const BUCKET_NAME = "user-media";
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const PROJECTS_ROOT_SEGMENT = "proyectos";

type MoveMediaRollbackFailure = {
  status: "partial" | "failed";
  message: string;
  originalError: string;
  movedCount: number;
  rolledBackCount: number;
  rollbackFailedCount: number;
  rollbackFailedPaths: string[];
};

export type MoveMediaFailure =
  | { status: "referenced" | "validation" | "conflict" | "failed"; message: string }
  | MoveMediaRollbackFailure;

type MoveMediaResponse = MoveMediaFailure | { status: "moved"; movedCount: number };

export const fetchMediaItems = createAsyncThunk(
  "multimedia/fetchMediaItems",
  async (
    { userId, path }: { userId: string; path: string },
    { rejectWithValue }
  ) => {
    try {
      const folderPath = `${userId}${path}`;

      const { data: files, error: filesError } = await supabase.storage
        .from(BUCKET_NAME)
        .list(folderPath);

      if (filesError) {
        throw filesError;
      }

      if (!files) {
        return { files: [], folders: [] };
      }

      const fileItems: FileItem[] = [];
      const folderItems: FolderItem[] = [];

      for (const item of files) {
        // Skip .keep files (technical files used to maintain empty folders)
        if (item.name === ".keep") {
          continue;
        }

        const itemPath = path === "/" ? `/${item.name}` : `${path}/${item.name}`;

        if (item.id === null) {
          folderItems.push({
            id: item.name,
            name: item.name,
            type: "folder",
            path: itemPath,
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            user_id: userId,
            parent_path: path,
          });
        } else {
          const { data: urlData } = supabase.storage
            .from(BUCKET_NAME)
            .getPublicUrl(`${userId}${itemPath}`);

          fileItems.push({
            id: item.id,
            name: item.name,
            type: "file",
            path: itemPath,
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            size: item.metadata?.size || 0,
            mime_type: item.metadata?.mimetype || "application/octet-stream",
            url: urlData.publicUrl,
            user_id: userId,
          });
        }
      }

      return { files: fileItems, folders: folderItems };
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error fetching media items"
      );
    }
  }
);

export const createFolder = createAsyncThunk(
  "multimedia/createFolder",
  async (
    { userId, path, folderName }: { userId: string; path: string; folderName: string },
    { rejectWithValue }
  ) => {
    try {
      const folderPath = path === "/" ? `/${folderName}` : `${path}/${folderName}`;
      const fullPath = `${userId}${folderPath}/.keep`;

      const { error } = await supabase.storage
        .from(BUCKET_NAME)
        .upload(fullPath, new Blob([""]), {
          contentType: "text/plain",
        });

      if (error) {
        throw error;
      }

      return {
        folder: {
          id: folderName,
          name: folderName,
          type: "folder" as const,
          path: folderPath,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          user_id: userId,
          parent_path: path,
        },
      };
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error creating folder"
      );
    }
  }
);

export const uploadFiles = createAsyncThunk(
  "multimedia/uploadFiles",
  async (
    {
      userId,
      path,
      files,
    }: {
      userId: string;
      path: string;
      files: File[];
      onProgress?: (progress: UploadProgress[]) => void;
    },
    { rejectWithValue }
  ) => {
    try {
      if (files.length > 25) {
        throw new Error("Maximum 25 files allowed");
      }

      const uploadPromises = files.map(async (file) => {
        if (file.size > MAX_FILE_SIZE) {
          throw new Error(`${file.name} exceeds 5MB limit`);
        }

        if (!file.type.startsWith("image/")) {
          throw new Error(`${file.name} is not an image`);
        }

        const filePath = path === "/" ? `/${file.name}` : `${path}/${file.name}`;
        const fullPath = `${userId}${filePath}`;

        const { data, error } = await supabase.storage
          .from(BUCKET_NAME)
          .upload(fullPath, file, {
            contentType: file.type,
            upsert: false,
          });

        if (error) {
          throw error;
        }

        const { data: urlData } = supabase.storage
          .from(BUCKET_NAME)
          .getPublicUrl(fullPath);

        return {
          id: data.id || file.name,
          name: file.name,
          type: "file" as const,
          path: filePath,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          size: file.size,
          mime_type: file.type,
          url: urlData.publicUrl,
          user_id: userId,
        };
      });

      const uploadedFiles = await Promise.all(uploadPromises);

      return { files: uploadedFiles };
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error uploading files"
      );
    }
  }
);

// Returns the title of the first existing project whose photos are inside the
// given items (`/proyectos/{projectId}/...` or the `/proyectos` root), or null.
// Orphan folders (project already deleted) are not protected.
async function findProtectingProjectTitle(
  userId: string,
  items: { path: string; type: "file" | "folder" }[]
): Promise<string | null> {
  const projectIds = new Set<string>();

  for (const item of items) {
    const segments = item.path.split("/").filter(Boolean);
    if (segments[0] !== PROJECTS_ROOT_SEGMENT) continue;

    if (segments.length > 1) {
      projectIds.add(segments[1]);
    } else if (item.type === "folder") {
      const { data: children, error } = await supabase.storage
        .from(BUCKET_NAME)
        .list(`${userId}/${PROJECTS_ROOT_SEGMENT}`, { limit: 10000 });
      if (error) throw error;
      for (const child of children ?? []) {
        if (child.id === null) projectIds.add(child.name);
      }
    }
  }

  // projects.id is a bigint: any other folder name cannot match a project.
  const numericIds = [...projectIds].filter((id) => /^\d+$/.test(id));
  if (numericIds.length === 0) return null;

  const { data, error } = await supabase
    .from("projects")
    .select("id, title")
    .in("id", numericIds)
    .limit(1);
  if (error) throw error;

  return data && data.length > 0 ? (data[0].title as string) ?? "" : null;
}

export const deleteItems = createAsyncThunk(
  "multimedia/deleteItems",
  async (
    {
      userId,
      items,
    }: {
      userId: string;
      items: { path: string; type: "file" | "folder" }[];
    },
    { rejectWithValue }
  ) => {
    try {
      const protectingTitle = await findProtectingProjectTitle(userId, items);
      if (protectingTitle !== null) {
        return rejectWithValue(
          i18n.t("multimedia.deleteBlockedByProject", { title: protectingTitle })
        );
      }

      const filesToDelete: string[] = [];

      for (const item of items) {
        if (item.type === "folder") {
          const folderPath = `${userId}${item.path}`;
          const { data: folderContents } = await supabase.storage
            .from(BUCKET_NAME)
            .list(folderPath);

          if (folderContents) {
            const allFiles = await getAllFilesRecursive(folderPath, folderContents);
            filesToDelete.push(...allFiles);
          }
        } else {
          filesToDelete.push(`${userId}${item.path}`);
        }
      }

      if (filesToDelete.length > 0) {
        const { error } = await supabase.storage
          .from(BUCKET_NAME)
          .remove(filesToDelete);

        if (error) {
          throw error;
        }
      }

      return { deletedItems: items.map((item) => item.path) };
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error deleting items"
      );
    }
  }
);

async function getAllFilesRecursive(
  basePath: string,
  items: Array<{ name: string; id: string | null }>
): Promise<string[]> {
  const files: string[] = [];

  for (const item of items) {
    const itemPath = `${basePath}/${item.name}`;

    if (item.id === null) {
      const { data: subItems } = await supabase.storage
        .from(BUCKET_NAME)
        .list(itemPath);

      if (subItems) {
        const subFiles = await getAllFilesRecursive(itemPath, subItems);
        files.push(...subFiles);
      }
    } else {
      files.push(itemPath);
    }
  }

  return files;
}

export const renameItem = createAsyncThunk(
  "multimedia/renameItem",
  async (
    {
      userId,
      oldPath,
      newName,
    }: {
      userId: string;
      oldPath: string;
      newName: string;
      type: "file" | "folder";
    },
    { rejectWithValue }
  ) => {
    try {
      const pathParts = oldPath.split("/");
      pathParts[pathParts.length - 1] = newName;
      const newPath = pathParts.join("/");

      const oldFullPath = `${userId}${oldPath}`;
      const newFullPath = `${userId}${newPath}`;

      const { error } = await supabase.storage
        .from(BUCKET_NAME)
        .move(oldFullPath, newFullPath);

      if (error) {
        throw error;
      }

      return { oldPath, newPath, newName };
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error renaming item"
      );
    }
  }
);

export const moveItems = createAsyncThunk(
  "multimedia/moveItems",
  async (
    args: {
      userId: string;
      items: { path: string; name: string }[];
      destinationPath: string;
    },
    { rejectWithValue }
  ) => {
    try {
      const { data, error } = await supabase.functions.invoke<MoveMediaResponse>(
        "move-user-media",
        { body: { items: args.items, destinationPath: args.destinationPath } }
      );

      if (error) throw new Error(error.message || "Error moving items");
      if (!data) throw new Error("No move response received");
      if (data.status !== "moved") return rejectWithValue(data);

      return data;
    } catch (error) {
      return rejectWithValue(
        error instanceof Error ? error.message : "Error moving items"
      );
    }
  }
);
