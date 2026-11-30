import { useState } from "react";
import { BOOKING_URL, BUILDER_PATH, PLANS, getRecommendationReason, recommendPlan, wantsWebAddon, type Answers, type Plan, type PlanId } from "@/features/hola/data/funnel";
import { BookingCta, SmartLink, StepHeading, buttonClass, lineButtonClass, monoClass } from "@/features/hola/components/ui";

type BillingProps = { annual: boolean; onChange: (annual: boolean) => void };

const BillingToggle = ({ annual, onChange }: BillingProps) => (
  <div role="group" aria-label="Facturación" className="ml-auto inline-flex gap-0.5 rounded-full border-[1.5px] border-[#010000] p-0.75">
    {([[false, "Mensual"], [true, "Anual −20%"]] as const).map(([value, label]) => (
      <button
        key={label}
        type="button"
        aria-pressed={annual === value}
        onClick={() => onChange(value)}
        className={`${monoClass} min-h-9 cursor-pointer rounded-full border-0 px-2 py-1.5 text-[11px] whitespace-nowrap min-[481px]:px-3.5 min-[481px]:text-[12.5px] ${annual === value ? "bg-[#010000] text-[#d8e4d6]" : "bg-transparent text-[#010000]"}`}
      >
        {label}
      </button>
    ))}
  </div>
);

const Price = ({ value, small = false }: { value: string; small?: boolean }) => (
  <div className={`${monoClass} flex flex-wrap items-baseline gap-2 ${small ? "mt-1.5 mb-0.5" : "mt-5.5 mb-1"}`}>
    <b className={`leading-none font-normal tracking-[-0.04em] ${small ? "text-[22px]" : "text-[38px] min-[481px]:text-[42px]"}`}>
      {small && "+"}{value} €<sup className="ml-0.5 text-[.35em]">*</sup>
    </b>
    <span className={small ? "text-sm" : "text-base"}>/mes</span>
  </div>
);

type MainCardProps = BillingProps & { plan: Plan; showWebAddon: boolean };

const MainPlanCard = ({ plan, showWebAddon, annual, onChange }: MainCardProps) => (
  <div className="mb-6 rounded-[28px] px-5 pt-6.5 pb-7 min-[481px]:rounded-4xl min-[481px]:px-6.5 min-[481px]:pt-7 min-[481px]:pb-7.5" style={{ background: plan.background }}>
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5">
      <span className={`${monoClass} inline-block rounded-full bg-[#010000] px-4 py-1.75 text-sm`} style={{ color: plan.background }}>{plan.name}</span>
      <BillingToggle annual={annual} onChange={onChange} />
    </div>
    <Price value={annual ? plan.annual : plan.monthly} />
    <p className={`${monoClass} mb-4.5 text-[13px] leading-[1.4]`}>{annual ? plan.subAnnual : plan.subMonthly}</p>
    <SmartLink href={plan.button.href} internal={plan.button.internal} className={`${buttonClass} mt-1.5 mb-4.5`} style={{ background: plan.button.background, color: plan.button.color }}>
      {plan.button.label}
    </SmartLink>
    <p className={`${monoClass} mb-3 text-[13px]`}>Incluye:</p>
    <ul className="mb-1.5 list-inside list-disc text-[17px] leading-[1.3]">
      {plan.features.map((feature) => <li key={feature} className="mb-2.5">{feature}</li>)}
    </ul>
    {showWebAddon && (
      <div className="mt-5.5 border-t border-[#010000]/25 pt-4.5 text-[17px]">
        <div>Añade tu web de estudio</div>
        <Price value={annual ? plan.annual : plan.monthly} small />
        <p className={`${monoClass} mb-2 text-[13px]`}>{annual ? "Facturación anual" : "Facturación mensual"} · Opcional, se añade a tu plan</p>
        <SmartLink href={BUILDER_PATH} internal className="text-[15px] underline">Descubre el constructor</SmartLink>
      </div>
    )}
  </div>
);

type OtherCardProps = BillingProps & { plan: Plan };

const OtherPlanCard = ({ plan, annual, onChange }: OtherCardProps) => {
  const [open, setOpen] = useState(false);

  return (
    <div className={`mb-2.5 overflow-hidden rounded-[28px] border border-[#010000]/12 bg-[#010000]/4 ${open ? "text-[#010000]/75" : "text-[#010000]/45"}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-15 w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent px-6 py-4.5 text-left text-base text-inherit hover:text-[#010000]/80"
      >
        <span className={`${monoClass} text-sm`}>{plan.name}</span>
        <span className={`${monoClass} text-sm whitespace-nowrap`}>{annual ? plan.annual : plan.monthly} €*/mes</span>
      </button>
      {open && (
        <div className="px-6 pb-5.5 text-[15.5px] leading-[1.35]">
          <div className="mb-3 flex"><BillingToggle annual={annual} onChange={onChange} /></div>
          <ul className="mb-3 list-inside list-disc">
            {plan.features.map((feature) => <li key={feature} className="mb-2">{feature}</li>)}
          </ul>
          <p className={`${monoClass} text-[12.5px] opacity-85`}>{annual ? plan.subAnnual : plan.subMonthly}</p>
          <SmartLink href={plan.button.href || BOOKING_URL} internal={plan.button.internal} className={`${buttonClass} ${lineButtonClass} mt-3.5`}>
            {plan.button.label}
          </SmartLink>
        </div>
      )}
    </div>
  );
};

export const PlanResults = ({ answers }: { answers: Answers }) => {
  const [annual, setAnnual] = useState(false);
  const recommended = recommendPlan(answers);
  const others = (Object.keys(PLANS) as PlanId[]).filter((id) => id !== recommended);

  return (
    <div className="animate-[hola-step-in_.35s_ease] motion-reduce:animate-none">
      <StepHeading label="Gracias por contestar" title="Esto es lo que mejor se adapta a tu estudio." />
      <div className="mb-4 flex">
        <span className={`${monoClass} rounded-full bg-[#010000] px-2.25 py-1.5 text-[10.5px] whitespace-nowrap text-[#d8e4d6] min-[481px]:px-3.5 min-[481px]:text-xs`}>Recomendada para ti</span>
      </div>
      <div className="mb-4.5 rounded-3xl border-[1.5px] border-[#010000] bg-[#010000]/4 px-5 py-4 text-[17.5px] leading-[1.4]">
        {getRecommendationReason(recommended, answers)}
      </div>
      <MainPlanCard plan={PLANS[recommended]} showWebAddon={recommended === "pro" && wantsWebAddon(answers)} annual={annual} onChange={setAnnual} />
      <p className={`${monoClass} mb-3 text-[13px] opacity-60`}>Otra opción, por si quieres comparar</p>
      {others.map((id) => <OtherPlanCard key={id} plan={PLANS[id]} annual={annual} onChange={setAnnual} />)}
      <p className={`${monoClass} mt-1.5 text-[12.5px] opacity-60`}>*Impuestos no incluidos</p>
      <BookingCta />
    </div>
  );
};
