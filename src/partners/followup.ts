// src/partners/followup.ts
// Seguimiento de los socios contactados: lee sus respuestas, decide con el mismo sentido
// crítico que la primera revisión qué tiene sentido proponer (para ellos y para nosotros),
// responde, recuerda una sola vez si no contestan, cierra y aprende. Cada decisión deja una
// lección que se añade a las siguientes revisiones (lessons). Lógica pura: sin red ni disco.
import { PRODUCT_FACTS } from "./review";
import { figures } from "../editorial/claims";

export const REMINDER_AFTER_DAYS = 14;
export const CLOSE_AFTER_REMINDER_DAYS = 14;
export const MAX_LESSONS_IN_PROMPT = 40;

/** Lo que la IA puede ofrecer sola. Nada de dinero, comisiones ni enlaces a cambio de algo. */
export const OFFERS = {
  ninguna: "nada",
  premium_prueba: "Premium gratis para que lo prueben (código del 100 %, 2 usos, caduca en 60 días)",
  codigo_lectores: "un 20 % de descuento para sus lectores (código sin límite de usos, caduca en 6 meses)",
  sorteo: "un sorteo de 3 Premium para sus seguidores (código del 100 %, 3 usos, caduca en 60 días)",
} as const;
export type Offer = keyof typeof OFFERS;

export interface ThreadMessage {
  dir: "out" | "in";
  at: string;
  subject: string;
  text: string;
  messageId?: string | null;
  from?: string;
}

export interface Thread {
  domain: string;
  url: string;
  person: string;
  channel: "email" | "form";
  to: string | null;
  /** Dominios de los que puede llegar su respuesta (genbeta.com, webedia-group.com…). */
  replyDomains: string[];
  status: "esperando" | "en_conversacion" | "recordatorio_enviado" | "cerrado";
  outcome: string | null;
  reminders: number;
  messages: ThreadMessage[];
  codes: string[];
  notes: string;
}

export interface IncomingMail {
  messageId: string | null;
  inReplyTo: string | null;
  from: string;
  subject: string;
  text: string;
  date: string;
}

const domainOf = (addr: string) => addr.toLowerCase().match(/@([a-z0-9.-]+)/)?.[1]?.replace(/^(mail|email|e)\./, "") ?? "";
const belongs = (host: string, d: string) => host === d || host.endsWith(`.${d}`);

/** A qué hilo pertenece un correo: por In-Reply-To o por el dominio del remitente. */
export function matchThread(mail: IncomingMail, threads: Thread[]): Thread | null {
  if (mail.inReplyTo) {
    const byId = threads.find((t) => t.messages.some((m) => m.messageId && m.messageId === mail.inReplyTo));
    if (byId) return byId;
  }
  const host = domainOf(mail.from);
  if (!host) return null;
  return threads.find((t) => t.status !== "cerrado" && t.replyDomains.some((d) => belongs(host, d))) ?? null;
}

/** Ya visto: no se procesa dos veces el mismo correo. */
export const alreadyHas = (t: Thread, mail: IncomingMail) =>
  t.messages.some((m) => m.dir === "in" && ((mail.messageId && m.messageId === mail.messageId) || (m.at === mail.date && m.subject === mail.subject)));

const daysBetween = (a: string, b: Date) => (b.getTime() - new Date(a).getTime()) / 86_400_000;

export type DueAction = "recordatorio" | "cerrar_sin_respuesta" | null;

/** Qué toca si no contestan: un solo recordatorio a los 14 días y cerrar 14 días después. */
export function dueAction(t: Thread, now: Date): DueAction {
  if (t.status === "cerrado" || t.status === "en_conversacion") return null;
  const lastOut = [...t.messages].reverse().find((m) => m.dir === "out");
  if (!lastOut) return null;
  const age = daysBetween(lastOut.at, now);
  if (t.status === "esperando" && t.reminders === 0 && age >= REMINDER_AFTER_DAYS) return "recordatorio";
  if (t.status === "recordatorio_enviado" && age >= CLOSE_AFTER_REMINDER_DAYS) return "cerrar_sin_respuesta";
  return null;
}

/** En conversación y sin respuesta suya a nuestro último mensaje en 21 días: también se recuerda o cierra. */
export function staleConversation(t: Thread, now: Date): boolean {
  if (t.status !== "en_conversacion") return false;
  const last = t.messages[t.messages.length - 1];
  return !!last && last.dir === "out" && daysBetween(last.at, now) >= 21;
}

export const followupSchema = {
  type: "object",
  additionalProperties: false,
  required: ["situation", "what_they_want", "good_for_them", "good_for_us", "decision", "reasons", "offer", "reply_subject", "reply", "lesson"],
  properties: {
    situation: { type: "string", enum: ["interesado", "pide_dinero", "pide_afiliacion", "pregunta", "rechazo", "publicado", "respuesta_automatica", "otro"] },
    what_they_want: { type: "string" },
    good_for_them: { type: "string" },
    good_for_us: { type: "string" },
    decision: { type: "string", enum: ["responder", "esperar", "cerrar", "avisar_fundador"] },
    reasons: { type: "array", items: { type: "string" }, maxItems: 4 },
    offer: { type: "string", enum: Object.keys(OFFERS) },
    reply_subject: { type: "string" },
    reply: { type: "string" },
    lesson: { type: "string" },
  },
} as const;

export interface FollowupDecision {
  situation: string;
  what_they_want: string;
  good_for_them: string;
  good_for_us: string;
  decision: "responder" | "esperar" | "cerrar" | "avisar_fundador";
  reasons: string[];
  offer: Offer;
  reply_subject: string;
  reply: string;
  lesson: string;
}

export const FOLLOWUP_SYSTEM = `Eres el socio escéptico del fundador de miwebdeboda.com y llevas las conversaciones con webs a las que hemos escrito para que nos mencionen. El fundador no quiere intervenir: decides tú, con criterio, y respondes en su nombre (firma «Diego»).

Ante cada situación piensa, en este orden:
1. Qué nos están diciendo de verdad y qué quieren (léelo literalmente, no lo que nos gustaría).
2. Qué propuesta tiene sentido PARA ELLOS (qué ganan sus lectores o su web) y PARA NOSOTROS (visitas de parejas en España, una mención editorial, aprender algo). Si no tiene sentido para los dos, no se propone.
3. Qué cuesta. Nunca pagamos dinero, no hay comisiones ni afiliación y nunca se da nada a cambio de un enlace: Google lo trata como enlace comprado. Si piden dinero o afiliación, se agradece con amabilidad, se dice con claridad que no hacemos contenido pagado y se cierra (decision «responder» con esa respuesta). Lo que sí se puede ofrecer, solo si encaja: ${Object.entries(OFFERS).filter(([k]) => k !== "ninguna").map(([k, v]) => `${k} = ${v}`).join("; ")}. Si eliges una oferta, el código se crea y se añade solo debajo de tu respuesta: no lo inventes ni lo escribas tú.
4. Qué decisión: «responder» (con borrador), «esperar» (no hace falta contestar todavía), «cerrar» (no tiene sentido seguir; si es por educación, contesta igual con «responder» y después se cierra) o «avisar_fundador» (solo si hay algo legal, un contrato, una queja seria o algo que no puedes decidir con los hechos que tienes).
5. Qué aprendemos: una lección concreta y reutilizable para las próximas revisiones (por ejemplo, «los medios de Webedia derivan todo a publicidad: no merece la pena escribir a la redacción»). Si no aprendes nada nuevo, déjalo vacío.

Si es un recordatorio porque no contestan: un solo mensaje, muy corto (2-3 frases), sin presionar, que aporte algo nuevo o facilite la respuesta. Si toca cerrar por falta de respuesta, decision «cerrar» y reply vacío.

Normas de la respuesta: en el idioma de la conversación; en español, español de España natural, como lo escribiría una persona; sin fórmulas de IA ni guiones largos; como mucho 150 palabras; la marca siempre «miwebdeboda.com»; sobre el producto SOLO los hechos de la lista; nada de prometer funciones, fechas o cifras que no estén ahí. Si decision no es «responder», reply y reply_subject vacíos.
Responde solo con el JSON pedido.`;

export function buildFollowupPrompt(a: { thread: Thread; event: string; lessons: string[]; pageText?: string | null }): string {
  const t = a.thread;
  const history = t.messages.map((m) => `[${m.dir === "out" ? "NOSOTROS" : `ELLOS (${m.from ?? "?"})`} · ${m.at.slice(0, 10)}] ${m.subject}\n${m.text.trim()}`).join("\n\n---\n\n");
  return [
    `Hechos del producto (lo único que se puede afirmar):\n${PRODUCT_FACTS.map((f) => `- ${f}`).join("\n")}`,
    `Lecciones aprendidas en conversaciones anteriores (tenlas en cuenta):\n${a.lessons.length ? a.lessons.slice(-MAX_LESSONS_IN_PROMPT).map((l) => `- ${l}`).join("\n") : "- todavía ninguna"}`,
    `Socio: ${t.domain} · ${t.person} · página ${t.url} · canal ${t.channel} · estado ${t.status} · recordatorios ${t.reminders}`,
    t.codes.length ? `Códigos ya dados: ${t.codes.join(", ")}` : "",
    t.notes ? `Notas de la primera revisión: ${t.notes}` : "",
    `QUÉ HA PASADO: ${a.event}`,
    `CONVERSACIÓN:\n<<<\n${history}\n>>>`,
    a.pageText ? `TEXTO ACTUAL DE SU PÁGINA (recortado):\n<<<\n${a.pageText.slice(0, 12_000)}\n>>>` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const BANNED = [/espero que (estés|estéis|esté) bien/i, /me pongo en contacto/i, /sinergia/i, /win-?win/i, /—/, /hace (un par de |unos |varios )?años/i];
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");

/** Guardas de la respuesta antes de enviarla. Con avisos no se envía: se avisa por Telegram. */
export function checkFollowup(d: FollowupDecision, t: Thread): string[] {
  const w: string[] = [];
  if (d.decision !== "responder") return w;
  const text = `${d.reply_subject}\n${d.reply}`;
  const words = d.reply.split(/\s+/).filter(Boolean).length;
  if (!d.reply.trim()) w.push("falta la respuesta");
  if (words > 170) w.push(`respuesta larga (${words} palabras)`);
  if (/miwebdeboda(?!\.com)/i.test(text)) w.push("pone «miwebdeboda» sin «.com»");
  for (const re of BANNED) if (re.test(text)) w.push(`frase a evitar: ${re.source}`);
  const history = t.messages.map((m) => m.text).join("\n");
  const allowed = new Set([...PRODUCT_FACTS.flatMap((f) => figures(f)), ...Object.values(OFFERS).flatMap((o) => figures(o))].map(norm));
  const invented = figures(d.reply).filter((f) => !allowed.has(norm(f)) && !norm(history).includes(norm(f)));
  if (invented.length) w.push(`cifras que no están en los hechos: ${invented.join(", ")}`);
  if (/\b[A-Z0-9]{6,}-?[A-Z0-9]*\b/.test(d.reply) && /c[oó]digo/i.test(d.reply) && d.offer === "ninguna") w.push("escribe un código sin haber elegido oferta");
  if (/\b(transferencia|factura|tarifa de \d|pagamos|os pagamos|te pago)\b/i.test(d.reply)) w.push("parece comprometer un pago");
  return w;
}

/** Código legible y único para el socio: GENBETA-PRUEBA-7K2. */
export function promoCodeFor(domain: string, offer: Exclude<Offer, "ninguna">, rand: () => number = Math.random): string {
  const base = domain.split(".")[0].replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 12);
  const kind = { premium_prueba: "PRUEBA", codigo_lectores: "LECTORES", sorteo: "SORTEO" }[offer];
  const suffix = Array.from({ length: 3 }, () => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(rand() * 31)]).join("");
  return `${base}-${kind}-${suffix}`;
}

export const OFFER_TERMS: Record<Exclude<Offer, "ninguna">, { percentOff: number; maxRedemptions: number | null; days: number }> = {
  premium_prueba: { percentOff: 100, maxRedemptions: 2, days: 60 },
  codigo_lectores: { percentOff: 20, maxRedemptions: null, days: 182 },
  sorteo: { percentOff: 100, maxRedemptions: 3, days: 60 },
};

/** Línea que se añade debajo de la respuesta con el código ya creado. */
export function offerLine(offer: Exclude<Offer, "ninguna">, code: string): string {
  const t = OFFER_TERMS[offer];
  const until = `válido ${t.days >= 180 ? "durante 6 meses" : `${t.days} días`}`;
  if (offer === "premium_prueba") return `Vuestro código para Premium gratis: ${code} (se pone al pagar el Premium; ${until}).`;
  if (offer === "codigo_lectores") return `Código para vuestros lectores, 20 % de descuento en Premium: ${code} (${until}).`;
  return `Códigos para el sorteo, 3 Premium gratis: ${code} (sirve para 3 parejas; ${until}).`;
}

export function appendLesson(lessons: string[], lesson: string, domain: string, date: string): string[] {
  const l = lesson.trim();
  if (!l) return lessons;
  if (lessons.some((x) => x.toLowerCase().includes(l.toLowerCase().slice(0, 60)))) return lessons;
  return [...lessons, `${date} · ${domain}: ${l}`];
}

export function parseLessons(md: string): string[] {
  return md
    .split("\n")
    .map((l) => l.match(/^- (.+)$/)?.[1]?.trim())
    .filter((l): l is string => !!l);
}

export const renderLessons = (lessons: string[]) =>
  `# Lecciones de socios\n\nLas escribe el seguimiento (pnpm partners:followup) y se leen en cada revisión y respuesta. Se pueden editar a mano.\n\n${lessons.map((l) => `- ${l}`).join("\n")}\n`;
