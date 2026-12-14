import { useTranslation } from "react-i18next";
import type { PhotoRating } from "./storagePhotosService";

/** "Heroica: la foto que mejor representa el proyecto" (tooltip + accessible name). */
export const useRatingDescription = () => {
  const { t } = useTranslation();
  return (rating: PhotoRating) =>
    `${t(`projects.storagePhotos.rating.${rating}`)}: ${t(`projects.storagePhotos.ratingHint.${rating}`)}`;
};
