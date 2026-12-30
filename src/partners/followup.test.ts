// src/partners/followup.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyHas, appendLesson, applyTaskOutcome, checkFollowup, dueAction, matchThread, parseLessons, renderLessons, renderTaskDescription, type FollowupDecision, type Thread } from "./followup";
import { stripQuoted } from "./mailbox";

const thread = (over: Partial<Thread> = {}): Thread => ({
  domain: "genbeta.com",
  url: "https://www.genbeta.com/x",
  person: "redacción",
  channel: "email",
  to: "contacto@genbeta.com",
  replyDomains: ["genbeta.com", "webedia-group.com"],
  status: "esperando",
  outcome: null,
  reminders: 0,
  messages: [{ dir: "out", at: "2026-12-30T16:00:00Z", subject: "Vuestro artículo", text: "Hola", messageId: "<a@x>" }],
  proposal: null,
  notes: "",
  ...over,
});

const decision = (over: Partial<FollowupDecision> = {}): FollowupDecision => ({
  what_they_said: "Les interesa probarla",
  situation: "interesado",
  what_they_want: "probarla",
  good_for_them: "un listado al día",
  good_for_us: "una mención",
  cost: "nada",
  decision: "responder",
  reasons: ["encaja"],
  offer: "premium_prueba",
  reply_subject: "",
  reply: "¡Gracias! Con este código tenéis Premium: [CÓDIGO]\n\nDiego\nmiwebdeboda.com",
  lesson: "",
  ...over,
});

const mail = (from: string, inReplyTo: string | null = null) => ({ messageId: "<b@y>", inReplyTo, from, subject: "Re: Vuestro artículo", text: "Nos interesa", date: "2027-01-02T09:00:00Z" });

test("matchThread por In-Reply-To o por dominio del remitente, también subdominios", () => {
  const ts = [thread(), thread({ domain: "tooltester.com", replyDomains: ["tooltester.com"], to: null, channel: "form", messages: [] })];
  assert.equal(matchThread(mail("pepe@webedia-group.com"), ts)?.domain, "genbeta.com");
  assert.equal(matchThread(mail("josep@mail.tooltester.com"), ts)?.domain, "tooltester.com");
  assert.equal(matchThread(mail("otro@gmail.com", "<a@x>"), ts)?.domain, "genbeta.com");
  assert.equal(matchThread(mail("otro@gmail.com"), ts), null);
});

test("alreadyHas evita procesar dos veces el mismo correo", () => {
  const t = thread();
  t.messages.push({ dir: "in", at: "2027-01-02T09:00:00Z", subject: "Re: Vuestro artículo", text: "", messageId: "<b@y>" });
  assert.ok(alreadyHas(t, mail("pepe@genbeta.com")));
});

test("dueAction: propone recordatorio a los 14 días, cierra 14 días después y espera si hay tarea abierta", () => {
  assert.equal(dueAction(thread(), new Date("2027-01-10T00:00:00Z")), null);
  assert.equal(dueAction(thread(), new Date("2027-01-14T17:00:00Z")), "proponer_recordatorio");
  const r = thread({ status: "recordatorio_enviado", reminders: 1, messages: [{ dir: "out", at: "2027-01-14T00:00:00Z", subject: "", text: "" }] });
  assert.equal(dueAction(r, new Date("2027-01-29T00:00:00Z")), "cerrar_sin_respuesta");
  assert.equal(dueAction(thread({ status: "pendiente_fundador" }), new Date("2027-03-01")), null);
  const replied = thread({ status: "en_conversacion" });
  replied.messages.push({ dir: "in", at: "2027-01-02T00:00:00Z", subject: "", text: "" });
  assert.equal(dueAction(replied, new Date("2027-03-01")), null);
});

test("applyTaskOutcome: hecha = enviada por el fundador; cancelada = cerrar", () => {
  const p = { kind: "respuesta" as const, taskId: "t1", subject: "Re: x", text: "Hola", to: "pepe@genbeta.com", at: "2027-01-02T00:00:00Z" };
  const done = thread({ status: "pendiente_fundador", proposal: p });
  assert.equal(applyTaskOutcome(done, "done", new Date("2027-01-03")), "enviado");
  assert.equal(done.status, "en_conversacion");
  assert.equal(done.messages.at(-1)?.dir, "out");
  const rem = thread({ status: "pendiente_fundador", proposal: { ...p, kind: "recordatorio" } });
  applyTaskOutcome(rem, "done", new Date("2027-01-15"));
  assert.equal(rem.status, "recordatorio_enviado");
  assert.equal(rem.reminders, 1);
  const no = thread({ status: "pendiente_fundador", proposal: p });
  assert.equal(applyTaskOutcome(no, "cancelled", new Date()), "descartado");
  assert.equal(no.status, "cerrado");
  assert.equal(applyTaskOutcome(thread({ status: "pendiente_fundador", proposal: p }), "todo", new Date()), null);
});

test("checkFollowup avisa de pagos, cifras inventadas y marca sin .com", () => {
  assert.deepEqual(checkFollowup(decision(), thread()), []);
  const w = checkFollowup(decision({ offer: "ninguna", reply: "Os pagamos 300 € por el artículo en miwebdeboda" }), thread()).join(" | ");
  assert.match(w, /pago/);
  assert.match(w, /300/);
  assert.match(w, /sin «\.com»/);
  assert.match(checkFollowup(decision({ reply: "Os doy Premium gratis" }), thread()).join(), /código/);
  assert.deepEqual(checkFollowup(decision({ decision: "cerrar", reply: "" }), thread()), []);
});

test("la tarea explica qué dicen, el razonamiento y deja la respuesta copiable sin enviar nada", () => {
  const incoming = { dir: "in" as const, at: "2027-01-02T09:00:00Z", subject: "Re: Vuestro artículo", text: "Nos interesa, ¿cómo la probamos?", from: "pepe@genbeta.com" };
  const md = renderTaskDescription({ thread: thread(), decision: decision({ reply_subject: "Re: Vuestro artículo" }), event: "Han respondido", incoming, warnings: [], to: "pepe@genbeta.com" });
  for (const h of ["### Quién", "### Qué pasa", "### Para qué", "### Qué hacer", "### Cómo saber", "### Detalle técnico"]) assert.ok(md.includes(h), h);
  assert.match(md, /> Nos interesa/);
  assert.match(md, /no se ha enviado nada/);
  assert.match(md, /```\nAsunto: Re: Vuestro artículo\n\n¡Gracias!/);
  assert.match(md, /crea el código en Stripe/);
});

test("lecciones: sin duplicados y se leen de vuelta", () => {
  let l = appendLesson([], "los blogs que publican marcas cobran", "blog.es", "2026-12-30");
  l = appendLesson(l, "los blogs que publican marcas cobran", "otro.es", "2026-12-31");
  l = appendLesson(l, "", "x.es", "2026-12-31");
  assert.equal(l.length, 1);
  assert.deepEqual(parseLessons(renderLessons(l)), l);
});

test("stripQuoted quita el correo citado", () => {
  assert.equal(stripQuoted("Nos interesa.\n\nEl 30 dic 2026, a las 17:00, Diego escribió:\n> Hola"), "Nos interesa.");
});
