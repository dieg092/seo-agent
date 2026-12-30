// src/partners/followup.ts
// Seguimiento de los socios contactados. Lee sus respuestas y razona con el mismo sentido
// crítico que la primera revisión: qué han dicho, qué quieren, qué tiene sentido para ellos y
// para nosotros. Después prepara una respuesta y la deja en una tarea de Órbita (proyecto
// «Socios") para el fundador. No envía nada ni crea códigos: eso lo hace el fundador. Si no
// contestan, propone un solo recordatorio y luego cierra. Cada caso deja una lección que leen
// las siguientes revisiones. Lógica pura: sin red ni disco.
import { PRODUCT_FACTS } from "./review";
import { figures } from "../editorial/claims";

export const REMINDER_AFTER_DAYS = 14;
export const CLOSE_AFTER_REMINDER_DAYS = 14;
export const MAX_LESSONS_IN_PROMPT = 40;
export const ORBITA_PROJECT = "Socios";

/** Lo que se puede proponer (lo crea el fundador si quiere). Nada de dinero, comisiones ni enlaces a cambio de algo. */
export const OFFERS = {
  ninguna: "nada",
  premium_prueba: "Premium gratis para que lo prueben",
  codigo_lectores: "un descuento para sus lectores",
  sorteo: "un sorteo de Premium para sus seguidores",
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

export interface Proposal {
  kind: "respuesta" | "recordatorio";
  taskId: string;
  subject: string;
  text: string;
  to: string | null;
  at: string;
}

export interface Thread {
  domain: string;
  url: string;
  person: string;
  channel: "email" | "form";
  to: string | null;
  /** Página de contacto si se escribe por formulario. */
  contactUrl?: string | null;
  /** Dominios de los que puede llegar su respuesta (genbeta.com, webedia-group.com…). */
  replyDomains: string[];
  status: "esperando" | "pendiente_fundador" | "en_conversacion" | "recordatorio_enviado" | "cerrado";
  outcome: string | null;
  reminders: number;
  messages: ThreadMessage[];
  proposal?: Proposal | null;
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

const domainOf = (addr: string) => addr.toLowerCase().match(/@([a-z0-9.-]+)/)?.[1] ?? "";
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

const daysSince = (a: string, now: Date) => (now.getTime() - new Date(a).getTime()) / 86_400_000;

export type DueAction = "proponer_recordatorio" | "cerrar_sin_respuesta" | null;

/** Sin respuesta a nuestro último mensaje: se propone un recordatorio a los 14 días; tras él, se cierra a los 14. */
export function dueAction(t: Thread, now: Date): DueAction {
  if (t.status === "cerrado" || t.status === "pendiente_fundador") return null;
  const last = t.messages[t.messages.length - 1];
  if (!last || last.dir !== "out") return null;
  const age = daysSince(last.at, now);
  if (t.status === "recordatorio_enviado") return age >= CLOSE_AFTER_REMINDER_DAYS ? "cerrar_sin_respuesta" : null;
  if (age >= REMINDER_AFTER_DAYS) return t.reminders === 0 ? "proponer_recordatorio" : "cerrar_sin_respuesta";
  return null;
}

/** Qué pasa con el hilo según lo que hizo el fundador con la tarea. */
export function applyTaskOutcome(t: Thread, taskStatus: string | null, now: Date): "enviado" | "descartado" | null {
  if (t.status !== "pendiente_fundador" || !t.proposal) return null;
  if (taskStatus === "done") {
    const p = t.proposal;
    t.messages.push({ dir: "out", at: now.toISOString(), subject: p.subject, text: p.text, messageId: null });
    if (p.to) t.to = p.to;
    if (p.kind === "recordatorio") {
      t.reminders++;
      t.status = "recordatorio_enviado";
    } else t.status = "en_conversacion";
    t.proposal = null;
    return "enviado";
  }
  if (taskStatus === "cancelled" || taskStatus === null) {
    t.status = "cerrado";
    t.outcome = t.proposal.kind === "recordatorio" ? "sin_respuesta" : "el fundador decidió no seguir";
    t.proposal = null;
    return "descartado";
  }
  return null;
}

export const followupSchema = {
  type: "object",
  additionalProperties: false,
  required: ["what_they_said", "situation", "what_they_want", "good_for_them", "good_for_us", "cost", "decision", "reasons", "offer", "reply_subject", "reply", "lesson"],
  properties: {
    what_they_said: { type: "string" },
    situation: { type: "string", enum: ["interesado", "pide_dinero", "pide_afiliacion", "pregunta", "rechazo", "publicado", "respuesta_automatica", "sin_respuesta", "otro"] },
    what_they_want: { type: "string" },
    good_for_them: { type: "string" },
    good_for_us: { type: "string" },
    cost: { type: "string" },
    decision: { type: "string", enum: ["responder", "esperar", "cerrar"] },
    reasons: { type: "array", items: { type: "string" }, maxItems: 4 },
    offer: { type: "string", enum: Object.keys(OFFERS) },
    reply_subject: { type: "string" },
    reply: { type: "string" },
    lesson: { type: "string" },
  },
} as const;

export interface FollowupDecision {
  what_they_said: string;
  situation: string;
  what_they_want: string;
  good_for_them: string;
  good_for_us: string;
  cost: string;
  decision: "responder" | "esperar" | "cerrar";
  reasons: string[];
  offer: Offer;
  reply_subject: string;
  reply: string;
  lesson: string;
}

export const FOLLOWUP_SYSTEM = `Eres el socio escéptico del fundador de miwebdeboda.com y llevas el seguimiento de las webs a las que hemos escrito para que nos mencionen. Tú no envías nada: analizas, razonas y propones una respuesta. El fundador la revisa y la envía él.

Piensa en este orden y explícalo:
1. Qué han dicho de verdad. Resúmelo sin interpretar de más y lee entre líneas solo lo que el texto permita.
2. Qué quieren.
3. Qué propuesta tiene sentido PARA ELLOS (qué ganan sus lectores o su web) y PARA NOSOTROS (visitas de parejas en España, una mención editorial, aprender algo). Si no tiene sentido para los dos, no se propone.
4. Qué cuesta. Nunca pagamos dinero, no hay comisiones ni afiliación y nunca se da nada a cambio de un enlace: Google lo trata como enlace comprado. Si piden dinero o afiliación, la respuesta agradece con amabilidad, dice con claridad que no hacemos contenido pagado y cierra la conversación.
5. Qué decisión: «responder» (con borrador), «esperar» (no hace falta contestar todavía) o «cerrar» (no tiene sentido seguir; si hace falta contestar por educación, usa «responder»).
6. Qué aprendemos: una lección concreta y reutilizable para las próximas revisiones. Si no hay nada nuevo, déjalo vacío.

Ofertas: si encaja, puedes proponer una de estas: ${Object.entries(OFFERS)
  .filter(([k]) => k !== "ninguna")
  .map(([k, v]) => `${k} = ${v}`)
  .join("; ")}. No escribas ningún código, porcentaje ni condición: pon en la respuesta «[CÓDIGO]» donde deba ir, y el fundador lo creará si está de acuerdo.

Si te piden un recordatorio porque no contestan: un solo mensaje muy corto (2-3 frases), sin presionar, que aporte algo nuevo o facilite responder. Si ya no tiene sentido, decision «cerrar».

Normas de la respuesta: en el idioma de la conversación; en español, español de España natural, como lo escribiría una persona; sin fórmulas de IA ni guiones largos; como mucho 150 palabras; firma «Diego»; la marca siempre «miwebdeboda.com»; sobre el producto SOLO los hechos de la lista; nada de prometer funciones, fechas o cifras que no estén ahí. Si decision no es «responder», reply y reply_subject vacíos.
Responde solo con el JSON pedido.`;

export function buildFollowupPrompt(a: { thread: Thread; event: string; lessons: string[]; pageText?: string | null }): string {
  const t = a.thread;
  const history = t.messages.map((m) => `[${m.dir === "out" ? "NOSOTROS" : `ELLOS (${m.from ?? "?"})`} · ${m.at.slice(0, 10)}] ${m.subject}\n${m.text.trim()}`).join("\n\n---\n\n");
  return [
    `Hechos del producto (lo único que se puede afirmar):\n${PRODUCT_FACTS.map((f) => `- ${f}`).join("\n")}`,
    `Lecciones aprendidas en conversaciones anteriores (tenlas en cuenta):\n${a.lessons.length ? a.lessons.slice(-MAX_LESSONS_IN_PROMPT).map((l) => `- ${l}`).join("\n") : "- todavía ninguna"}`,
    `Socio: ${t.domain} · ${t.person} · página ${t.url} · canal ${t.channel} · estado ${t.status} · recordatorios ${t.reminders}`,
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

/** Avisos sobre la respuesta propuesta. No la frenan: se muestran en la tarea para que el fundador los mire. */
export function checkFollowup(d: FollowupDecision, t: Thread): string[] {
  const w: string[] = [];
  if (d.decision !== "responder") return w;
  const text = `${d.reply_subject}\n${d.reply}`;
  const words = d.reply.split(/\s+/).filter(Boolean).length;
  if (!d.reply.trim()) w.push("falta la respuesta");
  if (words > 170) w.push(`respuesta larga (${words} palabras)`);
  if (/miwebdeboda(?!\.com)/i.test(text)) w.push("pone «miwebdeboda» sin «.com»");
  for (const re of BANNED) if (re.test(text)) w.push(`frase a evitar: ${re.source}`);
  const history = norm(t.messages.map((m) => m.text).join("\n"));
  const allowed = new Set(PRODUCT_FACTS.flatMap((f) => figures(f)).map(norm));
  const invented = figures(d.reply).filter((f) => !allowed.has(norm(f)) && !history.includes(norm(f)));
  if (invented.length) w.push(`cifras que no están en los hechos: ${invented.join(", ")}`);
  if (/\b(transferencia|factura|pagamos|os pagamos|te pago)\b/i.test(d.reply)) w.push("parece comprometer un pago");
  if (d.offer !== "ninguna" && !d.reply.includes("[CÓDIGO]")) w.push("propone una oferta pero no marca dónde va el código");
  return w;
}

const quoteBlock = (s: string) => s.trim().split("\n").map((l) => `> ${l}`).join("\n");

/** Descripción de la tarea para el fundador (secciones de las tareas claras de Órbita). */
export function renderTaskDescription(a: { thread: Thread; decision: FollowupDecision; event: string; incoming: ThreadMessage | null; warnings: string[]; to: string | null }): string {
  const { thread: t, decision: d } = a;
  const offer = d.offer !== "ninguna" ? OFFERS[d.offer] : null;
  const steps = [
    "1. Lee el análisis y la respuesta propuesta. Cámbiala si quieres.",
    a.to
      ? `2. En el correo de hola@miwebdeboda.com, abre su mensaje${a.incoming ? ` («${a.incoming.subject}»)` : ""} y pulsa **Responder** para que vaya en la misma conversación (a ${a.to}).`
      : `2. No tenemos su correo: escribe por su formulario de contacto (${t.contactUrl ?? t.url}).`,
    "3. Pega la respuesta y envíala.",
    ...(offer ? [`4. Si te parece bien la oferta (${offer}), crea el código en Stripe y ponlo donde dice [CÓDIGO]. Si no, borra esa frase.`] : []),
    `${offer ? 5 : 4}. Marca esta tarea como **hecha**. Si decides no enviarla, **cancélala** y daré la conversación por cerrada.`,
  ];
  return [
    "### Quién",
    `Tú (fundador). El análisis y la respuesta los ha preparado la IA; no se ha enviado nada.`,
    "",
    "### Qué pasa",
    `${a.event} · **${t.domain}** (${t.person}).`,
    ...(a.incoming ? ["", `**Lo que dicen** (${a.incoming.from ?? ""}, ${a.incoming.at.slice(0, 10)}):`, "", quoteBlock(a.incoming.text.slice(0, 1500))] : []),
    "",
    `**En resumen:** ${d.what_they_said}`,
    "",
    "### Para qué",
    `- **Qué quieren:** ${d.what_they_want}`,
    `- **Para ellos:** ${d.good_for_them}`,
    `- **Para nosotros:** ${d.good_for_us}`,
    `- **Coste:** ${d.cost}`,
    `- **Propuesta:** ${d.decision}${offer ? `, ofreciendo ${offer}` : ""}. ${d.reasons.join("; ")}`,
    ...(d.lesson ? [`- **Lo que aprendemos:** ${d.lesson}`] : []),
    "",
    "### Qué hacer",
    ...steps,
    "",
    "**Respuesta propuesta:**",
    "",
    "```",
    ...(d.reply_subject ? [`Asunto: ${d.reply_subject}`, ""] : []),
    d.reply.trim(),
    "```",
    ...(a.warnings.length ? ["", `⚠️ Revisa antes de enviar: ${a.warnings.join(" · ")}`] : []),
    "",
    "### Cómo saber",
    "Cuando marques la tarea como hecha, el seguimiento la da por enviada y espera su respuesta. Si no contestan en 14 días, te propondrá un recordatorio.",
    "",
    "### Detalle técnico",
    `Hilo en ~/.socios/hilos.json; historial en seo-agent/docs/growth/socios-seguimiento.md; lecciones en docs/growth/socios-lecciones.md. Página: ${t.url}`,
  ].join("\n");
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
