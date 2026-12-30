// src/partners/followup.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyHas, appendLesson, checkFollowup, dueAction, matchThread, offerLine, parseLessons, promoCodeFor, renderLessons, staleConversation, type FollowupDecision, type Thread } from "./followup";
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
  codes: [],
  notes: "",
  ...over,
});

const decision = (over: Partial<FollowupDecision> = {}): FollowupDecision => ({
  situation: "interesado",
  what_they_want: "probarla",
  good_for_them: "",
  good_for_us: "",
  decision: "responder",
  reasons: [],
  offer: "premium_prueba",
  reply_subject: "",
  reply: "¡Gracias! Os dejo el acceso para que la probéis con calma.\n\nDiego\nmiwebdeboda.com",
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

test("dueAction: recordatorio a los 14 días, cerrar 14 días después, nada en conversación", () => {
  assert.equal(dueAction(thread(), new Date("2027-01-10T00:00:00Z")), null);
  assert.equal(dueAction(thread(), new Date("2027-01-14T17:00:00Z")), "recordatorio");
  const r = thread({ status: "recordatorio_enviado", reminders: 1, messages: [{ dir: "out", at: "2027-01-14T00:00:00Z", subject: "", text: "" }] });
  assert.equal(dueAction(r, new Date("2027-01-29T00:00:00Z")), "cerrar_sin_respuesta");
  assert.equal(dueAction(thread({ status: "en_conversacion" }), new Date("2027-03-01")), null);
  assert.ok(staleConversation(thread({ status: "en_conversacion" }), new Date("2027-01-25")));
});

test("checkFollowup frena pagos, cifras inventadas y marca sin .com", () => {
  assert.deepEqual(checkFollowup(decision(), thread()), []);
  const w = checkFollowup(decision({ reply: "Os pagamos 300 € por el artículo en miwebdeboda" }), thread()).join(" | ");
  assert.match(w, /pago/);
  assert.match(w, /300/);
  assert.match(w, /sin «\.com»/);
  assert.deepEqual(checkFollowup(decision({ decision: "cerrar", reply: "" }), thread()), []);
});

test("promoCodeFor y offerLine", () => {
  const code = promoCodeFor("genbeta.com", "premium_prueba", () => 0);
  assert.equal(code, "GENBETA-PRUEBA-AAA");
  assert.match(offerLine("premium_prueba", code), /GENBETA-PRUEBA-AAA/);
  assert.match(offerLine("codigo_lectores", "X"), /20 %/);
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
