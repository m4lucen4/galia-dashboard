import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { BrandMark } from "@/components/shared/ui/BrandMark";
import { heroVideoUrl } from "@/features/newWeb/components/hero/LandingHero";
import { WhatsAppButton } from "@/features/newWeb/components/WhatsAppButton";
import { LeadForm } from "@/features/hola/components/LeadForm";
import { PlanResults } from "@/features/hola/components/PlanResults";
import { BookingCta, StepHeading, monoClass } from "@/features/hola/components/ui";
import { TOTAL_STEPS, getQuestions, type Answers } from "@/features/hola/data/funnel";
import "@/features/newWeb/fonts.css";
import "@/features/hola/hola.css";

const legalLinks = [
  ["/privacy#legal-notice", "Aviso legal"],
  ["/privacy", "Política de privacidad"],
  ["/cookies", "Política de cookies"],
  ["/terms", "Términos de uso"],
] as const;

export const Hola = () => {
  const funnelRef = useRef<HTMLElement>(null);
  const isFirstRender = useRef(true);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Answers>({});
  const [showLead, setShowLead] = useState(false);

  const finished = showLead || step >= TOTAL_STEPS;
  const question = getQuestions(answers)[Math.min(step, TOTAL_STEPS - 1)];
  const progress = finished ? 100 : Math.round((step / TOTAL_STEPS) * 100);

  useEffect(() => {
    document.title = "MockLab — Tu comunicación de arquitectura, a tu medida";
  }, []);

  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    const funnel = funnelRef.current;
    if (!funnel) return;
    if (window.matchMedia("(max-width: 899px)").matches) funnel.scrollIntoView({ behavior: "smooth", block: "start" });
    else funnel.scrollTo({ top: 0, behavior: "smooth" });
  }, [step, showLead, answers.next]);

  const answer = (value: string) => {
    setAnswers((current) => ({ ...current, [question.key]: value }));
    if (question.key === "webplan" && value === "us") {
      setShowLead(true);
      return;
    }
    setStep((current) => current + 1);
  };

  const goBack = () => {
    if (showLead) {
      setShowLead(false);
      return;
    }
    setStep((current) => (current >= TOTAL_STEPS ? TOTAL_STEPS - 1 : Math.max(0, current - 1)));
  };

  const renderStage = () => {
    if (showLead) return <LeadForm answers={answers} />;
    if (step < TOTAL_STEPS) {
      return (
        <div key={question.key} className="animate-[hola-step-in_.35s_ease] motion-reduce:animate-none">
          <h2 className="mb-2 text-[clamp(25px,3vw,32px)] leading-[1.15] font-normal tracking-[-0.015em]">{question.title}</h2>
          <p className="mb-5 text-[17px] opacity-80">{question.sub}</p>
          <div className="flex flex-col gap-3">
            {question.options.map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => answer(value)}
                className="flex min-h-14.5 w-full cursor-pointer items-center justify-between gap-4 rounded-full border border-[#010000]/60 bg-transparent px-6.5 py-3.75 text-left text-[17.5px] leading-tight transition hover:bg-[#010000] hover:text-[#d8e4d6] focus-visible:bg-[#010000] focus-visible:text-[#d8e4d6] active:scale-[.99]"
              >
                <span>{label}</span>
                <span className={`${monoClass} flex-none`} aria-hidden="true">→</span>
              </button>
            ))}
          </div>
        </div>
      );
    }
    if (answers.next === "talk") {
      return (
        <div className="animate-[hola-step-in_.35s_ease] motion-reduce:animate-none">
          <StepHeading label="Perfecto" title="Hablemos y lo vemos juntos." />
          <BookingCta solo />
          <button
            type="button"
            onClick={() => setAnswers((current) => ({ ...current, next: "see" }))}
            className={`${monoClass} mt-2.5 min-h-11 cursor-pointer border-0 bg-transparent py-3 text-[13px] underline opacity-70 hover:opacity-100`}
          >
            Prefiero ver antes la opción que mejor me encaja
          </button>
        </div>
      );
    }
    return <PlanResults answers={answers} />;
  };

  return (
    <div className="hola-page min-h-svh bg-[#d8e4d6] font-['Hanken_Grotesk',system-ui,sans-serif] text-lg leading-[1.4] text-[#010000] antialiased [&_:where(a,button):focus-visible]:outline-[3px] [&_:where(a,button):focus-visible]:outline-offset-4 [&_:where(a,button):focus-visible]:outline-[#010000] [&_:where(a,button):focus-visible]:outline-solid">
      <header className="flex items-center justify-between px-5 pt-5 min-[900px]:mx-auto min-[900px]:w-[calc(var(--hola-size)*2+28px)] min-[900px]:max-w-full min-[900px]:px-0">
        <Link to="/" aria-label="mocklab: ir a la página de inicio" className="inline-flex rounded-full">
          <BrandMark />
        </Link>
      </header>

      <main className="grid grid-cols-1 gap-5 px-5 pt-5 pb-10 min-[900px]:grid-cols-[var(--hola-size)_var(--hola-size)] min-[900px]:items-start min-[900px]:justify-center min-[900px]:gap-7 min-[900px]:px-9 min-[900px]:pt-7">
        <section aria-label="Vídeo de MockLab" className="flex flex-col items-center gap-5">
          <div className="relative aspect-square w-full overflow-hidden rounded-4xl bg-[#010000] min-[900px]:w-(--hola-size)">
            <video src={heroVideoUrl} autoPlay muted loop playsInline controls preload="auto" aria-label="Vídeo de presentación de mocklab" className="block size-full object-cover">
              Tu navegador no admite la reproducción de vídeo.
            </video>
          </div>
          <p className="w-full text-left min-[900px]:w-(--hola-size)">
            <strong className="mb-2 block text-[clamp(20px,2vw,26px)] leading-[1.15] font-medium tracking-[-0.01em]">Tu comunicación de arquitectura, en un solo sitio.</strong>
            <span className="block max-w-140 text-base leading-[1.4] opacity-80">Sube una vez el contenido, mocklab lo adapta a cada canal, lo revisas, programas y listo.</span>
          </p>
        </section>

        <section
          ref={funnelRef}
          aria-live="polite"
          aria-label="Encuentra la opción que mejor encaja con tu estudio"
          className="scroll-mt-5 rounded-4xl border-[1.5px] border-[#010000] px-5.5 pt-7 pb-8 [scrollbar-color:rgba(1,0,0,.35)_transparent] [scrollbar-width:thin] min-[900px]:h-(--hola-size) min-[900px]:w-(--hola-size) min-[900px]:max-w-full min-[900px]:overflow-y-auto min-[900px]:px-9 min-[900px]:pt-8 min-[900px]:pb-9"
        >
          <div className="mx-auto max-w-155">
            {step === 0 && !showLead && (
              <div>
                <h1 className="mb-3 text-[clamp(28px,3.6vw,38px)] leading-[1.1] font-normal tracking-[-0.02em]">
                  Cuéntanos cómo te comunicas y te decimos{" "}
                  <em className="rounded-[14px] bg-[#C9B6F5] px-[.18em] not-italic [box-decoration-break:clone]">qué te encaja</em>.
                </h1>
                <p className="mb-6 text-[17px] opacity-85">Unas preguntas rápidas, ni un minuto. Al final verás la opción que mejor se adapta a tu estudio.</p>
              </div>
            )}

            <div className={`${monoClass} mb-5.5 flex items-center gap-3.5 text-[13px]`}>
              {(step > 0 || showLead) && (
                <button type="button" onClick={goBack} className="min-h-11 cursor-pointer border-0 bg-transparent py-1.5 opacity-75 hover:opacity-100">
                  ← Atrás
                </button>
              )}
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#010000]/14" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} aria-label="Progreso">
                <i className="block h-full rounded-full bg-[#010000] transition-[width] duration-450 ease-in-out motion-reduce:transition-none" style={{ width: `${progress}%` }} />
              </div>
              <span>{finished ? "Listo" : `${step + 1} de ${TOTAL_STEPS}`}</span>
            </div>

            {renderStage()}
          </div>
        </section>
      </main>

      <footer className="w-full border-t-[1.5px] border-[#010000] px-5 pt-6 pb-24 min-[900px]:pr-29 min-[900px]:pb-8 min-[900px]:pl-9">
        <div className={`${monoClass} flex w-full flex-wrap items-center justify-between gap-x-8 gap-y-4 text-sm`}>
          <p>© 2026 Mocklab. Todos los derechos reservados.</p>
          <nav aria-label="Información legal y documentación" className="flex flex-wrap gap-x-6 gap-y-3">
            {legalLinks.map(([href, label]) => (
              <Link key={href} to={href} className="rounded-sm underline underline-offset-4">{label}</Link>
            ))}
          </nav>
        </div>
      </footer>

      <WhatsAppButton />
    </div>
  );
};
