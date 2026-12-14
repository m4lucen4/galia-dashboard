import { useEffect, useState } from "react";
import { Dialog, DialogBackdrop, DialogPanel } from "@headlessui/react";
import {
  XMarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "@heroicons/react/24/outline";
import type { ArchivePhoto } from "../../../redux/actions/ArchiveActions";
import { archivePhotoUrl } from "../../../helpers/archivePhotoUrl";

interface ArchiveLightboxProps {
  photo: ArchivePhoto | null;
  token: string;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  hasPrev: boolean;
  hasNext: boolean;
}

function TagChip({ tag }: { tag: string }) {
  return (
    <span className="inline-block bg-white/10 text-gray-200 text-xs px-2 py-0.5 rounded-full">
      {tag}
    </span>
  );
}

function LightboxImage({ src, alt }: { src: string; alt: string }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      {!loaded && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="w-8 h-8 border-2 border-white/30 border-t-white rounded-full animate-spin" />
        </div>
      )}
      <img
        src={src}
        alt={alt}
        onLoad={() => setLoaded(true)}
        className={`max-h-full max-w-full object-contain transition-opacity duration-300 ${loaded ? "opacity-100" : "opacity-0"}`}
      />
    </>
  );
}

export function ArchiveLightbox({
  photo,
  token,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: ArchiveLightboxProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && hasPrev) onPrev();
      if (e.key === "ArrowRight" && hasNext) onNext();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [hasPrev, hasNext, onPrev, onNext]);

  return (
    <Dialog open={!!photo} onClose={onClose} className="relative z-50">
      <DialogBackdrop className="fixed inset-0 bg-black/95" />

      <div className="fixed inset-0 flex">
        <DialogPanel className="flex w-full h-full">
          {/* Image area */}
          <div className="relative flex-1 flex items-center justify-center min-w-0">
            {/* Prev */}
            <button
              type="button"
              onClick={onPrev}
              disabled={!hasPrev}
              className="absolute left-4 z-10 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white disabled:opacity-20 transition"
            >
              <ChevronLeftIcon className="h-6 w-6" />
            </button>

            {/* Image */}
            {photo && (
              <LightboxImage
                key={photo.id}
                src={archivePhotoUrl(photo, token)}
                alt={photo.filename}
              />
            )}

            {/* Next */}
            <button
              type="button"
              onClick={onNext}
              disabled={!hasNext}
              className="absolute right-4 z-10 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white disabled:opacity-20 transition"
            >
              <ChevronRightIcon className="h-6 w-6" />
            </button>
          </div>

          {/* Metadata panel */}
          {photo && (
            <div className="w-80 shrink-0 bg-gray-950 border-l border-white/10 flex flex-col overflow-y-auto">
              {/* Close */}
              <div className="flex justify-end p-4">
                <button
                  type="button"
                  onClick={onClose}
                  className="p-1.5 rounded-full hover:bg-white/10 text-gray-400 hover:text-white transition"
                >
                  <XMarkIcon className="h-5 w-5" />
                </button>
              </div>

              <div className="px-6 pb-8 space-y-6">
                {/* Rating */}
                {photo.rating === 10 && (
                  <span className="inline-block bg-amber-400 text-amber-900 text-xs font-bold px-2.5 py-1 rounded uppercase tracking-wider">
                    Heroica
                  </span>
                )}
                {photo.rating === 7 && (
                  <span className="inline-block bg-white/10 text-gray-300 text-xs font-bold px-2.5 py-1 rounded uppercase tracking-wider">
                    Principal
                  </span>
                )}

                {/* Project */}
                <div>
                  <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                    Proyecto
                  </p>
                  <p className="text-white text-lg font-semibold leading-snug">
                    {photo.project_title}
                  </p>
                </div>

                {/* Arquitecto */}
                {photo.project_collaborators.find(
                  (c) => c.profession === "autor",
                ) && (
                  <div>
                    <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                      Arquitectura
                    </p>
                    <p className="text-gray-200 text-sm">
                      {
                        photo.project_collaborators.find(
                          (c) => c.profession === "autor",
                        )!.name
                      }
                    </p>
                  </div>
                )}

                {/* Photographer */}
                <div>
                  <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                    Fotografía
                  </p>
                  <p className="text-gray-200 text-sm">
                    {photo.author_first_name} {photo.author_last_name}
                  </p>
                </div>

                {/* Description */}
                {photo.description && (
                  <div>
                    <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                      Descripción
                    </p>
                    <p className="text-gray-300 text-sm leading-relaxed">
                      {photo.description}
                    </p>
                  </div>
                )}

                {/* Meta */}
                <div className="grid grid-cols-2 gap-4">
                  {photo.project_category && (
                    <div>
                      <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                        Categoría
                      </p>
                      <p className="text-gray-300 text-sm capitalize">
                        {photo.project_category}
                      </p>
                    </div>
                  )}
                  {photo.project_year && (
                    <div>
                      <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                        Año
                      </p>
                      <p className="text-gray-300 text-sm">
                        {photo.project_year}
                      </p>
                    </div>
                  )}
                </div>

                {/* Tags por categoría */}
                {[
                  { label: "Iluminación", tags: photo.iluminacion },
                  { label: "Tipo de plano", tags: photo.tipo_plano },
                  { label: "Atmósfera", tags: photo.atmosfera_mood },
                  { label: "Materiales", tags: photo.materiales_visibles },
                  { label: "Elementos", tags: photo.elementos_arquitectonicos },
                ]
                  .filter((s) => s.tags.length > 0)
                  .map((s) => (
                    <div key={s.label}>
                      <p className="text-xs text-gray-500 uppercase tracking-widest mb-1.5">
                        {s.label}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {s.tags.map((tag) => (
                          <TagChip key={tag} tag={tag} />
                        ))}
                      </div>
                    </div>
                  ))}

                {/* Filename */}
                <div>
                  <p className="text-xs text-gray-500 uppercase tracking-widest mb-1">
                    Archivo
                  </p>
                  <p className="text-gray-500 text-xs font-mono break-all">
                    {photo.filename}
                  </p>
                </div>
              </div>
            </div>
          )}
        </DialogPanel>
      </div>
    </Dialog>
  );
}
