import type { ComponentPropsWithoutRef } from "react";
import { Link } from "react-router-dom";
import { twMerge } from "tailwind-merge";
import { BOOKING_URL } from "@/features/hola/data/funnel";

export const monoClass = "font-['Geist_Mono',ui-monospace,monospace]";
export const buttonClass =
  "flex min-h-14 items-center justify-center rounded-full bg-[#010000] px-6 text-center text-[17px] text-[#d8e4d6] no-underline transition hover:opacity-90 active:scale-[.99]";
export const lineButtonClass =
  "cursor-pointer border-[1.5px] border-[#010000] bg-transparent text-[#010000] hover:bg-[#010000] hover:text-[#d8e4d6] hover:opacity-100";

type SmartLinkProps = ComponentPropsWithoutRef<"a"> & { href: string; internal?: boolean };

export const SmartLink = ({ href, internal, className, children, ...props }: SmartLinkProps) =>
  internal ? (
    <Link to={href} className={className} {...props}>{children}</Link>
  ) : (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className} {...props}>{children}</a>
  );

export const StepHeading = ({ label, title }: { label: string; title: string }) => (
  <>
    <p className={`${monoClass} mb-2 text-[13px] opacity-75`}>{label}</p>
    <h2 className="mb-5 text-[clamp(26px,3.2vw,34px)] leading-[1.12] font-normal tracking-[-0.02em]">{title}</h2>
  </>
);

export const BookingCta = ({ solo = false }: { solo?: boolean }) => (
  <div className={twMerge("mt-7 rounded-4xl border border-[#010000] px-6 py-6.5", solo && "mt-0")}>
    <p className="mb-5 text-lg leading-[1.4]">
      Si quieres que te lo expliquemos detenidamente, veamos tu caso y hagamos una demostración,{" "}
      <SmartLink href={BOOKING_URL} className="font-medium underline">haz clic aquí</SmartLink>{" "}
      para reservar una cita con un miembro de nuestro equipo en el hueco que mejor te venga.
    </p>
    <SmartLink href={BOOKING_URL} className={buttonClass}>Reservar cita</SmartLink>
  </div>
);
