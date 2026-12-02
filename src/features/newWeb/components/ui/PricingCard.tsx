import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { twMerge } from "tailwind-merge";
import { Pill } from "@/features/newWeb/components/ui/Pill";

export type PricingCardProps = ComponentPropsWithoutRef<"article"> & {
  label: string;
  price: ReactNode;
  secondary: ReactNode;
  features: readonly string[];
  action: ReactNode;
  addon?: ReactNode;
  tone?: "yellow" | "outline" | "mint";
};

export const PricingCard = ({
  label, price, secondary, features, action, addon, tone = "outline", className, ...props
}: PricingCardProps) => (
  <article
    className={twMerge(
      "flex min-w-0 flex-col gap-4.5 rounded-4xl border-[1.5px] p-6 md:row-span-6 md:grid md:grid-rows-subgrid md:p-9",
      tone === "yellow" && "border-[#fbea71] bg-[#fbea71] text-[#010000]",
      tone === "mint" && "border-[#d8e4d6] bg-[#d8e4d6] text-[#010000]",
      tone === "outline" && "border-[#d8e4d6] bg-transparent text-[#d8e4d6]",
      className,
    )}
    {...props}
  >
    <h3 className="self-start text-sm font-normal">
      <Pill className={twMerge(
        "border-[1.5px] px-3.5 py-1.5 font-['Geist_Mono',monospace]",
        tone === "yellow" && "border-[#010000] text-[#fbea71]",
        tone === "mint" && "border-[#010000] text-[#d8e4d6]",
        tone === "outline" && "border-[#d8e4d6] bg-transparent text-[#d8e4d6]",
      )}>{label}</Pill>
    </h3>
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 font-['Geist_Mono',monospace] text-[clamp(2rem,4.1667vw,3.75rem)] leading-[1.1] tracking-[-0.05em] xl:text-[2.875rem]">
      {price}
    </div>
    <div className="font-['Geist_Mono',monospace] text-[13px] leading-[1.4]">{secondary}</div>
    {action}
    <ul className="flex flex-col gap-2.5">
      {features.map((feature) => <li key={feature}>{feature}</li>)}
    </ul>
    {addon}
  </article>
);
