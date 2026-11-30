import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { IRequest } from "@/types";
import { BOOKING_URL, buildWhatsAppUrl, type Answers } from "@/features/hola/data/funnel";
import { SmartLink, StepHeading, buttonClass, lineButtonClass, monoClass } from "@/features/hola/components/ui";

const DEFAULT_WHATSAPP_MESSAGE = "Hola, me gustaría obtener más información sobre mocklab.";
const inputClass = "w-full rounded-full border-[1.5px] border-[#010000] bg-transparent px-5 py-3.25 text-[16.5px] focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-[#010000] user-invalid:border-[#b3261e] disabled:opacity-60";
const labelClass = `${monoClass} text-[13px]`;
const idleRequest: IRequest = { inProgress: false, messages: "", ok: false };

const Field = ({ id, label, hint, children }: { id: string; label: string; hint: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1.5">
    <label htmlFor={id} className={labelClass}>{label} <span className="opacity-60">{hint}</span></label>
    {children}
  </div>
);

const buildLeadMessage = (answers: Answers, web: string, comment: string) => {
  const profile = [
    `web actual: ${answers.web === "yes" ? "sí" : "no"}`,
    `redes: ${answers.social === "yes" ? "sí" : "no"}`,
    "quiere que nos encarguemos nosotros de la web (integración con mocklab y SEO para buscadores con IA)",
  ].join(" · ");

  return [
    "Solicitud desde la landing comercial (/hola).",
    `Web: ${web || "—"}`,
    `Comentario: ${comment || "—"}`,
    `Perfil: ${profile}`,
  ].join("\n");
};

export const LeadForm = ({ answers }: { answers: Answers }) => {
  const [request, setRequest] = useState<IRequest>(idleRequest);
  const [sentName, setSentName] = useState<string | null>(null);
  const pending = useRef(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }

    const data = new FormData(form);
    const value = (name: string) => String(data.get(name) ?? "").trim();
    const payload = {
      nombre: value("name"),
      empresa: "",
      email: value("mail"),
      telefono: value("tel"),
      mensaje: buildLeadMessage(answers, value("web"), value("msg")),
    };

    pending.current = true;
    setRequest({ inProgress: true, messages: "Enviando tus datos...", ok: false });
    try {
      const response = await fetch("/api/contact-form", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result: unknown = await response.json();
      if (!response.ok || typeof result !== "object" || result === null || !("success" in result) || result.success !== true) {
        throw new Error("Unconfirmed delivery");
      }
      setSentName(payload.nombre);
      setRequest({ inProgress: false, messages: "", ok: true });
    } catch {
      setRequest({
        inProgress: false,
        messages: "No hemos podido confirmar el envío. Conservamos tus datos; puedes volver a intentarlo o escribirnos por WhatsApp.",
        ok: false,
      });
    } finally {
      pending.current = false;
    }
  };

  return (
    <div className="animate-[hola-step-in_.35s_ease] motion-reduce:animate-none">
      <StepHeading label="Perfecto" title="Cuéntanos sobre tu estudio y lo revisamos." />
      <p className="mb-5 text-[17px] opacity-80">
        Déjanos tus datos, revisamos tu caso y te contactamos para explicarte, en unos 15 minutos, las posibilidades de mocklab adaptadas a tu empresa.
      </p>

      {request.ok && sentName !== null ? (
        <div role="status" className="flex flex-col gap-3 rounded-[28px] border-[1.5px] border-[#010000] bg-[#010000]/5 p-5.5">
          <p><strong>Gracias, {sentName}.</strong> Hemos recibido tus datos: revisamos tu caso y te contactamos muy pronto.</p>
        </div>
      ) : (
        <form noValidate onSubmit={handleSubmit} aria-busy={request.inProgress} className="mt-1 flex flex-col gap-3.5">
          <fieldset disabled={request.inProgress} className="m-0 flex min-w-0 flex-col gap-3.5 border-0 p-0">
            <Field id="hola-name" label="Nombre" hint="*">
              <input id="hola-name" name="name" autoComplete="name" required className={inputClass} />
            </Field>
            <Field id="hola-web" label="Web" hint="(si tienes)">
              <input id="hola-web" name="web" inputMode="url" autoComplete="url" placeholder="www.tuestudio.com" className={inputClass} />
            </Field>
            <div className="grid grid-cols-1 gap-3.5 min-[560px]:grid-cols-2">
              <Field id="hola-tel" label="Teléfono de contacto" hint="*">
                <input id="hola-tel" name="tel" type="tel" autoComplete="tel" required className={inputClass} />
              </Field>
              <Field id="hola-mail" label="Email" hint="*">
                <input id="hola-mail" name="mail" type="email" autoComplete="email" required className={inputClass} />
              </Field>
            </div>
            <Field id="hola-msg" label="Comentario" hint="">
              <textarea id="hola-msg" name="msg" placeholder="Cuéntanos brevemente qué necesitas" className={`${inputClass} min-h-23 resize-y rounded-[22px] py-3.5`} />
            </Field>
            <label className="flex items-start gap-3 text-[15px] leading-snug">
              <input name="consent" type="checkbox" required className="mt-1 size-4 shrink-0 accent-[#010000]" />
              <span>
                He leído y acepto la <Link to="/privacy" className="underline underline-offset-2">política de privacidad</Link>. <span className="opacity-60">*</span>
              </span>
            </label>
            <button type="submit" className={`${buttonClass} mt-1 cursor-pointer border-0 disabled:cursor-wait disabled:opacity-70`}>
              {request.inProgress ? "Enviando…" : "Enviar"}
            </button>
          </fieldset>
          {request.messages && !request.inProgress && (
            <p role="alert" className={`${monoClass} text-[13px] text-[#b3261e]`}>{request.messages}</p>
          )}
        </form>
      )}

      <div className="mt-6.5 border-t border-[#010000]/25 pt-5.5">
        <p className="mb-4 text-[17px]">
          Si lo prefieres, reserva una cita o escríbenos por WhatsApp para conocernos y explicarte en 15 minutos las posibilidades de mocklab adaptadas a tu empresa.
        </p>
        <div className="flex flex-wrap gap-3 *:flex-[1_1_200px]">
          <SmartLink href={BOOKING_URL} className={buttonClass}>Reservar cita</SmartLink>
          <SmartLink href={buildWhatsAppUrl(DEFAULT_WHATSAPP_MESSAGE)} className={`${buttonClass} ${lineButtonClass}`}>Escribir por WhatsApp</SmartLink>
        </div>
      </div>
    </div>
  );
};
