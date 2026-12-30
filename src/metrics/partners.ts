// src/metrics/partners.ts
// Puntuación de posibles socios y webs a las que pedir enlace (outreach.csv de
// wedding-invite-2). Lógica pura: autoridad (DR, Open PageRank), popularidad
// (Tranco), antigüedad del dominio (RDAP) y relevancia que ya puso el equipo.
// No sustituye leer su web: filtra para no perder tiempo con dominios recién
// nacidos, competidores o sin autoridad.
import { bareDomain } from "./sources";

export interface PartnerInput {
  domain: string;
  relevance?: string;
  type?: string;
  status?: string;
}

export interface PartnerData {
  dr: number | null;
  openPageRank: number | null;
  trancoRank: number | null;
  ageDays: number | null;
}

export interface PartnerScore extends PartnerInput, PartnerData {
  score: number;
  verdict: "contactar" | "quizá" | "descartar";
  flags: string[];
}

export function scorePartner(p: PartnerInput, d: PartnerData, competitors: readonly string[]): PartnerScore {
  const flags: string[] = [];
  let score = 0;
  if (d.dr !== null) score += (Math.min(d.dr, 60) / 60) * 40;
  if (d.openPageRank !== null) score += (Math.min(d.openPageRank, 6) / 6) * 15;
  if (d.trancoRank !== null) score += d.trancoRank <= 100_000 ? 25 : d.trancoRank <= 1_000_000 ? 15 : 0;
  const rel = (p.relevance ?? "").toLowerCase();
  score += rel === "alta" ? 20 : rel === "media" ? 10 : 0;
  if (d.ageDays !== null && d.ageDays < 90) {
    score -= 40;
    flags.push("dominio de menos de 3 meses");
  } else if (d.ageDays !== null && d.ageDays < 365) {
    score -= 25;
    flags.push("dominio de menos de 1 año");
  }
  if (d.dr === null && d.openPageRank === null) flags.push("sin datos de autoridad (faltan claves o no aparece)");
  const domain = bareDomain(p.domain);
  const isCompetitor = competitors.some((c) => domain === c || domain.endsWith(`.${c}`)) || /competidor/i.test(p.type ?? "");
  if (isCompetitor) flags.push("competidor");
  score = Math.max(0, Math.min(100, Math.round(score)));
  const verdict = isCompetitor ? "descartar" : score >= 60 ? "contactar" : score >= 35 ? "quizá" : "descartar";
  return { ...p, domain, ...d, score, verdict, flags };
}

/** CSV con comillas dobles (campos con comas y "" escapadas). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  const [header, ...body] = rows;
  if (!header) return [];
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

export function renderPartners(scores: PartnerScore[], date: string): string {
  const sorted = [...scores].sort((a, b) => b.score - a.score);
  const v = (n: number | null, f = (x: number) => String(x)) => (n === null ? "—" : f(n));
  return [
    `# Socios y enlaces · puntuación ${date}`,
    "",
    "Autoridad: Domain Rating by Ahrefs (https://ahrefs.com/) y Open PageRank. Popularidad: lista Tranco. Antigüedad: RDAP.",
    "La puntuación solo filtra: antes de escribir, leer su web (quién está detrás, si compite, si tiene actividad real).",
    "",
    "| Dominio | Puntos | Veredicto | DR | OPR | Tranco | Antigüedad | Relevancia | Estado | Avisos |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...sorted.map(
      (s) =>
        `| ${s.domain} | ${s.score} | ${s.verdict} | ${v(s.dr)} | ${v(s.openPageRank, (x) => x.toFixed(1))} | ${v(s.trancoRank, (x) => x.toLocaleString("es-ES"))} | ${v(s.ageDays, (x) => (x >= 365 ? `${(x / 365).toFixed(1)} años` : `${x} días`))} | ${s.relevance || "—"} | ${s.status || "—"} | ${s.flags.join("; ") || "—"} |`,
    ),
  ].join("\n");
}
