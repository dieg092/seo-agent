// src/partners/review.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkReview, hardStop, isLiteral, pageSignals, parseScoresTable, renderReviews, type PartnerContext, type Review } from "./review";

const body = "Olvidaos de perseguir a vuestros primos por WhatsApp para saber quién viene al banquete. ".repeat(30);
const sponsoredPage = `<html><body>
  <article><a href="/otra">Otra</a> tarjeta lateral</article>
  <article><h1>Invitaciones digitales</h1><p>${body}</p>
  <p>La plataforma cuenta con un editor en vivo. <a href="https://www.invitacionesbodadigitales.com/" rel="sponsored">Probadla</a></p></article>
</body></html>`;

const ctx: PartnerContext = { domain: "blog.es", url: "https://blog.es/guia", person: "Lucía (blog de novia)", contact: "IG", type: "blog", fit: "", reason: "", points: 55, verdict: "quizá", dr: 53, tranco: 1_439_903 };

const review = (over: Partial<Review> = {}): Review => ({
  page_kind: "articulo_patrocinado",
  page_kind_evidence: ["La plataforma cuenta con un editor en vivo"],
  who_decides: "la autora",
  their_motivation: "cobra por artículos",
  existing_deal: "invitacionesbodadigitales.com",
  hook: { quote: "Olvidaos de perseguir a vuestros primos por WhatsApp", why: "es lo que resolvemos" },
  what_we_add: "nada nuevo",
  expected_link: "sponsored",
  cost: "pagar",
  risks: [],
  verdict: "calentar_antes",
  reasons: ["poco tráfico"],
  channel: "Instagram",
  draft_subject: "",
  draft: "Hola, Lucía. ¿Aceptas colaboraciones con marcas? Soy Diego, de miwebdeboda.com.\nDiego",
  ...over,
});

test("pageSignals lee el bloque con más texto y detecta el enlace patrocinado a un competidor", () => {
  const s = pageSignals(sponsoredPage, "https://blog.es/guia", 200);
  assert.ok(s.words > 300);
  assert.deepEqual(s.nicheLinks, ["invitacionesbodadigitales.com"]);
  assert.equal(s.sponsoredRels, 1);
  assert.equal(s.mentionsUs, false);
});

test("hardStop: ya enlaza, ya menciona o página caída no gastan una revisión", () => {
  const linked = pageSignals(`<article><p>${body}</p><a href="https://miwebdeboda.com">miwebdeboda.com</a></article>`, "https://blog.es/x", 200);
  assert.match(hardStop(ctx, linked) ?? "", /ya enlaza/);
  assert.match(hardStop(ctx, pageSignals("<p>no</p>", "https://blog.es/x", 404)) ?? "", /no carga/);
  assert.equal(hardStop(ctx, pageSignals(sponsoredPage, "https://blog.es/guia", 200)), null);
});

test("isLiteral exige una cita real del texto, sin importar comillas ni espacios", () => {
  assert.ok(isLiteral("olvidaos de  perseguir a vuestros primos", body));
  assert.ok(!isLiteral("enseña ejemplos reales de invitaciones", body));
});

test("checkReview avisa de gancho inventado, marca sin .com, cifras falsas y ofertas", () => {
  const s = pageSignals(sponsoredPage, "https://blog.es/guia", 200);
  assert.deepEqual(checkReview(review(), s, true), []);
  const w = checkReview(review({ hook: { quote: "enseñas ejemplos reales de invitaciones", why: "" }, draft: "Hace un par de años creé miwebdeboda. Te doy un código del 30 % de descuento: https://miwebdeboda.com" }), s, true);
  const all = w.join(" | ");
  assert.match(all, /gancho/);
  assert.match(all, /sin «\.com»/);
  assert.match(all, /hace/);
  assert.match(all, /30 ?%/);
  assert.match(all, /códigos o descuentos/);
  assert.match(all, /enlace/);
});

test("un «no escribir» no necesita borrador", () => {
  const s = pageSignals(sponsoredPage, "https://blog.es/guia", 200);
  assert.deepEqual(checkReview(review({ verdict: "no_escribir", draft: "", hook: { quote: "", why: "" } }), s, true), []);
});

test("renderReviews ordena escribir antes que descartados y deja el borrador copiable sin «>»", () => {
  const md = renderReviews(
    [
      { ctx, signals: null, stop: "ya enlaza", review: null, warnings: [] },
      { ctx: { ...ctx, domain: "genbeta.com" }, signals: null, stop: null, review: review({ verdict: "escribir", draft_subject: "Hola", draft: "Texto del correo" }), warnings: [] },
    ],
    "2026-12-30",
  );
  assert.ok(md.indexOf("## genbeta.com") < md.indexOf("## blog.es"));
  assert.match(md, /```\nAsunto: Hola\n\nTexto del correo\n```/);
  assert.doesNotMatch(md, /^> /m);
});

test("parseScoresTable lee la tabla de socios", () => {
  const t = parseScoresTable("| Dominio | Puntos | Veredicto | DR | OPR | Tranco |\n|---|---|---|---|---|---|---|---|\n| genbeta.com | 85 | contactar | 75 | — | 21.197 | 21.7 años | alta |");
  assert.deepEqual(t.get("genbeta.com"), { points: 85, verdict: "contactar", dr: 75, tranco: 21197 });
});
