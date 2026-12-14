import { StoragePhotosModal, type StoragePhotosView } from "./StoragePhotosModal";
import { StoragePhotosSummary } from "./StoragePhotosSummary";
import type { StoragePhotosManager } from "./useStoragePhotos";

interface StoragePhotosSectionProps {
  manager: StoragePhotosManager;
  /** Which view of the management modal is open; null = closed. Owned by the form. */
  openView: StoragePhotosView | null;
  onOpen: (view: StoragePhotosView) => void;
  onClose: () => void;
}

/** Spec S18: one summary line in the form + the management modal. */
export const StoragePhotosSection: React.FC<StoragePhotosSectionProps> = ({
  manager,
  openView,
  onOpen,
  onClose,
}) => (
  <>
    <StoragePhotosSummary manager={manager} onOpen={onOpen} modalOpen={openView !== null} />
    {openView && (
      <StoragePhotosModal
        // Remount when reopened from the other entry point (add vs manage).
        key={openView}
        manager={manager}
        initialView={openView}
        onClose={onClose}
      />
    )}
  </>
);
