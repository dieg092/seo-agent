// scripts/partners-followup.ts
// Seguimiento diario de los socios contactados (src/partners/followup.ts). Lo lanza el
// LaunchAgent com.miwebdeboda.socios-seguimiento. Lee las respuestas en hola@ (solo lectura),
// razona qué tiene sentido y deja la respuesta propuesta en una tarea de Órbita, en el
// proyecto «Socios», para el fundador. No envía nada ni crea códigos. Si no contestan, propone
// un recordatorio a los 14 días y cierra 14 días después. Comprueba si ya nos han enlazado y
// apunta lo aprendido en docs/growth/socios-lecciones.md, que leen también las revisiones.
// Uso: pnpm partners:followup [--dry] (con --dry razona y lo imprime, sin crear tareas ni guardar)
import "dotenv/config";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeRunner } from "../src/editorial/evaluator";
import { sendTelegramMessage } from "../src/alerts/sendTelegramMessage";
import { orbitaCli } from "../src/bridge/orbitaCli";
import { checkBacklink } from "../src/strategy/backlinks";
import { pageSignals } from "../src/partners/review";
import {
  FOLLOWUP_SYSTEM,
  ORBITA_PROJECT,
  alreadyHas,
  appendLesson,
  applyTaskOutcome,
  buildFollowupPrompt,
  checkFollowup,
  dueAction,
  followupSchema,
  matchThread,
  parseLessons,
  renderLessons,
  renderTaskDescription,
  type FollowupDecision,
  type Thread,
  type ThreadMessage,
} from "../src/partners/followup";
import { SOCIOS_DIR, THREADS_FILE, fetchMail, loadConfig } from "../src/partners/mailbox";

const DRY = process.argv.includes("--dry");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const GROWTH = join(__dirname, "..", "docs", "growth");
const LESSONS_FILE = join(GROWTH, "socios-lecciones.md");
const LOG_FILE = join(GROWTH, "socios-seguimiento.md");

async function pageText(url: string): Promise<{ html: string; text: string } | null> {
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
    const html = await res.text();
    return { html, text: pageSignals(html, url, res.status).text };
  } catch {
    return null;
  }
}

async function main() {
  const cfg = loadConfig();
  const threads: Thread[] = existsSync(THREADS_FILE) ? JSON.parse(readFileSync(THREADS_FILE, "utf8")) : [];
  let lessons = existsSync(LESSONS_FILE) ? parseLessons(readFileSync(LESSONS_FILE, "utf8")) : [];
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const log: string[] = [];
  let tasks = 0;

  const propose = async (t: Thread, kind: "respuesta" | "recordatorio", event: string, incoming: ThreadMessage | null) => {
    const page = await pageText(t.url);
    const d = (await claudeRunner({ system: FOLLOWUP_SYSTEM, user: buildFollowupPrompt({ thread: t, event, lessons, pageText: page?.text }), schema: followupSchema })) as FollowupDecision;
    const warnings = checkFollowup(d, t);
    if (d.lesson) lessons = appendLesson(lessons, d.lesson, t.domain, today);
    log.push(`### ${today} · ${t.domain} · ${event}`, "", `- ${d.what_they_said}`, `- Propuesta: **${d.decision}**${d.offer !== "ninguna" ? ` (oferta: ${d.offer})` : ""}. ${d.reasons.join("; ")}`);
    if (d.decision !== "responder") {
      if (d.decision === "cerrar") {
        t.status = "cerrado";
        t.outcome = kind === "recordatorio" ? "sin_respuesta" : d.situation;
      }
      log.push("");
      return;
    }
    const to = incoming?.from || t.to;
    const lastIn = [...t.messages].reverse().find((m) => m.dir === "in");
    const subject = d.reply_subject || `Re: ${(lastIn ?? t.messages[0])?.subject ?? ""}`.replace(/^Re: Re:/, "Re:");
    const description = renderTaskDescription({ thread: t, decision: { ...d, reply_subject: subject }, event, incoming, warnings, to });
    log.push("", "```", `Asunto: ${subject}`, "", d.reply.trim(), "```", "");
    if (DRY) return console.log(description);
    const dir = mkdtempSync(join(tmpdir(), "socios-"));
    const metadataFile = join(dir, "meta.json");
    writeFileSync(metadataFile, JSON.stringify({ origen: "socios", dominio: t.domain, tipo: kind, situacion: d.situation }));
    const title = kind === "recordatorio" ? `Socios · ${t.domain}: recordatorio propuesto` : `Socios · ${t.domain} ha respondido: ${d.situation.replace(/_/g, " ")}`;
    const task = await orbitaCli.add({
      title,
      description,
      priority: kind === "recordatorio" ? "low" : "medium",
      labels: ["socios"],
      metadataFile,
      dedupeKey: `socios:${t.domain}:${kind}:${incoming?.messageId ?? incoming?.at ?? today}`,
      aiPrompt: null,
      project: ORBITA_PROJECT,
    });
    if (t.proposal?.taskId && t.proposal.taskId !== task.id) await orbitaCli.cancelIfTodo(t.proposal.taskId, "Ha llegado una respuesta nueva: mira la tarea más reciente.").catch(() => {});
    t.proposal = { kind, taskId: task.id, subject, text: d.reply.trim(), to: to ?? null, at: now.toISOString() };
    t.status = "pendiente_fundador";
    tasks++;
  };

  // 1. Lo que hizo el fundador con las tareas abiertas.
  for (const t of threads.filter((x) => x.status === "pendiente_fundador" && x.proposal)) {
    const task = await orbitaCli.get(t.proposal!.taskId).catch(() => undefined);
    if (task === undefined) continue;
    const r = applyTaskOutcome(t, task?.status ?? null, now);
    if (r) log.push(`### ${today} · ${t.domain} · tarea ${r === "enviado" ? "hecha: respuesta enviada por el fundador" : "cancelada: conversación cerrada"}`, "");
  }

  // 2. Respuestas nuevas en hola@ (solo lectura).
  const open = threads.filter((t) => t.status !== "cerrado");
  if (cfg.imap && open.length) {
    const since = new Date(Math.min(...open.map((t) => new Date(t.messages[0]?.at ?? now).getTime())) - 86_400_000);
    const mails = await fetchMail(cfg.imap, since, [...new Set(open.flatMap((t) => t.replyDomains))]);
    for (const mail of mails) {
      const t = matchThread(mail, threads);
      if (!t || alreadyHas(t, mail)) continue;
      const msg: ThreadMessage = { dir: "in", at: mail.date, subject: mail.subject, text: mail.text, messageId: mail.messageId, from: mail.from };
      t.messages.push(msg);
      if (t.status !== "pendiente_fundador") t.status = "en_conversacion";
      await propose(t, "respuesta", "Han respondido", msg);
    }
  } else if (!cfg.imap && open.length) console.warn("seguimiento: falta conectar el buzón hola@ (pnpm partners:connect); no leo respuestas.");

  // 3. ¿Ya nos han enlazado o mencionado?
  for (const t of threads.filter((x) => x.status !== "cerrado")) {
    const page = await pageText(t.url);
    if (!page) continue;
    const link = checkBacklink(page.html);
    if (link.found || /miwebdeboda/i.test(page.html)) {
      t.status = "cerrado";
      t.outcome = link.found ? `conseguido (${link.follow ? "follow" : "nofollow"})` : "mención sin enlace";
      lessons = appendLesson(lessons, `funcionó: ${t.outcome} tras ${t.messages.length} mensajes`, t.domain, today);
      log.push(`### ${today} · ${t.domain} · ${t.outcome}`, "");
      if (!DRY) await sendTelegramMessage(`🎉 Socios: ${t.domain} ya nos menciona (${t.outcome}).`).catch(() => {});
    }
  }

  // 4. Sin respuesta: proponer un recordatorio y, después, cerrar.
  for (const t of threads) {
    const due = dueAction(t, now);
    if (due === "proponer_recordatorio") {
      const last = t.messages[t.messages.length - 1];
      const days = Math.floor((now.getTime() - new Date(last.at).getTime()) / 86_400_000);
      await propose(t, "recordatorio", `Sin respuesta desde hace ${days} días: decide si un recordatorio corto tiene sentido`, null);
    } else if (due === "cerrar_sin_respuesta") {
      t.status = "cerrado";
      t.outcome = "sin_respuesta";
      lessons = appendLesson(lessons, `sin respuesta tras el primer mensaje${t.reminders ? " y un recordatorio" : ""} (${t.channel})`, t.domain, today);
      log.push(`### ${today} · ${t.domain} · cerrado sin respuesta`, "");
    }
  }

  if (DRY) return console.log(log.join("\n"));
  mkdirSync(SOCIOS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(THREADS_FILE, JSON.stringify(threads, null, 2), { mode: 0o600 });
  writeFileSync(LESSONS_FILE, renderLessons(lessons));
  if (log.length) appendFileSync(LOG_FILE, `${log.join("\n")}\n`);
  console.log(`seguimiento: ${threads.filter((t) => t.status !== "cerrado").length} hilos abiertos, ${tasks} tareas nuevas en Órbita`);
}

main().catch(async (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error("partners-followup failed:", msg);
  await sendTelegramMessage(`⚠️ Seguimiento de socios ha fallado: ${msg.slice(0, 300).replace(/[<>&]/g, "")}`).catch(() => {});
  process.exit(1);
});
