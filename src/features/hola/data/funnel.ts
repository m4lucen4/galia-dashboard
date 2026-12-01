export const WHATSAPP_PHONE = "34676046878";
export const BOOKING_URL = "https://calendar.app.google/UJWPmNxCFWp5W45JA";
export const REGISTER_PATH = "/register";
export const BUILDER_PATH = "/#tu-web";
export const TOTAL_STEPS = 5;

export type AnswerKey = "web" | "social" | "webplan" | "manage" | "next";
export type Answers = Partial<Record<AnswerKey, string>>;

export type Question = {
  key: AnswerKey;
  title: string;
  sub: string;
  options: Array<[value: string, label: string]>;
};

export const getQuestions = (answers: Answers): Question[] => {
  const hasWeb = answers.web === "yes";

  return [
    {
      key: "web",
      title: "¿Tu empresa ya tiene web?",
      sub: "Así sabemos desde dónde partimos.",
      options: [["yes", "Sí, ya tengo web"], ["no", "Todavía no"]],
    },
    {
      key: "social",
      title: "¿Y perfiles en redes sociales?",
      sub: "Instagram, LinkedIn… los que uses.",
      options: [["yes", "Sí, tengo perfiles"], ["no", "Todavía no"]],
    },
    {
      key: "webplan",
      title: hasWeb ? "¿Qué hacemos con tu web?" : "¿Te interesaría tener una web nueva?",
      sub: "Con MockLab, lo que publicas en redes se sincroniza con tu web: todo en un solo paso.",
      options: hasWeb
        ? [
            ["us", "Que actualicéis mi web para integrarla con mocklab y de paso optimizar el SEO para buscadores con IA"],
            ["me", "Prefiero crear yo una web nueva con mocklab Mi Web"],
            ["none", "No quiero cambiar mi web, solo las redes"],
          ]
        : [
            ["us", "Que hagáis una web nueva para integrarla con mocklab y de paso optimizar el SEO para buscadores con IA"],
            ["me", "Sí, pero prefiero crearla yo con mocklab Mi Web"],
            ["none", "Ahora no, solo me interesan las redes"],
          ],
    },
    {
      key: "manage",
      title: "¿Quién se encarga de las redes?",
      sub: "Puedes llevarlas tú con la herramienta o dejarlas en nuestras manos.",
      options: [["us", "Que las llevéis vosotros"], ["me", "Las gestiono yo, quiero la herramienta"]],
    },
    {
      key: "next",
      title: "Casi hemos terminado. ¿Qué prefieres?",
      sub: "Tú decides cómo seguimos.",
      options: [["talk", "Hablar con vosotros"], ["see", "Ver lo que mejor me encaja"]],
    },
  ];
};

export type PlanId = "pro" | "rrss";

export type Plan = {
  name: string;
  background: string;
  monthly: string;
  annual: string;
  subMonthly: string;
  subAnnual: string;
  features: string[];
  button: { label: string; href: string; internal: boolean; background: string; color: string };
};

export const PLANS: Record<PlanId, Plan> = {
  pro: {
    name: "Profesional",
    background: "#FAE971",
    monthly: "18,50",
    annual: "14,80",
    subMonthly: "Facturación mensual",
    subAnnual: "177,60 €* al año · Facturación anual",
    features: ["Publicaciones ilimitadas", "Instagram y LinkedIn", "Prompt personalizado con tu tono"],
    button: { label: "Empezar", href: REGISTER_PATH, internal: true, background: "#010000", color: "#fbea71" },
  },
  rrss: {
    name: "Gestión de redes sociales",
    background: "#C9B6F5",
    monthly: "180,00",
    annual: "144,00",
    subMonthly: "Plan Profesional incluido · Facturación mensual",
    subAnnual: "1.728,00 €* al año · Plan Profesional incluido · Facturación anual",
    features: [
      "Hasta 10 publicaciones al mes por cada red social (Instagram y LinkedIn)",
      "Nos envías el material; lo organizamos y subimos",
      "Te proponemos el calendario",
      "Constructor web incluido",
      "Fotografía e identidad, si lo necesitas",
    ],
    button: { label: "Hablemos", href: BOOKING_URL, internal: false, background: "#d8e4d6", color: "#010000" },
  },
};

export const recommendPlan = (answers: Answers): PlanId => (answers.manage === "us" ? "rrss" : "pro");

export const wantsWebAddon = (answers: Answers) => Boolean(answers.webplan) && answers.webplan !== "none";

export const getRecommendationReason = (planId: PlanId, answers: Answers) => {
  if (planId === "pro") {
    let reason = "Porque prefieres llevar tú las riendas, y esta opción es justo eso: subes tu proyecto una vez y mocklab publica en tus redes con tu tono, sin perder tiempo.";
    if (wantsWebAddon(answers)) reason += " Y con tu web de estudio sincronizada, todo queda actualizado en un solo paso.";
    return reason;
  }

  let reason = "Porque quieres quitarte las redes de encima: tú nos pasas el material y nosotros lo organizamos, planificamos y publicamos.";
  reason += answers.social === "no"
    ? " Y como aún no tienes perfiles, te ayudamos a arrancarlos bien desde el principio."
    : " Incluye el plan Profesional y el constructor web.";
  return reason;
};

export const buildWhatsAppUrl = (text: string) =>
  `https://api.whatsapp.com/send/?phone=${WHATSAPP_PHONE}&text=${encodeURIComponent(text)}&type=phone_number&app_absent=0`;
