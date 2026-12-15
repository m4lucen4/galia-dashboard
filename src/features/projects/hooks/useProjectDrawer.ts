import { useCallback, useEffect, useRef, useState } from "react";
import { useAppDispatch } from "../../../redux/hooks";
import {
  type CreateProjectProps,
  addProject,
  discardMultimediaDraft,
  updateProject,
} from "../../../redux/actions/ProjectActions";
import { clearSelectedProject } from "../../../redux/slices/ProjectSlice";
import { getProjectNasFileFolder } from "../../../helpers/nasPaths";
import type { ProjectDataProps, UserDataProps } from "../../../types";
import {
  buildRecoveredFields,
  fetchLatestCreateAnalysisResult,
  isUnappliedAiDraft,
} from "../multimediaProject/projectPhotoAnalysis";

type RecoveredAnalysis = {
  projectId: string;
  fields: ReturnType<typeof buildRecoveredFields>;
};

type UseProjectDrawerProps = {
  user: UserDataProps | null;
  project: ProjectDataProps | null;
  loading: boolean;
  fetchProjectsData: () => void;
};

type DiscardState = { open: boolean; working: boolean; error: string | null };

const NO_DISCARD: DiscardState = { open: false, working: false, error: null };

export const useProjectDrawer = ({
  user,
  project,
  loading,
  fetchProjectsData,
}: UseProjectDrawerProps) => {
  const dispatch = useAppDispatch();
  const translationGuard = useRef<(() => boolean) | null>(null);
  const registerTranslationGuard = useCallback((guard: (() => boolean) | null) => {
    translationGuard.current = guard;
  }, []);
  // Registered by the Storage photo manager: blocks closing while it uploads or deletes.
  const storagePhotosGuard = useRef<(() => boolean) | null>(null);
  const registerStoragePhotosGuard = useCallback((guard: (() => boolean) | null) => {
    storagePhotosGuard.current = guard;
  }, []);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  // Draft created by "Crear desde multimedia" and opened for editing in this
  // session. While set, closing the drawer without saving deletes it (S11).
  const [multimediaDraft, setMultimediaDraft] =
    useState<ProjectDataProps | null>(null);

  // Reloading or leaving the page with an unsaved multimedia draft open would
  // leave an orphan draft behind (S11).
  useEffect(() => {
    if (!multimediaDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [multimediaDraft]);
  const [discard, setDiscard] = useState<DiscardState>(NO_DISCARD);

  // An AI draft reopened after its creation was interrupted (tab closed before
  // saving) gets its form filled from the stored analysis; the user reviews and
  // saves. Read-only until then, and never a session draft: closing keeps it.
  const [recovered, setRecovered] = useState<RecoveredAnalysis | null>(null);
  const editedProject = drawerOpen && isEditMode && !multimediaDraft ? project : null;
  const recoverableId =
    editedProject && isUnappliedAiDraft(editedProject) ? String(editedProject.id) : null;
  useEffect(() => {
    if (!recoverableId || !editedProject) return;
    let cancelled = false;
    fetchLatestCreateAnalysisResult(recoverableId)
      .then((result) => {
        if (cancelled || !result) return;
        setRecovered({
          projectId: recoverableId,
          fields: buildRecoveredFields(editedProject, result),
        });
      })
      .catch((error) => {
        console.error("Error recuperando el análisis de IA del borrador:", error);
      });
    return () => {
      cancelled = true;
    };
    // Fetch once per reopened project, not on every project object change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recoverableId]);
  // Only while the project is still unapplied: once saved, its own fields win.
  const activeRecovery =
    recovered && recovered.projectId === recoverableId ? recovered : null;

  const handleOpenDrawer = () => {
    setIsEditMode(false);
    setMultimediaDraft(null);
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    setDrawerOpen(false);
    setMultimediaDraft(null);
    setDiscard(NO_DISCARD);
    // Independent language saves do not submit the original project form.
    if (isEditMode) fetchProjectsData();
  };

  const handleCloseDrawer = () => {
    if (discard.open) return;
    if (translationGuard.current && !translationGuard.current()) return;
    if (storagePhotosGuard.current && !storagePhotosGuard.current()) return;
    if (multimediaDraft) {
      setDiscard({ open: true, working: false, error: null });
      return;
    }
    closeDrawer();
  };

  const handleConfirmDiscard = () => {
    if (!multimediaDraft || discard.working) return;
    setDiscard({ open: true, working: true, error: null });
    dispatch(
      discardMultimediaDraft({
        projectId: multimediaDraft.id,
        ownerUid: multimediaDraft.user,
      }),
    )
      .unwrap()
      .then(() => {
        closeDrawer();
      })
      .catch((error: { message?: string } | undefined) => {
        setDiscard({
          open: true,
          working: false,
          error: error?.message ?? "Error",
        });
      });
  };

  const handleCancelDiscard = () => setDiscard(NO_DISCARD);

  /** Opens the draft created from multimedia in the project form, in edit mode. */
  const handleOpenMultimediaDraft = (draft: ProjectDataProps) => {
    dispatch(clearSelectedProject());
    setMultimediaDraft(draft);
    setIsEditMode(true);
    setDrawerOpen(true);
  };

  const handleEditProject = () => {
    dispatch(clearSelectedProject());
    setMultimediaDraft(null);
    setIsEditMode(true);
    setDrawerOpen(true);
  };

  const getFormData = () => {
    if (multimediaDraft) return multimediaDraft;
    if (!project) return undefined;

    return {
      id: project.id,
      title: project.title,
      state: project.state,
      description: project.description,
      keywords: project.keywords,
      user: project.user,
      weblink: project.weblink,
      image_data: project.image_data,
      googleMaps: project.googleMaps,
      category: project.category,
      year: project.year,
      showMap: project.showMap,
      projectCollaborators: project.projectCollaborators,
      nas_folder: project.nas_folder,
      photo_storage: project.photo_storage,
      ...activeRecovery?.fields,
    };
  };

  const handleProjectSubmit = (formData: CreateProjectProps) => {
    if (translationGuard.current && !translationGuard.current()) return;
    if (storagePhotosGuard.current && !storagePhotosGuard.current()) return;
    const editingId = multimediaDraft?.id ?? project?.id;
    if (isEditMode && editingId) {
      const updateData = {
        ...formData,
        id: editingId,
      };

      dispatch(updateProject(updateData))
        .unwrap()
        .then(() => {
          // Saved: from now on it is a normal project, closing never deletes it.
          setMultimediaDraft(null);
          fetchProjectsData();
          setDrawerOpen(false);
        });
    } else {
      dispatch(addProject(formData))
        .unwrap()
        .then(() => {
          fetchProjectsData();
          setDrawerOpen(false);
        });
    }
  };

  return {
    drawerOpen,
    isEditMode,
    handleOpenDrawer,
    handleCloseDrawer,
    handleOpenMultimediaDraft,
    handleEditProject,
    discard,
    handleConfirmDiscard,
    handleCancelDiscard,
    formProps: {
      registerTranslationGuard,
      registerStoragePhotosGuard,
      initialData: isEditMode ? getFormData() : undefined,
      recoveredAnalysis: Boolean(activeRecovery),
      onSubmit: handleProjectSubmit,
      loading,
      isEditMode,
      user: user!,
      // Storage-backed drafts have no NAS folder.
      nasFolder:
        isEditMode && !multimediaDraft && project
          ? (getProjectNasFileFolder(project, user) ?? undefined)
          : undefined,
      projectId: isEditMode
        ? multimediaDraft
          ? multimediaDraft.id
          : project
            ? String(project.id)
            : undefined
        : undefined,
      odooId: isEditMode && !multimediaDraft
        ? user?.role === "photographer"
          ? user.odoo_id
            ? String(user.odoo_id)
            : undefined
          : project?.userData?.odoo_id
            ? String(project.userData.odoo_id)
            : undefined
        : undefined,
    },
  };
};
