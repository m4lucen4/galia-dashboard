import React from "react";
import { useTranslation } from "react-i18next";
import { ProjectDataProps, UserDataProps } from "../../../../types";
import { useHasValidSubscription } from "../../../../hooks/useHasValidSubscription";
import { ActionMenu, ActionMenuItem } from "@/components/shared/ui/ActionMenu";

interface ProjectMenuProps {
  currentUser: UserDataProps;
  project: ProjectDataProps;
  onRecoveryProject: (project: ProjectDataProps) => void;
  onLaunchProject: (project: ProjectDataProps) => void;
  onEditProject: (project: ProjectDataProps) => void;
  onDeleteProject: (project: ProjectDataProps) => void;
  onAssignProject: (project: ProjectDataProps) => void;
}

export const ActionButtons: React.FC<ProjectMenuProps> = ({
  currentUser,
  project,
  onRecoveryProject,
  onLaunchProject,
  onEditProject,
  onDeleteProject,
  onAssignProject,
}) => {
  const { t } = useTranslation();
  const hasValidSubscription = useHasValidSubscription();

  return (
    <ActionMenu label={t("projects.actions")}>
      {project.state === "draft" ? (
        <ActionMenuItem
          onClick={() => hasValidSubscription && onLaunchProject(project)}
          disabled={!hasValidSubscription}
          locked={!hasValidSubscription}
        >
          {t("projects.launchProject")}
        </ActionMenuItem>
      ) : (
        <ActionMenuItem
          onClick={() => hasValidSubscription && onRecoveryProject(project)}
          disabled={!hasValidSubscription}
          locked={!hasValidSubscription}
        >
          {t("projects.recoveryProject")}
        </ActionMenuItem>
      )}
      <ActionMenuItem onClick={() => onEditProject(project)}>
        {t("projects.editProject")}
      </ActionMenuItem>
      {currentUser?.role === "admin" && (
        <ActionMenuItem onClick={() => onAssignProject(project)}>
          {t("projects.assignProject")}
        </ActionMenuItem>
      )}
      <ActionMenuItem tone="danger" onClick={() => onDeleteProject(project)}>
        {t("projects.deleteTitle")}
      </ActionMenuItem>
    </ActionMenu>
  );
};
