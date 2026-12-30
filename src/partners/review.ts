// src/partners/review.ts
// Revisión crítica de un socio antes de escribirle. La puntuación (metrics/partners.ts) solo
// mira autoridad y tráfico; esto lee la página concreta y se pregunta lo que haría una persona
// con criterio: qué es de verdad la página, si ya hay un competidor con acuerdo, qué ganamos,
// qué cuesta y si el gancho del mensaje es cierto. Solo escribe un borrador si tiene sentido.
// Las señales y las comprobaciones son deterministas; el juicio lo hace una sesión de Claude
// sin herramientas, y sus citas y cifras se comprueban contra el texto y la lista de hechos.
import * as cheerio from "cheerio";
import { checkBacklink, type BacklinkCheck } from "../strategy/backlinks";
import { figures } from "../editorial/claims";

/** Lo único que el borrador puede afirmar del producto. Revisar si cambian precios o planes. */
export const PRODUCT_FACTS = [
  "miwebdeboda.com es una herramienta española para que las parejas creen su web de boda y su invitación digital.",
  "Los invitados confirman la asistencia desde la propia web: menú, alergias, acompañantes y plazas de autobús. La pareja lo ve todo ordenado en su panel.",
  "Crear y publicar la web es gratis, y las 20 primeras confirmaciones también.",
  "Premium es un pago único de 49 € por boda, sin suscripción.",
  "La web de boda puede estar en hasta tres idiomas a la vez (castellano, catalán, euskera, inglés…), traducidos solos.",
  "La creó Diego, su fundador. El dominio es de mayo de 2025: se lanzó hace poco, no «hace años».",
  "No hay programa de afiliados ni comisiones.",
  "Diseños: https://miwebdeboda.com/plantillas",
] as const;

/** Herramientas del mismo nicho: si la página ya enlaza a una, probablemente hay acuerdo. */
export const SAME_NICHE_TOOLS = [
  "invitacionesbodadigitales.com",
  "zankyou.es",
  "weddingshop.es",
  "zola.com",
  "minted.com",
  "theknot.com",
  "withjoy.com",
  "bodas.net",
  "weddingwire.com",
  "appy-wedding.com",
  "canva.com",
] as const;

const SPONSOR_WORDS = ["patrocinado", "patrocinio", "en colaboración con", "colaboración con", "publirreportaje", "contenido promocionado", "sponsored", "#ad", "#publi", "afiliado", "enlaces de afiliación"];

export interface PageSignals {
  status: number;
  words: number;
  text: string;
  outboundDomains: string[];
  nicheLinks: string[];
  sponsoredRels: number;
  sponsorWords: string[];
  mentionsUs: boolean;
  linksToUs: BacklinkCheck;
  published: string | null;
  modified: string | null;
}

const hostOf = (href: string) => {
  try {
    return new URL(href).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};

const sameOrSub = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** Elige el bloque con más texto: en muchos blogs el primer <article> es una tarjeta lateral. */
function mainText($: cheerio.CheerioAPI): { text: string; root: ReturnType<cheerio.CheerioAPI> } {
  let best = $("body");
  let bestLen = 0;
  $("article, main, [role=main], .entry-content, .post-content, .article-body").each((_, el) => {
    const len = $(el).text().replace(/\s+/g, " ").length;
    if (len > bestLen) {
      best = $(el);
      bestLen = len;
    }
  });
  const root = best.clone();
  root.find("script, style, noscript, svg, nav, aside, form").remove();
  const lines: string[] = [];
  root.find("h1, h2, h3, h4, p, li").each((_, el) => {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (!t) return;
    const tag = el.tagName.toLowerCase();
    lines.push(tag.startsWith("h") ? `\n${"#".repeat(Number(tag[1]))} ${t}` : t);
  });
  return { text: lines.join("\n").trim().slice(0, 40_000), root: best };
}

export function pageSignals(html: string, pageUrl: string, status: number): PageSignals {
  const $ = cheerio.load(html);
  const ownHost = hostOf(pageUrl) ?? "";
  const { text, root } = mainText($);
  const outbound = new Set<string>();
  let sponsoredRels = 0;
  root.find("a[href]").each((_, a) => {
    const host = hostOf($(a).attr("href") ?? "");
    if (!host || sameOrSub(host, ownHost) || sameOrSub(ownHost, host)) return;
    outbound.add(host);
    if (/\bsponsored\b/i.test($(a).attr("rel") ?? "")) sponsoredRels++;
  });
  const lower = text.toLowerCase();
  const meta = (p: string) => $(`meta[property="${p}"], meta[name="${p}"]`).attr("content") ?? null;
  const ld = (k: string) => html.match(new RegExp(`"${k}"\\s*:\\s*"([^"]+)"`))?.[1] ?? null;
  const outboundDomains = [...outbound].sort();
  return {
    status,
    words: text.split(/\s+/).filter(Boolean).length,
    text,
    outboundDomains,
    nicheLinks: outboundDomains.filter((h) => SAME_NICHE_TOOLS.some((d) => sameOrSub(h, d))),
    sponsoredRels,
    sponsorWords: SPONSOR_WORDS.filter((w) => lower.includes(w)),
    mentionsUs: lower.includes("miwebdeboda"),
    linksToUs: checkBacklink(html),
    published: meta("article:published_time") ?? ld("datePublished"),
    modified: meta("article:modified_time") ?? ld("dateModified"),
  };
}

export interface PartnerContext {
  domain: string;
  url: string;
  person: string;
  contact: string;
  type: string;
  fit: string;
  reason: string;
  points: number | null;
  verdict: string | null;
  dr: number | null;
  tranco: number | null;
}

/** Casos que no necesitan juicio: ni se gasta una sesión de Claude. */
export function hardStop(ctx: PartnerContext, s: PageSignals): string | null {
  if (s.status !== 200) return `la página no carga (HTTP ${s.status}); buscar otra página del sitio o descartarlo`;
  if (s.linksToUs.found) return `ya enlaza a miwebdeboda.com (${s.linksToUs.follow ? "follow" : "nofollow"}): no hay nada que pedir; como mucho, dar las gracias`;
  if (s.mentionsUs) return "ya nos menciona sin enlace: lo gestiona la tarea de menciones (brand-mention-unlinked), no un primer contacto";
  if (ctx.verdict === "descartar") return "la puntuación lo descarta (competidor, dominio nuevo o sin autoridad)";
  if (s.words < 150) return `no he podido leer el contenido (${s.words} palabras); revisarlo a mano`;
  return null;
}

export const reviewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["page_kind", "page_kind_evidence", "who_decides", "their_motivation", "existing_deal", "hook", "what_we_add", "expected_link", "cost", "risks", "verdict", "reasons", "channel", "draft_subject", "draft"],
  properties: {
    page_kind: { type: "string", enum: ["listado_editorial", "guia_editorial", "articulo_patrocinado", "resena_de_una_marca", "directorio", "foro_o_comunidad", "otro"] },
    page_kind_evidence: { type: "array", items: { type: "string" }, maxItems: 3 },
    who_decides: { type: "string" },
    their_motivation: { type: "string" },
    existing_deal: { type: "string" },
    hook: { type: "object", additionalProperties: false, required: ["quote", "why"], properties: { quote: { type: "string" }, why: { type: "string" } } },
    what_we_add: { type: "string" },
    expected_link: { type: "string", enum: ["editorial_follow", "sponsored", "nofollow", "ninguno", "desconocido"] },
    cost: { type: "string" },
    risks: { type: "array", items: { type: "string" }, maxItems: 4 },
    verdict: { type: "string", enum: ["escribir", "calentar_antes", "no_escribir"] },
    reasons: { type: "array", items: { type: "string" }, maxItems: 4 },
    channel: { type: "string" },
    draft_subject: { type: "string" },
    draft: { type: "string" },
  },
} as const;

export interface Review {
  page_kind: string;
  page_kind_evidence: string[];
  who_decides: string;
  their_motivation: string;
  existing_deal: string;
  hook: { quote: string; why: string };
  what_we_add: string;
  expected_link: string;
  cost: string;
  risks: string[];
  verdict: "escribir" | "calentar_antes" | "no_escribir";
  reasons: string[];
  channel: string;
  draft_subject: string;
  draft: string;
}

export const REVIEW_SYSTEM = `Eres el socio escéptico del fundador de miwebdeboda.com. Antes de escribir a una web para que nos mencione, decides si merece la pena y, solo si la merece, redactas un primer contacto que tenga sentido. Tu trabajo es evitar que se pierda el tiempo o se quede mal. Decir «no escribir» es un buen resultado cuando toca.

Piensa en este orden y no te saltes pasos:
1. Qué es la página DE VERDAD. Lee el contenido, no el título: un título que promete «ejemplos reales» puede no enseñar ninguno. Si el único enlace externo comercial va a una herramienta del mismo nicho, o el texto habla de «la plataforma» como si fuera una sola, lo más probable es que sea un artículo patrocinado o haya un acuerdo con ese competidor.
2. Quién decide qué se publica y POR QUÉ querría incluirnos. Un medio con redacción actualiza listados si le das algo que mejore SU artículo. Una blogger que publica marcas suele cobrar.
3. Qué enlace saldría. Un artículo pagado lleva el enlace marcado como sponsored: no da autoridad, solo visitas. Con poco tráfico (Tranco por encima de 1 millón o sin dato) eso no compensa pagarlo. Nunca se ofrece nada (dinero, Premium, códigos) a cambio de un enlace: Google lo trata como enlace comprado.
4. Coste frente a valor. Si el valor esperado es bajo, la respuesta es «no_escribir»: ese tiempo rinde más mejorando la propia web.
5. El gancho tiene que ser cierto y concreto: una frase LITERAL del texto (copiada exactamente, al menos 20 caracteres) que conecte con lo que hacemos. Si no hay ninguna, no hay mensaje.
6. Si es una persona (blog, creadora) y no hay relación previa: «calentar_antes» (seguirla y comentar de verdad una o dos semanas). El primer mensaje no lleva enlaces, ni ofertas, ni códigos. Si ya acepta marcas, se le pregunta con naturalidad cómo colabora. Si no, una pregunta sincera que su artículo NO responda ya.
7. Si es un medio o una web de reseñas: correo directo, corto (3-5 frases), que cite algo concreto de SU artículo, diga qué le añadimos a sus lectores y ofrezca acceso completo para probarla. Sin códigos de descuento en el primer correo.

Normas del borrador (solo si el veredicto no es «no_escribir»; si lo es, draft y draft_subject vacíos):
- En el idioma de la página. En español, español de España, natural, como lo escribiría una persona. Sin fórmulas de IA («espero que estés bien», «me pongo en contacto», «sinergia», «win-win»), sin guiones largos, sin frases tipo «Hago miwebdeboda.com».
- Como mucho 120 palabras. Firma «Diego» y, si es un correo, «miwebdeboda.com» debajo.
- La marca siempre escrita «miwebdeboda.com».
- Sobre el producto, SOLO afirmaciones de la lista de hechos. Ninguna cifra, fecha ni característica que no esté ahí. No elogies algo que el texto no tenga.

page_kind_evidence: 1-3 frases LITERALES del texto que demuestren qué es la página. Se comprueban: lo que no esté en el texto se marca como no verificado.
reasons: por qué ese veredicto, frases cortas y concretas con datos (tráfico, tipo de enlace, acuerdo existente).
Responde solo con el JSON pedido.`;

export function buildReviewPrompt(ctx: PartnerContext, s: PageSignals, lessons: string[] = []): string {
  const fmt = (n: number | null) => (n == null ? "sin dato" : n.toLocaleString("es-ES"));
  return [
    `Hechos del producto (lo único que se puede afirmar):\n${PRODUCT_FACTS.map((f) => `- ${f}`).join("\n")}`,
    `Lecciones de socios anteriores (tenlas en cuenta):\n${lessons.length ? lessons.slice(-40).map((l) => `- ${l}`).join("\n") : "- todavía ninguna"}`,
    `Socio: ${ctx.domain} · página ${ctx.url}`,
    `Persona o redacción: ${ctx.person || "sin dato"} · contacto: ${ctx.contact || "sin dato"} · tipo: ${ctx.type || "sin dato"}`,
    `Por qué se apuntó (puede estar equivocado, compruébalo): ${ctx.reason || "sin dato"}${ctx.fit ? ` · encaje: ${ctx.fit}` : ""}`,
    `Puntuación: ${ctx.points ?? "sin dato"} (${ctx.verdict ?? "sin veredicto"}) · DR ${fmt(ctx.dr)} · Tranco ${fmt(ctx.tranco)}`,
    `Señales deterministas de la página:`,
    `- palabras: ${s.words}; publicada: ${s.published ?? "sin dato"}; modificada: ${s.modified ?? "sin dato"}`,
    `- dominios externos enlazados en el contenido: ${s.outboundDomains.length ? s.outboundDomains.join(", ") : "ninguno"}`,
    `- enlaces a herramientas del mismo nicho: ${s.nicheLinks.length ? s.nicheLinks.join(", ") : "ninguno"}`,
    `- enlaces rel=sponsored: ${s.sponsoredRels}; palabras de patrocinio: ${s.sponsorWords.length ? s.sponsorWords.join(", ") : "ninguna"}`,
    `TEXTO DE LA PÁGINA:\n<<<\n${s.text}\n>>>`,
  ].join("\n");
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[«»“”"']/g, "")
    .replace(/[​ ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const isLiteral = (quote: string, text: string) => quote.trim().length >= 20 && norm(text).includes(norm(quote));

const BANNED = [/espero que (estés|estéis|esté) bien/i, /me pongo en contacto/i, /sinergia/i, /win-?win/i, /—/, /\bhago miwebdeboda/i, /hace (un par de |unos |varios )?años/i];

/** Comprobaciones del resultado: citas literales, cifras solo de los hechos, tono y longitud. */
export function checkReview(r: Review, s: PageSignals, isPerson: boolean): string[] {
  const warnings: string[] = [];
  const unverified = r.page_kind_evidence.filter((q) => !isLiteral(q, s.text));
  if (unverified.length) warnings.push(`citas que no están en la página: ${unverified.map((q) => `«${q.slice(0, 60)}»`).join(", ")}`);
  if (r.verdict === "no_escribir") return warnings;
  if (!isLiteral(r.hook.quote, s.text)) warnings.push("el gancho no es una frase literal de la página: no enviar sin revisarlo");
  const draft = `${r.draft_subject}\n${r.draft}`;
  const words = r.draft.split(/\s+/).filter(Boolean).length;
  if (!r.draft.trim()) warnings.push("falta el borrador");
  if (words > 130) warnings.push(`borrador largo (${words} palabras)`);
  if (/miwebdeboda(?!\.com)/i.test(draft)) warnings.push("pone «miwebdeboda» sin «.com»");
  for (const re of BANNED) if (re.test(draft)) warnings.push(`frase a evitar: ${re.source}`);
  const allowed = new Set(PRODUCT_FACTS.flatMap((f) => figures(f)).map(norm));
  const invented = figures(r.draft).filter((f) => !allowed.has(norm(f)) && !isLiteral(f, s.text));
  if (invented.length) warnings.push(`cifras que no están en los hechos: ${invented.join(", ")}`);
  if (/\b(c[oó]digo|descuento|cup[oó]n|gratis para ti)\b/i.test(r.draft)) warnings.push("el primer contacto ofrece códigos o descuentos");
  if (isPerson && /https?:\/\//.test(r.draft)) warnings.push("primer mensaje a una persona con enlace: quitarlo");
  return warnings;
}

export const isPersonType = (type: string, person: string) => /blog|instagram|creador|influ|tiktok/i.test(`${type} ${person}`) && !/redacci|editorial/i.test(person);

export interface ReviewedPartner {
  ctx: PartnerContext;
  signals: PageSignals | null;
  stop: string | null;
  review: Review | null;
  warnings: string[];
  error?: string;
}

const VERDICT_LABEL: Record<string, string> = { escribir: "✅ Escribir", calentar_antes: "⏳ Calentar antes", no_escribir: "⛔ No escribir" };
const ORDER: Record<string, number> = { escribir: 0, calentar_antes: 1, no_escribir: 2 };

const verdictOf = (p: ReviewedPartner) => (p.review ? p.review.verdict : "no_escribir");

export function renderReviews(items: ReviewedPartner[], date: string): string {
  const sorted = [...items].sort((a, b) => ORDER[verdictOf(a)] - ORDER[verdictOf(b)] || (b.ctx.points ?? 0) - (a.ctx.points ?? 0));
  const count = (v: string) => sorted.filter((p) => verdictOf(p) === v).length;
  const out = [
    `# Revisión de socios · ${date}`,
    "",
    `${count("escribir")} para escribir · ${count("calentar_antes")} para calentar antes · ${count("no_escribir")} descartados. Los borradores solo usan los hechos de src/partners/review.ts. Si alguno tiene avisos, revísalo antes de enviarlo.`,
    "",
    "| Socio | Veredicto | Puntos | Tranco | Por qué |",
    "|---|---|---|---|---|",
    ...sorted.map((p) => `| ${p.ctx.domain} | ${VERDICT_LABEL[verdictOf(p)]} | ${p.ctx.points ?? "—"} | ${p.ctx.tranco?.toLocaleString("es-ES") ?? "—"} | ${(p.stop ?? p.error ?? p.review?.reasons[0] ?? "").replace(/\|/g, "/")} |`),
  ];
  for (const p of sorted) {
    out.push("", `## ${p.ctx.domain} · ${VERDICT_LABEL[verdictOf(p)]}`, "", `Página: ${p.ctx.url}`);
    if (p.stop || p.error) {
      out.push("", p.stop ?? `No se pudo revisar: ${p.error}`);
      continue;
    }
    const r = p.review!;
    out.push(
      "",
      `- **Qué es la página:** ${r.page_kind.replace(/_/g, " ")}. ${r.page_kind_evidence.map((q) => `«${q}»`).join(" · ")}`,
      `- **Quién decide y por qué nos incluiría:** ${r.who_decides}. ${r.their_motivation}`,
      `- **Acuerdo con un competidor:** ${r.existing_deal}`,
      `- **Qué le aportamos:** ${r.what_we_add}`,
      `- **Enlace que saldría:** ${r.expected_link.replace(/_/g, " ")} · **Coste:** ${r.cost}`,
      `- **Riesgos:** ${r.risks.join("; ") || "ninguno"}`,
      `- **Por qué este veredicto:** ${r.reasons.join("; ")}`,
    );
    if (r.verdict !== "no_escribir") {
      out.push(`- **Gancho:** «${r.hook.quote}». ${r.hook.why}`, `- **Canal:** ${r.channel}`, "", "```", ...(r.draft_subject ? [`Asunto: ${r.draft_subject}`, ""] : []), r.draft.trim(), "```");
    }
    if (p.warnings.length) out.push("", `**Avisos:** ${p.warnings.join(" · ")}`);
  }
  return out.join("\n");
}

/** Filas de la tabla de socios-AAAA-MM-DD.md: dominio → puntos, veredicto, DR y Tranco. */
export function parseScoresTable(md: string): Map<string, { points: number | null; verdict: string; dr: number | null; tranco: number | null }> {
  const num = (s: string) => {
    const n = Number(s.replace(/\./g, "").replace(",", ".").trim());
    return s.trim() && Number.isFinite(n) ? n : null;
  };
  const rows = new Map<string, { points: number | null; verdict: string; dr: number | null; tranco: number | null }>();
  for (const line of md.split("\n")) {
    const c = line.split("|").map((x) => x.trim());
    if (c.length < 8 || c[1] === "Dominio" || c[1].startsWith("---") || !c[1].includes(".")) continue;
    rows.set(c[1], { points: num(c[2]), verdict: c[3], dr: num(c[4]), tranco: num(c[6]) });
  }
  return rows;
}
