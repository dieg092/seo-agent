// src/metrics/collect.ts
// Recogida de métricas externas → MetricSnapshot. Cada fuente corre según su
// cadencia (diaria, semanal los lunes, mensual el día 1) y sin su clave no hace
// nada: no falla. Lo que llega de terceros son cifras; las URLs privadas de
// parejas no se guardan nunca.
import { prisma } from "../db";
import { BRAND_REGEX } from "../collectors/brand";
import { checkBacklink } from "../strategy/backlinks";
import { COMMERCIAL_COMPETITORS } from "../strategy/competitors";
import { isPrivateUrl } from "../privacy/sitePrivacy";
import { buildScorecard } from "./scorecard";
import {
  bareDomain,
  defaultHttpFetch,
  fetchAhrefsDr,
  fetchClarityByUrl,
  fetchCruxHistory,
  fetchCruxP75,
  fetchDomainCreated,
  fetchObservatory,
  fetchOpenPageRank,
  fetchPosthogFriction,
  fetchSerp,
  fetchSerpApiLeft,
  fetchTrancoRank,
  parseAlertsFeed,
  type HttpFetch,
} from "./sources";

export const SITE_DOMAIN = "miwebdeboda.com";
export const SITE_ORIGIN = `https://${SITE_DOMAIN}`;

/** Consultas comerciales que se siguen cada mes en Google España (1 búsqueda de SerpAPI cada una). */
export const TRACKED_QUERIES = [
  "web de boda",
  "crear web de boda",
  "pagina web boda gratis",
  "invitaciones de boda digitales",
  "invitacion de boda online",
  "confirmacion de asistencia boda",
  "lista de invitados boda",
  "rsvp boda",
  "web para boda",
  "plantilla web boda",
] as const;

/** SerpAPI gratis da 250 al mes y la comparte el worker de colaboraciones (día 26): se deja este margen. */
export const SERPAPI_RESERVE = 120;
/** Páginas de mención nuevas que se leen por día (1 petición cada una). */
export const MAX_MENTIONS_PER_RUN = 15;

export type Cadence = "daily" | "weekly" | "monthly";

/** Tranco y rdap.org cortan con 429 si se pasa de una petición por segundo. */
export const POLITE_DELAY_MS = 1_100;
const pause = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export function cadencesFor(now: Date, force: Cadence[] = []): Set<Cadence> {
  const out = new Set<Cadence>(["daily", ...force]);
  if (now.getUTCDay() === 1) out.add("weekly");
  if (now.getUTCDate() === 1) out.add("monthly");
  return out;
}

export interface MetricsEnv {
  cruxKey?: string;
  ahrefsKey?: string;
  openPageRankKey?: string;
  clarityToken?: string;
  posthogKey?: string;
  posthogProjectId?: string;
  posthogHost?: string;
  serpApiKey?: string;
  alertsFeeds?: string[];
}

export function metricsEnvFromProcess(env: NodeJS.ProcessEnv = process.env): MetricsEnv {
  const v = (k: string) => (env[k] && env[k]!.trim() ? env[k]!.trim() : undefined);
  return {
    // La clave de PageSpeed sirve si en su proyecto de Google Cloud está activada la «Chrome UX Report API».
    cruxKey: v("CRUX_API_KEY") ?? v("PAGESPEED_API_KEY"),
    ahrefsKey: v("AHREFS_API_KEY"),
    openPageRankKey: v("OPEN_PAGERANK_KEY"),
    clarityToken: v("CLARITY_API_TOKEN"),
    posthogKey: v("POSTHOG_PERSONAL_API_KEY"),
    posthogProjectId: v("POSTHOG_PROJECT_ID"),
    posthogHost: v("POSTHOG_HOST"),
    serpApiKey: v("SERPAPI_KEY"),
    alertsFeeds: v("GOOGLE_ALERTS_FEEDS")
      ?.split(/[\s,]+/)
      .filter((u) => /^https:\/\/(www\.)?google\.[a-z.]+\/alerts\/feeds\//.test(u)),
  };
}

export interface Row {
  metric: string;
  subject: string;
  value: number | null;
  text?: string | null;
  source: string;
  detail?: object;
}

export interface SourceOutcome {
  source: string;
  status: "ok" | "skipped" | "failed";
  rows: number;
  note?: string;
}

/** Quita la query y el fragmento; null si no es del sitio o es privada. */
export function publicSiteUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (bareDomain(u.hostname) !== SITE_DOMAIN) return null;
  const clean = `${SITE_ORIGIN}${u.pathname}`;
  return isPrivateUrl(clean) ? null : clean;
}

async function topPages(limit: number): Promise<string[]> {
  const since = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000);
  const rows = await prisma.searchConsoleSnapshot.groupBy({
    by: ["page"],
    where: { date: { gte: since } },
    _sum: { clicks: true },
    orderBy: { _sum: { clicks: "desc" } },
    take: limit * 2,
  });
  return rows
    .map((r) => publicSiteUrl(r.page))
    .filter((u): u is string => u !== null)
    .slice(0, limit);
}

type Collector = { source: string; cadence: Cadence; needs?: keyof MetricsEnv; run: (env: MetricsEnv, http: HttpFetch, now: Date) => Promise<Row[]> };

const competitorDomains = () => COMMERCIAL_COMPETITORS.map((d) => bareDomain(d));

export const COLLECTORS: Collector[] = [
  { source: "scorecard", cadence: "weekly", run: (_env, _http, now) => buildScorecard(now) },
  {
    source: "crux",
    cadence: "weekly",
    needs: "cruxKey",
    run: async (env, http) => {
      const rows: Row[] = [];
      const push = (subject: string, p75: Record<string, number>) => {
        for (const [m, v] of Object.entries(p75)) rows.push({ metric: `crux.${m}`, subject, value: v, source: "crux" });
      };
      for (const t of [{ origin: SITE_ORIGIN }, ...(await topPages(10)).map((url) => ({ url }))]) {
        const p75 = await fetchCruxP75(t, env.cruxKey!, http);
        if (p75) push("origin" in t ? t.origin : t.url, p75);
      }
      // Competidores: el origen de CrUX tiene que coincidir exacto (con o sin www).
      for (const d of competitorDomains()) {
        for (const origin of [`https://www.${d}`, `https://${d}`]) {
          const p75 = await fetchCruxP75({ origin }, env.cruxKey!, http);
          if (p75) {
            push(d, p75);
            break;
          }
        }
      }
      const history = await fetchCruxHistory({ origin: SITE_ORIGIN }, env.cruxKey!, http);
      if (history) for (const [m, series] of Object.entries(history)) rows.push({ metric: `crux-history.${m}`, subject: SITE_ORIGIN, value: series.at(-1) ?? null, source: "crux", detail: { p75s: series } });
      return rows;
    },
  },
  {
    source: "observatory",
    cadence: "weekly",
    run: async (_env, http) => {
      const scan = await fetchObservatory(SITE_DOMAIN, http);
      return [{ metric: "observatory.score", subject: SITE_DOMAIN, value: scan.score, text: scan.grade, source: "observatory", detail: { testsFailed: scan.testsFailed, detailsUrl: scan.detailsUrl } }];
    },
  },
  {
    source: "ahrefs",
    cadence: "monthly",
    needs: "ahrefsKey",
    run: async (env, http) => {
      const dr = await fetchAhrefsDr([SITE_DOMAIN, ...competitorDomains()], env.ahrefsKey!, http);
      return [...dr].map(([d, v]) => ({ metric: "authority.ahrefs-dr", subject: d, value: v, source: "ahrefs" }));
    },
  },
  {
    source: "open-pagerank",
    cadence: "monthly",
    needs: "openPageRankKey",
    run: async (env, http) => {
      const opr = await fetchOpenPageRank([SITE_DOMAIN, ...competitorDomains()], env.openPageRankKey!, http);
      return [...opr].map(([d, v]) => ({ metric: "authority.open-pagerank", subject: d, value: v, source: "open-pagerank" }));
    },
  },
  {
    source: "tranco",
    cadence: "monthly",
    run: async (_env, http) => {
      const rows: Row[] = [];
      for (const d of [SITE_DOMAIN, ...competitorDomains()]) {
        rows.push({ metric: "popularity.tranco-rank", subject: d, value: await fetchTrancoRank(d, http), source: "tranco" });
        await pause(http === defaultHttpFetch ? POLITE_DELAY_MS : 0);
      }
      return rows;
    },
  },
  {
    source: "rdap",
    cadence: "monthly",
    run: async (_env, http) => {
      const rows: Row[] = [];
      for (const d of competitorDomains()) {
        const created = await fetchDomainCreated(d, http);
        rows.push({ metric: "domain.age-days", subject: d, value: created ? Math.floor((Date.now() - created.getTime()) / 86_400_000) : null, source: "rdap" });
        await pause(http === defaultHttpFetch ? POLITE_DELAY_MS : 0);
      }
      return rows;
    },
  },
  {
    source: "serpapi",
    cadence: "monthly",
    needs: "serpApiKey",
    run: async (env, http) => {
      const left = await fetchSerpApiLeft(env.serpApiKey!, http);
      if (left - TRACKED_QUERIES.length < SERPAPI_RESERVE) throw new SkipSource(`quedan ${left} búsquedas de SerpAPI este mes; margen ${SERPAPI_RESERVE}`);
      const rows: Row[] = [];
      const watched = new Set([SITE_DOMAIN, ...competitorDomains()]);
      for (const q of TRACKED_QUERIES) {
        const serp = await fetchSerp(q, env.serpApiKey!, http);
        for (const d of watched) {
          const hit = serp.find((r) => r.domain === d || r.domain.endsWith(`.${d}`));
          rows.push({ metric: "serp.position", subject: `${d}|${q}`, value: hit?.position ?? null, source: "serpapi" });
        }
        // Quién ocupa el top 3, como dominio (sin títulos ni texto de terceros).
        rows.push({ metric: "serp.top3", subject: q, value: null, text: serp.slice(0, 3).map((r) => r.domain).join(","), source: "serpapi" });
      }
      return rows;
    },
  },
  {
    source: "clarity",
    cadence: "daily",
    needs: "clarityToken",
    run: async (env, http) => {
      const rows: Row[] = [];
      for (const p of await fetchClarityByUrl(env.clarityToken!, http)) {
        const url = publicSiteUrl(p.url);
        if (!url) continue;
        rows.push({
          metric: "ux.friction",
          subject: url,
          value: p.sessions,
          source: "clarity",
          detail: { rageClickPct: p.rageClickPct, deadClickPct: p.deadClickPct, quickBackPct: p.quickBackPct },
        });
      }
      return rows;
    },
  },
  {
    source: "posthog",
    cadence: "daily",
    needs: "posthogKey",
    run: async (env, http) => {
      if (!env.posthogProjectId) throw new SkipSource("falta POSTHOG_PROJECT_ID");
      const rows: Row[] = [];
      for (const p of await fetchPosthogFriction({ key: env.posthogKey!, projectId: env.posthogProjectId, host: env.posthogHost }, http)) {
        const url = publicSiteUrl(p.url);
        if (!url) continue;
        rows.push({ metric: "ux.friction", subject: url, value: p.sessions, source: "posthog", detail: { rageClickPct: p.rageClickPct, deadClickPct: p.deadClickPct, days: 7 } });
      }
      return rows;
    },
  },
  {
    source: "google-alerts",
    cadence: "daily",
    needs: "alertsFeeds",
    run: async (env, http) => {
      const seen = new Set((await prisma.metricSnapshot.findMany({ where: { metric: "brand.mention" }, select: { subject: true } })).map((r) => r.subject));
      const fresh: string[] = [];
      for (const feed of env.alertsFeeds!) {
        const res = await http(feed);
        if (res.status !== 200) throw new Error(`Google Alerts: HTTP ${res.status}`);
        for (const url of parseAlertsFeed(res.text)) {
          const d = bareDomain(new URL(url).hostname);
          if (d === SITE_DOMAIN || d.endsWith(`.${SITE_DOMAIN}`) || seen.has(url) || fresh.includes(url)) continue;
          fresh.push(url);
        }
      }
      const rows: Row[] = [];
      for (const url of fresh.slice(0, MAX_MENTIONS_PER_RUN)) {
        const page = await http(url).catch(() => null);
        if (!page || page.status !== 200 || !BRAND_REGEX.test(page.text)) continue;
        const link = checkBacklink(page.text);
        rows.push({ metric: "brand.mention", subject: url, value: link.found ? 1 : 0, source: "google-alerts", detail: link.found ? { follow: link.follow } : {} });
      }
      return rows;
    },
  },
];

/** Una fuente que decide no correr (sin presupuesto, etc.): no es un fallo. */
export class SkipSource extends Error {}

export async function collectMetrics(deps: { now?: Date; env?: MetricsEnv; http?: HttpFetch; force?: Cadence[]; only?: string[] } = {}): Promise<SourceOutcome[]> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? metricsEnvFromProcess();
  const http = deps.http ?? defaultHttpFetch;
  const cadences = cadencesFor(now, deps.force);
  const outcomes: SourceOutcome[] = [];
  for (const c of COLLECTORS) {
    if (deps.only && !deps.only.includes(c.source)) continue;
    if (!deps.only && !cadences.has(c.cadence)) continue;
    const need = c.needs ? env[c.needs] : true;
    if (!need || (Array.isArray(need) && need.length === 0)) {
      outcomes.push({ source: c.source, status: "skipped", rows: 0, note: `falta ${c.needs}` });
      continue;
    }
    try {
      const rows = await c.run(env, http, now);
      if (rows.length) {
        await prisma.metricSnapshot.createMany({
          data: rows.map((r) => ({ capturedAt: now, metric: r.metric, subject: r.subject, value: r.value, text: r.text ?? null, source: r.source, detail: r.detail ?? undefined })),
        });
      }
      outcomes.push({ source: c.source, status: "ok", rows: rows.length });
    } catch (error) {
      const note = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      outcomes.push({ source: c.source, status: error instanceof SkipSource ? "skipped" : "failed", rows: 0, note });
    }
  }
  return outcomes;
}
