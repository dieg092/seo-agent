// src/metrics/scorecard.ts
// Scorecard semanal: una foto de las cifras que ya recoge seo-agent (GSC, GA4, embudo)
// en MetricSnapshot, junto a las externas, para ver la tendencia de todo en un sitio.
// Ventana de 28 días que acaba hace 3 (GSC tarda en consolidar).
import { prisma } from "../db";
import { isBrandQuery } from "../collectors/brand";
import type { Row } from "./collect";

const DAY = 24 * 60 * 60 * 1000;

export function scorecardWindow(now: Date): { gte: Date; lt: Date } {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 3 * DAY);
  return { gte: new Date(end.getTime() - 28 * DAY), lt: end };
}

export interface GscRow {
  query: string;
  clicks: number;
  impressions: number;
  position: number;
}

/** Totales de GSC: clics, impresiones, CTR, posición media ponderada y clics sin marca. */
export function gscTotals(rows: GscRow[]): { clicks: number; impressions: number; ctr: number | null; position: number | null; nonBrandClicks: number } {
  let clicks = 0;
  let impressions = 0;
  let posWeighted = 0;
  let nonBrandClicks = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
    posWeighted += r.position * r.impressions;
    if (!isBrandQuery(r.query)) nonBrandClicks += r.clicks;
  }
  return { clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions ? posWeighted / impressions : null, nonBrandClicks };
}

export async function buildScorecard(now: Date): Promise<Row[]> {
  const date = scorecardWindow(now);
  const gsc = gscTotals(await prisma.searchConsoleSnapshot.findMany({ where: { date }, select: { query: true, clicks: true, impressions: true, position: true } }));
  const ga = await prisma.analyticsLandingDaily.aggregate({ where: { date }, _sum: { sessions: true, engagedSessions: true, keyEvents: true } });
  const funnel = await prisma.funnelOrganicDaily.aggregate({ where: { date }, _sum: { registros: true, bodasPublicadas: true, pagos: true, revenueCents: true } });
  const s = (metric: string, value: number | null | undefined, source: string): Row => ({ metric: `scorecard.${metric}`, subject: "site", value: value ?? null, source, detail: { from: date.gte.toISOString().slice(0, 10), to: date.lt.toISOString().slice(0, 10) } });
  return [
    s("gsc-clicks", gsc.clicks, "gsc"),
    s("gsc-impressions", gsc.impressions, "gsc"),
    s("gsc-ctr", gsc.ctr, "gsc"),
    s("gsc-position", gsc.position, "gsc"),
    s("gsc-nonbrand-clicks", gsc.nonBrandClicks, "gsc"),
    s("ga4-sessions", ga._sum.sessions, "ga4"),
    s("ga4-engaged-sessions", ga._sum.engagedSessions, "ga4"),
    s("ga4-key-events", ga._sum.keyEvents, "ga4"),
    s("funnel-registros", funnel._sum.registros, "funnel"),
    s("funnel-webs-publicadas", funnel._sum.bodasPublicadas, "funnel"),
    s("funnel-pagos", funnel._sum.pagos, "funnel"),
    s("funnel-ingresos-cents", funnel._sum.revenueCents, "funnel"),
  ];
}

const LABELS: Record<string, string> = {
  "scorecard.funnel-pagos": "Pagos (28 d)",
  "scorecard.funnel-ingresos-cents": "Ingresos (28 d, €)",
  "scorecard.funnel-registros": "Registros (28 d)",
  "scorecard.funnel-webs-publicadas": "Webs publicadas (28 d)",
  "scorecard.gsc-clicks": "Clics de Google (28 d)",
  "scorecard.gsc-nonbrand-clicks": "Clics sin marca (28 d)",
  "scorecard.gsc-impressions": "Impresiones (28 d)",
  "scorecard.gsc-ctr": "CTR",
  "scorecard.gsc-position": "Posición media",
  "scorecard.ga4-sessions": "Sesiones GA4 (28 d)",
  "crux.lcp": "LCP móvil p75 (ms)",
  "crux.inp": "INP móvil p75 (ms)",
  "crux.cls": "CLS móvil p75",
  "observatory.score": "Seguridad (Observatory)",
  "authority.ahrefs-dr": "DR (Domain Rating by Ahrefs)",
  "authority.open-pagerank": "Open PageRank",
  "popularity.tranco-rank": "Puesto Tranco",
};

/** Formatea una cifra del scorecard. */
export function formatMetric(metric: string, v: number | null): string {
  if (v === null) return "—";
  // useGrouping "always": en es-ES los números de 4 cifras no llevan punto por defecto (la lib de TS aún lo tipa como boolean).
  const es = (n: number, digits = 0) =>
    new Intl.NumberFormat("es-ES", { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: "always" } as unknown as Intl.NumberFormatOptions).format(n);
  if (metric.endsWith("ingresos-cents")) return `${es(v / 100)} €`;
  if (metric.endsWith("-ctr")) return `${es(v * 100, 1)} %`;
  if (metric.endsWith("-position") || metric === "crux.cls" || metric === "authority.open-pagerank") return es(v, 2);
  return es(Math.round(v));
}

export interface ScorecardLine {
  metric: string;
  label: string;
  value: number | null;
  previous: number | null;
}

/** Última y anterior toma de cada métrica del sitio (sujeto «site», el origen o el dominio propio). */
export async function latestScorecard(): Promise<ScorecardLine[]> {
  const subjects = ["site", "https://miwebdeboda.com", "miwebdeboda.com"];
  const out: ScorecardLine[] = [];
  for (const [metric, label] of Object.entries(LABELS)) {
    const rows = await prisma.metricSnapshot.findMany({ where: { metric, subject: { in: subjects } }, orderBy: { capturedAt: "desc" }, take: 2 });
    if (!rows.length) continue;
    out.push({ metric, label, value: rows[0].value, previous: rows[1]?.value ?? null });
  }
  return out;
}

/** Métricas en las que bajar es mejorar. */
const LOWER_IS_BETTER = new Set(["scorecard.gsc-position", "crux.lcp", "crux.inp", "crux.cls", "popularity.tranco-rank"]);

export interface PanelLine {
  label: string;
  value: string;
  previous: string;
  /** true: mejora respecto a la toma anterior; false: empeora; null: igual o sin anterior. */
  better: boolean | null;
}

/** Líneas ya formateadas para el resumen de /admin/super (ProjectStatusSnapshot). */
export function toPanelLines(lines: ScorecardLine[]): PanelLine[] {
  return lines.map((l) => {
    const diff = l.value !== null && l.previous !== null ? l.value - l.previous : 0;
    const better = diff === 0 ? null : LOWER_IS_BETTER.has(l.metric) ? diff < 0 : diff > 0;
    return { label: l.label, value: formatMetric(l.metric, l.value), previous: formatMetric(l.metric, l.previous), better };
  });
}

export function renderScorecard(lines: ScorecardLine[]): string {
  if (!lines.length) return "Scorecard: aún sin datos.";
  return [
    "| Métrica | Ahora | Antes |",
    "|---|---|---|",
    ...lines.map((l) => `| ${l.label} | ${formatMetric(l.metric, l.value)} | ${formatMetric(l.metric, l.previous)} |`),
  ].join("\n");
}
