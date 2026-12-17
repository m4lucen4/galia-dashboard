import React from "react";
import { useTranslation } from "react-i18next";
import { PreviewProjectDataProps } from "../../../../types";
import { isDateInPast } from "../../../../helpers";
import { useHasValidSubscription } from "../../../../hooks/useHasValidSubscription";
import { ActionMenu, ActionMenuItem } from "@/components/shared/ui/ActionMenu";

interface ProjectMenuProps {
  project: PreviewProjectDataProps;
  onEditPreview: (project: PreviewProjectDataProps) => void;
  onDeletePreview: (project: PreviewProjectDataProps) => void;
  canDelete: boolean;
  onPublishAgain: (project: PreviewProjectDataProps) => void;
}

export const ProjectMenu: React.FC<ProjectMenuProps> = ({
  project,
  onEditPreview,
  onDeletePreview,
  canDelete,
  onPublishAgain,
}) => {
  const { t } = useTranslation();
  const hasValidSubscription = useHasValidSubscription();
  const restrictedTitle = !hasValidSubscription ? t("subscription.restrictedAction") : undefined;
  const canEdit = !isDateInPast(project.publishDate);
  const canPublishAgain = project.state === "published";

  return (
    <ActionMenu label={t("projects.actions")}>
      {canEdit && (
        <ActionMenuItem
          onClick={() => hasValidSubscription && onEditPreview(project)}
          disabled={!hasValidSubscription}
          locked={!hasValidSubscription}
          title={restrictedTitle}
        >
          {t("previewProjects.editPreviewProject")}
        </ActionMenuItem>
      )}
      {canPublishAgain && (
        <ActionMenuItem
          onClick={() => hasValidSubscription && onPublishAgain(project)}
          disabled={!hasValidSubscription}
          locked={!hasValidSubscription}
          title={restrictedTitle}
        >
          {t("previewProjects.publishAgain")}
        </ActionMenuItem>
      )}
      {canDelete && (
        <ActionMenuItem tone="danger" onClick={() => onDeletePreview(project)}>
          {t("previewProjects.deletePreviewProject")}
        </ActionMenuItem>
      )}
    </ActionMenu>
  );
};
