import { useState, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  ProjectDataProps,
  ProjectImageData,
  ProjectCollaboratorsProps,
  FileItem as FileItemType,
  UserDataProps,
} from "../../../types";
import { CreateProjectProps } from "../../../redux/actions/ProjectActions";
import { ImageItem } from "../../../components/shared/ui/ImageDragList";
import { normalizeUrl } from "../../../helpers";

interface UseProjectsFormProps {
  initialData?: ProjectDataProps;
  user: UserDataProps;
  onSubmit: (project: CreateProjectProps) => void;
}

const ensureCollaboratorIds = (
  collaborators: ProjectCollaboratorsProps[] | undefined,
): ProjectCollaboratorsProps[] => {
  const usedIds = new Set<string>();

  return (collaborators ?? []).map((collaborator) => {
    const existingId = collaborator.id;
    const isValidId =
      typeof existingId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        existingId,
      ) &&
      !usedIds.has(existingId);
    const id = isValidId ? existingId : crypto.randomUUID();

    usedIds.add(id);
    return { ...collaborator, id };
  });
};

// Legacy columns (`requiredAI`, `prompt`) still arrive from `select *` reads and
// must not leak back through initial data or stale form state.
const omitGenerationSettings = (
  data: CreateProjectProps &
    Partial<Pick<ProjectDataProps, "publications">> & {
      requiredAI?: unknown;
      prompt?: unknown;
    },
): CreateProjectProps => {
  const projectData = { ...data };
  delete projectData.requiredAI;
  delete projectData.prompt;
  delete projectData.publications;
  return projectData;
};

export const useProjectsForm = ({
  initialData,
  user,
  onSubmit,
}: UseProjectsFormProps) => {
  const defaultFormData: CreateProjectProps = {
    user: user?.uid,
    title: "",
    state: "draft",
    description: "",
    keywords: "",
    weblink: "",
    image_data: [],
    googleMaps: "",
    showMap: false,
    projectCollaborators: [],
  };

  const [formData, setFormData] = useState<CreateProjectProps>(() => ({
    ...omitGenerationSettings(initialData || defaultFormData),
    projectCollaborators: ensureCollaboratorIds(
      initialData?.projectCollaborators,
    ),
  }));
  const { t } = useTranslation();
  // Shown under the title when a submit is attempted with a blank title (a draft
  // from loose images starts without one, S16).
  const [titleError, setTitleError] = useState<string | undefined>();
  const [allImages, setAllImages] = useState<ImageItem[]>([]);
  // URLs of Storage photos removed from the project (S14). The removal is already
  // persisted, so a re-sync from a stale `initialData` must not bring them back.
  const removedUrlsRef = useRef<{ projectId?: string; urls: Set<string> }>({
    urls: new Set(),
  });

  // Sync initialData prop changes to local state when editing different projects.
  useLayoutEffect(() => {
    if (initialData) {
      if (removedUrlsRef.current.projectId !== initialData.id) {
        removedUrlsRef.current = { projectId: initialData.id, urls: new Set() };
      }
      const removed = removedUrlsRef.current.urls;
      const imageData = (initialData.image_data ?? []).filter(
        (img) => !removed.has(img.url),
      );
      setFormData({
        ...omitGenerationSettings(initialData),
        image_data: imageData,
        projectCollaborators: ensureCollaboratorIds(
          initialData.projectCollaborators,
        ),
      });

      if (imageData.length > 0) {
        const existingImageItems: ImageItem[] = imageData.map(
          (img, index) => ({
            id: `existing-${index}`,
            type: "existing" as const,
            url: img.url,
            originalIndex: index,
          }),
        );
        setAllImages(existingImageItems);
      } else {
        setAllImages([]);
      }
    }
  }, [initialData]);

  const handleChange = (
    e: React.ChangeEvent<
      HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >,
  ) => {
    const { name, value, type } = e.target as HTMLInputElement;

    if (type === "checkbox") {
      const { checked } = e.target as HTMLInputElement;
      setFormData((prev) => ({ ...prev, [name]: checked }));
    } else {
      if (name === "title") setTitleError(undefined);
      setFormData((prev) => ({ ...prev, [name]: value }));
    }
  };

  const handleGallerySelect = (selectedFiles: FileItemType[]) => {
    const newImageItems: ImageItem[] = selectedFiles.map((file, index) => ({
      id: `gallery-${file.id}`,
      type: "existing" as const,
      url: file.url,
      originalIndex: allImages.length + index,
    }));

    setAllImages((prev) => [...prev, ...newImageItems]);

    const newImageData: ProjectImageData[] = selectedFiles.map((file) => ({
      url: file.url,
      status: "pending" as const,
    }));

    setFormData((prev) => ({
      ...prev,
      image_data: [...(prev.image_data || []), ...newImageData],
    }));
  };

  const resolveImageData = (img: ImageItem): ProjectImageData => {
    if (initialData?.image_data) {
      const original = initialData.image_data.find((o) => o.url === img.url);
      if (original) return original;
    }
    return { url: img.url, status: "pending" as const };
  };

  const handleRemoveImage = (id: string) => {
    setAllImages((prev) => {
      const imageToRemove = prev.find((img) => img.id === id);

      if (imageToRemove?.type === "new" && imageToRemove.url) {
        URL.revokeObjectURL(imageToRemove.url);
      }

      const newImages = prev.filter((img) => img.id !== id);

      if (imageToRemove?.type === "existing") {
        const updatedImageData = newImages
          .filter((img) => img.type === "existing")
          .map(resolveImageData);

        setFormData((prevData) => ({
          ...prevData,
          image_data: updatedImageData,
        }));
      }

      return newImages;
    });
  };

  const handleReorderImages = (reorderedImages: ImageItem[]) => {
    setAllImages(reorderedImages);

    const reorderedImageData = reorderedImages
      .filter((img) => img.type === "existing")
      .map(resolveImageData);

    setFormData((prevData) => ({
      ...prevData,
      image_data: reorderedImageData,
    }));
  };

  /** A Storage photo was deleted: drop its entries from the image list and the form data. */
  const removeImagesByUrls = (urls: string[]) => {
    if (urls.length === 0) return;
    const removed = removedUrlsRef.current;
    urls.forEach((url) => removed.urls.add(url));
    setAllImages((prev) =>
      prev.filter((img) => !(img.type === "existing" && urls.includes(img.url))),
    );
    setFormData((prev) => ({
      ...prev,
      image_data: (prev.image_data ?? []).filter((img) => !urls.includes(img.url)),
    }));
  };

  const handleProjectCollaboratorsChange = (
    collaborators: ProjectCollaboratorsProps[],
  ) => {
    setFormData((prev) => ({ ...prev, projectCollaborators: collaborators }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    // `required` on the input already blocks '', this also covers whitespace only.
    if (!formData.title?.trim()) {
      setTitleError(t("projects.titleRequired"));
      const field = (e.currentTarget as HTMLFormElement).elements.namedItem("title");
      if (field instanceof HTMLElement) field.focus();
      return;
    }

    const normalizedWeblink = formData.weblink
      ? normalizeUrl(formData.weblink)
      : "";

    const updatedFormData = {
      ...omitGenerationSettings(formData),
      title: formData.title.trim(),
      weblink: normalizedWeblink,
      image_data: [...(formData.image_data || [])],
    };

    onSubmit(updatedFormData);
  };

  const totalImagesCount = allImages.length;

  return {
    formData,
    setFormData,
    allImages,
    totalImagesCount,
    titleError,
    handleChange,
    handleSubmit,
    handleGallerySelect,
    handleRemoveImage,
    handleReorderImages,
    removeImagesByUrls,
    handleProjectCollaboratorsChange,
  };
};
