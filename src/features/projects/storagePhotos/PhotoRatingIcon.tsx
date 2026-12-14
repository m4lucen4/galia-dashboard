import { StarIcon } from "@heroicons/react/24/solid";
import type { PhotoRating } from "./storagePhotosService";
import { useRatingDescription } from "./useRatingDescription";

interface PhotoRatingIconProps {
  rating: PhotoRating;
  className?: string;
}

/**
 * Small ★ (heroica) / ● (principal) badge. Apoyo has no icon. The full name and
 * description are only in the title and the accessible label, never visible text.
 */
export const PhotoRatingIcon: React.FC<PhotoRatingIconProps> = ({ rating, className = "" }) => {
  const describe = useRatingDescription();
  if (rating === "apoyo") return null;
  const description = describe(rating);

  return (
    <span
      role="img"
      aria-label={description}
      title={description}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-[#d8e4d6]/70 bg-[#010000] text-[#d8e4d6] shadow-sm ${className}`}
    >
      {rating === "heroica" ? (
        <StarIcon className="size-3.5" aria-hidden="true" />
      ) : (
        <span className="size-2 rounded-full bg-[#d8e4d6]" aria-hidden="true" />
      )}
    </span>
  );
};
