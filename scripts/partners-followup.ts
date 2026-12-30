// scripts/partners-followup.ts
// Seguimiento diario de los socios contactados (src/partners/followup.ts). Lo lanza el
// LaunchAgent com.miwebdeboda.socios-seguimiento. Lee respuestas en hola@, decide y responde,
// recuerda una vez a los 14 días, cierra a los 28, comprueba si ya nos han enlazado y apunta
// lo aprendido en docs/growth/socios-lecciones.md, que leen también las nuevas revisiones.
// Avisa por Telegram solo cuando pasa algo.
// Uso: pnpm partners:followup [--dry] (con --dry decide pero no envía ni guarda)
import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { claudeRunner } from "../src/editorial/evaluator";
import { sendTelegramMessage } from "../src/alerts/sendTelegramMessage";
import { checkBacklink } from "../src/strategy/backlinks";
import { pageSignals } from "../src/partners/review";
import {
  FOLLOWUP_SYSTEM,
  OFFER_TERMS,
  alreadyHas,
  appendLesson,
  buildFollowupPrompt,
  checkFollowup,
  dueAction,
  followupSchema,
  matchThread,
  offerLine,
  parseLessons,
  promoCodeFor,
  renderLessons,
  staleConversation,
  type FollowupDecision,
  type Thread,
} from "../src/partners/followup";
import { SOCIOS_DIR, THREADS_FILE, createPromoCode, fetchMail, loadConfig, sendMail } from "../src/partners/mailbox";

const DRY = process.argv.includes("--dry");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const GROWTH = join(__dirname, "..", "docs", "growth");
const LESSONS_FILE = join(GROWTH, "socios-lecciones.md");
const LOG_FILE = join(GROWTH, "socios-seguimiento.md");
const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);

async function main() {
  const cfg = loadConfig();
  const threads: Thread[] = existsSync(THREADS_FILE) ? JSON.parse(readFileSync(THREADS_FILE, "utf8")) : [];
  let lessons = existsSync(LESSONS_FILE) ? parseLessons(readFileSync(LESSONS_FILE, "utf8")) : [];
  const open = threads.filter((t) => t.status !== "cerrado");
  if (!open.length) return console.log("seguimiento: no hay hilos abiertos");
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const notices: string[] = [];
  const log: string[] = [];

  const act = async (t: Thread, event: string, inReplyTo: string | null, replyTo: string | null) => {
    let pageText: string | null = null;
    try {
      const res = await fetch(t.url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
      pageText = pageSignals(await res.text(), t.url, res.status).text;
    } catch {}
    const d = (await claudeRunner({ system: FOLLOWUP_SYSTEM, user: buildFollowupPrompt({ thread: t, event, lessons, pageText }), schema: followupSchema })) as FollowupDecision;
    const warnings = checkFollowup(d, t);
    log.push(`### ${today} · ${t.domain} · ${event}`, "", `- Situación: ${d.situation}. Quieren: ${d.what_they_want}`, `- Para ellos: ${d.good_for_them} · Para nosotros: ${d.good_for_us}`, `- Decisión: **${d.decision}**${d.offer !== "ninguna" ? ` con oferta ${d.offer}` : ""}. ${d.reasons.join("; ")}`);
    if (d.lesson) lessons = appendLesson(lessons, d.lesson, t.domain, today);

    if (d.decision === "responder") {
      const to = replyTo ?? t.to;
      if (warnings.length || !to || !cfg.resendKey) {
        const why = warnings.length ? warnings.join(" · ") : !to ? "no tengo su correo (contacto por formulario)" : "falta la clave de Resend";
        notices.push(`⚠️ <b>${esc(t.domain)}</b>: no envío la respuesta (${esc(why)}). Borrador en docs/growth/socios-seguimiento.md.`);
        log.push("", `Sin enviar: ${why}`, "", "```", d.reply.trim(), "```", "");
        return;
      }
      let text = d.reply.trim();
      if (d.offer !== "ninguna") {
        if (!cfg.stripeKey) {
          notices.push(`⚠️ <b>${esc(t.domain)}</b>: la respuesta lleva un código y falta la clave de Stripe (pnpm partners:connect). No la envío.`);
          log.push("", "Sin enviar: falta la clave de Stripe", "", "```", text, "```", "");
          return;
        }
        const code = promoCodeFor(t.domain, d.offer);
        if (!DRY) await createPromoCode(cfg.stripeKey, { code, ...OFFER_TERMS[d.offer], note: `${t.domain} · ${d.offer}` });
        t.codes.push(code);
        text = text.replace(/\n(Diego|Un saludo)/, `\n\n${offerLine(d.offer, code)}\n\n$1`);
        if (!text.includes(code)) text += `\n\n${offerLine(d.offer, code)}`;
      }
      const lastSubject = [...t.messages].reverse().find((m) => m.dir === "in")?.subject ?? t.messages[0]?.subject ?? "";
      const subject = d.reply_subject || (lastSubject.startsWith("Re:") ? lastSubject : `Re: ${lastSubject}`);
      const id = DRY ? "dry" : await sendMail(cfg.resendKey, { to, subject, text, inReplyTo });
      t.messages.push({ dir: "out", at: now.toISOString(), subject, text, messageId: null });
      t.to = to;
      if (event.startsWith("Sin respuesta")) {
        t.reminders++;
        t.status = "recordatorio_enviado";
      }
      notices.push(`✉️ <b>${esc(t.domain)}</b>: respondido (${esc(d.situation)}${d.offer !== "ninguna" ? `, ${esc(d.offer)}` : ""}).`);
      log.push("", `Enviado a ${to} (Resend ${id}):`, "", "```", `Asunto: ${subject}`, "", text, "```", "");
      if (["pide_dinero", "pide_afiliacion", "rechazo"].includes(d.situation)) {
        t.status = "cerrado";
        t.outcome = d.situation;
      }
    } else if (d.decision === "cerrar") {
      t.status = "cerrado";
      t.outcome = event.startsWith("Sin respuesta") ? "sin_respuesta" : d.situation;
      notices.push(`🔒 <b>${esc(t.domain)}</b>: cerrado (${esc(t.outcome)}). ${esc(d.reasons[0] ?? "")}`);
      log.push("");
    } else if (d.decision === "avisar_fundador") {
      notices.push(`🙋 <b>${esc(t.domain)}</b> necesita tu decisión: ${esc(d.reasons.join("; "))}`);
      log.push("");
    } else {
      if (event.startsWith("Sin respuesta")) t.status = "recordatorio_enviado";
      log.push("");
    }
  };

  // 1. Respuestas nuevas en hola@.
  if (cfg.imap) {
    const since = new Date(Math.min(...open.map((t) => new Date(t.messages[0]?.at ?? now).getTime())) - 86_400_000);
    const mails = await fetchMail(cfg.imap, since, [...new Set(open.flatMap((t) => t.replyDomains))]);
    for (const mail of mails) {
      const t = matchThread(mail, threads);
      if (!t || alreadyHas(t, mail)) continue;
      t.messages.push({ dir: "in", at: mail.date, subject: mail.subject, text: mail.text, messageId: mail.messageId, from: mail.from });
      t.status = "en_conversacion";
      await act(t, `Nueva respuesta suya (${mail.from})`, mail.messageId, mail.from);
    }
  } else notices.push("⚠️ Seguimiento de socios: falta conectar el buzón hola@ (pnpm partners:connect). No puedo leer respuestas.");

  // 2. ¿Ya nos han enlazado o mencionado?
  for (const t of threads.filter((x) => x.status !== "cerrado")) {
    try {
      const res = await fetch(t.url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
      const html = await res.text();
      const link = checkBacklink(html);
      if (link.found || /miwebdeboda/i.test(html)) {
        t.status = "cerrado";
        t.outcome = link.found ? `conseguido (${link.follow ? "follow" : "nofollow"})` : "mención sin enlace";
        lessons = appendLesson(lessons, `funcionó: ${t.outcome} tras ${t.messages.length} mensajes; el gancho del primer correo sirvió`, t.domain, today);
        notices.push(`🎉 <b>${esc(t.domain)}</b>: ${esc(t.outcome)} en ${esc(t.url)}`);
        log.push(`### ${today} · ${t.domain} · ${t.outcome}`, "");
      }
    } catch {}
  }

  // 3. Sin respuesta: un recordatorio y luego cerrar.
  for (const t of threads) {
    const due = dueAction(t, now);
    if (due === "recordatorio" || staleConversation(t, now)) {
      if (!t.to) {
        t.status = "recordatorio_enviado";
        t.reminders++;
        log.push(`### ${today} · ${t.domain} · sin respuesta; no hay correo para recordar (formulario)`, "");
        continue;
      }
      await act(t, `Sin respuesta desde hace ${REMINDER_DAYS(t, now)} días: decide si un recordatorio corto tiene sentido`, null, null);
    } else if (due === "cerrar_sin_respuesta") {
      t.status = "cerrado";
      t.outcome = "sin_respuesta";
      lessons = appendLesson(lessons, `sin respuesta tras primer mensaje${t.reminders ? " y recordatorio" : ""} (${t.channel})`, t.domain, today);
      notices.push(`🔒 <b>${esc(t.domain)}</b>: cerrado sin respuesta.`);
      log.push(`### ${today} · ${t.domain} · cerrado sin respuesta`, "");
    }
  }

  if (DRY) return console.log([...log, "", ...notices].join("\n"));
  mkdirSync(SOCIOS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(THREADS_FILE, JSON.stringify(threads, null, 2), { mode: 0o600 });
  writeFileSync(LESSONS_FILE, renderLessons(lessons));
  if (log.length) appendFileSync(LOG_FILE, `${log.join("\n")}\n`);
  if (notices.length) await sendTelegramMessage(`🤝 Socios\n${notices.join("\n")}`).catch((e) => console.warn(`Telegram: ${e.message}`));
  console.log(`seguimiento: ${open.length} hilos abiertos, ${notices.length} novedades`);
}

const REMINDER_DAYS = (t: Thread, now: Date) => {
  const last = [...t.messages].reverse().find((m) => m.dir === "out");
  return last ? Math.floor((now.getTime() - new Date(last.at).getTime()) / 86_400_000) : 0;
};

main().catch(async (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error("partners-followup failed:", msg);
  await sendTelegramMessage(`⚠️ Seguimiento de socios ha fallado: ${esc(msg.slice(0, 300))}`).catch(() => {});
  process.exit(1);
});
