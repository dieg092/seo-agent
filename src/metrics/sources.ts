// src/metrics/sources.ts
// Lectores de fuentes externas gratuitas (docs/growth/07-metricas-y-herramientas.md):
// CrUX, Ahrefs (DR gratis), Open PageRank, RDAP, Tranco, HTTP Observatory, Clarity,
// SerpAPI y Google Alerts. Cada uno es una petición y un parser puro; la descarga
// se inyecta (HttpFetch) para poder probarlo sin red. Nada de lo que devuelven se
// usa como instrucción: son cifras.

export interface HttpResponse {
  status: number;
  text: string;
}
export type HttpFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<HttpResponse>;

export const USER_AGENT = "miwebdeboda-seo-agent-metrics/1.0 (+https://miwebdeboda.com)";

export const defaultHttpFetch: HttpFetch = async (url, init = {}) => {
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: { "user-agent": USER_AGENT, ...(init.headers ?? {}) },
    body: init.body,
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  const text = (await res.text()).slice(0, 3_000_000);
  return { status: res.status, text };
};

function json(res: HttpResponse, what: string): unknown {
  if (res.status < 200 || res.status >= 300) throw new Error(`${what}: HTTP ${res.status} ${res.text.slice(0, 160)}`);
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`${what}: respuesta que no es JSON`);
  }
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** Dominio sin esquema, www ni ruta: «https://www.Zankyou.es/x» → «zankyou.es». */
export function bareDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[/?#].*$/, "");
}

// ---------------------------------------------------------------- CrUX

export type CruxMetric = "lcp" | "inp" | "cls";
export const CRUX_METRICS: Record<CruxMetric, string> = {
  lcp: "largest_contentful_paint",
  inp: "interaction_to_next_paint",
  cls: "cumulative_layout_shift",
};
/** Umbrales «bueno» de Google para el p75 (LCP e INP en ms). */
export const CWV_GOOD: Record<CruxMetric, number> = { lcp: 2500, inp: 200, cls: 0.1 };
export const CWV_POOR: Record<CruxMetric, number> = { lcp: 4000, inp: 500, cls: 0.25 };

export type CruxTarget = { origin: string } | { url: string };
export type CruxP75 = Partial<Record<CruxMetric, number>>;

const CRUX_BASE = "https://chromeuxreport.googleapis.com/v1/records";

/** p75 en móvil de los últimos 28 días. null si CrUX no tiene datos (404: poco tráfico). */
export async function fetchCruxP75(target: CruxTarget, key: string, http: HttpFetch = defaultHttpFetch): Promise<CruxP75 | null> {
  const res = await http(`${CRUX_BASE}:queryRecord?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target, formFactor: "PHONE", metrics: Object.values(CRUX_METRICS) }),
  });
  if (res.status === 404) return null;
  return parseCruxRecord(json(res, "CrUX"));
}

export function parseCruxRecord(body: unknown): CruxP75 {
  const metrics = (body as { record?: { metrics?: Record<string, { percentiles?: { p75?: unknown } }> } })?.record?.metrics;
  if (!metrics) throw new Error("CrUX: respuesta sin record.metrics");
  const out: CruxP75 = {};
  for (const [k, name] of Object.entries(CRUX_METRICS) as [CruxMetric, string][]) {
    const p75 = num(metrics[name]?.percentiles?.p75);
    if (p75 !== null) out[k] = p75;
  }
  return out;
}

/** Serie semanal (hasta 25 periodos de 28 días móviles) del p75 en móvil. */
export async function fetchCruxHistory(target: CruxTarget, key: string, http: HttpFetch = defaultHttpFetch): Promise<Partial<Record<CruxMetric, (number | null)[]>> | null> {
  const res = await http(`${CRUX_BASE}:queryHistoryRecord?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target, formFactor: "PHONE", metrics: Object.values(CRUX_METRICS) }),
  });
  if (res.status === 404) return null;
  return parseCruxHistory(json(res, "CrUX History"));
}

export function parseCruxHistory(body: unknown): Partial<Record<CruxMetric, (number | null)[]>> {
  const metrics = (body as { record?: { metrics?: Record<string, { percentilesTimeseries?: { p75s?: unknown[] } }> } })?.record?.metrics;
  if (!metrics) throw new Error("CrUX History: respuesta sin record.metrics");
  const out: Partial<Record<CruxMetric, (number | null)[]>> = {};
  for (const [k, name] of Object.entries(CRUX_METRICS) as [CruxMetric, string][]) {
    const series = metrics[name]?.percentilesTimeseries?.p75s;
    if (Array.isArray(series)) out[k] = series.map(num);
  }
  return out;
}

// ---------------------------------------------------------------- Autoridad

/** DR de Ahrefs (endpoint gratuito, hasta 1.000 dominios). Si se publica: «Domain Rating by Ahrefs» con enlace. */
export async function fetchAhrefsDr(domains: string[], key: string, http: HttpFetch = defaultHttpFetch): Promise<Map<string, number>> {
  if (!domains.length) return new Map();
  const res = await http("https://api.ahrefs.com/v3/public/domain-rating-free?output=json", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ targets: domains.slice(0, 1000) }),
  });
  return parseAhrefsDr(json(res, "Ahrefs DR"));
}

export function parseAhrefsDr(body: unknown): Map<string, number> {
  const targets = (body as { domain_rating?: { targets?: { target?: unknown; domain_rating?: unknown }[] } })?.domain_rating?.targets;
  if (!Array.isArray(targets)) throw new Error("Ahrefs DR: respuesta sin domain_rating.targets");
  const out = new Map<string, number>();
  for (const t of targets) {
    const dr = num(t?.domain_rating);
    if (typeof t?.target === "string" && dr !== null) out.set(bareDomain(t.target), dr);
  }
  return out;
}

/** Open PageRank (0-10). Hasta 100 dominios por petición. */
export async function fetchOpenPageRank(domains: string[], key: string, http: HttpFetch = defaultHttpFetch): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < domains.length; i += 100) {
    const qs = domains.slice(i, i + 100).map((d) => `domains[]=${encodeURIComponent(d)}`).join("&");
    const res = await http(`https://openpagerank.com/api/v1.0/getPageRank?${qs}`, { headers: { "API-OPR": key } });
    for (const [d, v] of parseOpenPageRank(json(res, "Open PageRank"))) out.set(d, v);
  }
  return out;
}

export function parseOpenPageRank(body: unknown): Map<string, number> {
  const rows = (body as { response?: { domain?: unknown; page_rank_decimal?: unknown; status_code?: unknown }[] })?.response;
  if (!Array.isArray(rows)) throw new Error("Open PageRank: respuesta sin response[]");
  const out = new Map<string, number>();
  for (const r of rows) {
    const v = num(r?.page_rank_decimal);
    if (typeof r?.domain === "string" && v !== null && r.status_code === 200) out.set(bareDomain(r.domain), v);
  }
  return out;
}

// ---------------------------------------------------------------- RDAP y Tranco

/** Fecha de alta del dominio (RDAP, sin clave). */
export async function fetchDomainCreated(domain: string, http: HttpFetch = defaultHttpFetch, retryDelayMs = 4_000): Promise<Date | null> {
  // rdap.org corta con 429 en ráfagas: hasta 3 intentos. 404 = el registro no publica RDAP (p. ej. .es).
  for (let attempt = 0; ; attempt++) {
    const res = await http(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { headers: { accept: "application/rdap+json" } });
    if (res.status === 404) return null;
    if (res.status === 429 && attempt < 2) {
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      continue;
    }
    return parseRdapCreated(json(res, "RDAP"));
  }
}

export function parseRdapCreated(body: unknown): Date | null {
  const events = (body as { events?: { eventAction?: unknown; eventDate?: unknown }[] })?.events;
  if (!Array.isArray(events)) return null;
  const reg = events.find((e) => e?.eventAction === "registration");
  if (typeof reg?.eventDate !== "string") return null;
  const d = new Date(reg.eventDate);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Puesto en la lista Tranco (top 1 millón). null si no está. */
export async function fetchTrancoRank(domain: string, http: HttpFetch = defaultHttpFetch): Promise<number | null> {
  const res = await http(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(domain)}`);
  if (res.status === 404) return null;
  return parseTranco(json(res, "Tranco"));
}

export function parseTranco(body: unknown): number | null {
  const ranks = (body as { ranks?: { date?: unknown; rank?: unknown }[] })?.ranks;
  if (!Array.isArray(ranks) || !ranks.length) return null;
  const latest = [...ranks].filter((r) => typeof r?.date === "string").sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
  return num(latest?.rank);
}

// ---------------------------------------------------------------- HTTP Observatory

export interface ObservatoryScan {
  grade: string;
  score: number;
  testsFailed: number;
  detailsUrl: string | null;
}

/** Escaneo de cabeceras de seguridad (Mozilla HTTP Observatory v2, sin clave). */
export async function fetchObservatory(host: string, http: HttpFetch = defaultHttpFetch): Promise<ObservatoryScan> {
  const res = await http(`https://observatory-api.mdn.mozilla.net/api/v2/scan?host=${encodeURIComponent(host)}`, { method: "POST" });
  return parseObservatory(json(res, "Observatory"));
}

export function parseObservatory(body: unknown): ObservatoryScan {
  const b = body as { grade?: unknown; score?: unknown; tests_failed?: unknown; details_url?: unknown; error?: unknown };
  if (b?.error) throw new Error(`Observatory: ${String(b.error).slice(0, 160)}`);
  const score = num(b?.score);
  if (typeof b?.grade !== "string" || score === null) throw new Error("Observatory: respuesta sin grade/score");
  return { grade: b.grade, score, testsFailed: num(b.tests_failed) ?? 0, detailsUrl: typeof b.details_url === "string" ? b.details_url : null };
}

/** Orden de las notas del Observatory, de peor a mejor. */
export const OBSERVATORY_GRADES = ["F", "D-", "D", "D+", "C-", "C", "C+", "B-", "B", "B+", "A-", "A", "A+"];
export const gradeRank = (g: string) => OBSERVATORY_GRADES.indexOf(g);

// ---------------------------------------------------------------- Clarity

export interface ClarityPageFriction {
  url: string;
  sessions: number;
  rageClickPct: number | null;
  deadClickPct: number | null;
  quickBackPct: number | null;
}

/**
 * Microsoft Clarity Data Export API: 10 peticiones por proyecto y día, últimos 1-3 días.
 * Una petición por día con la dimensión URL basta.
 */
export async function fetchClarityByUrl(token: string, http: HttpFetch = defaultHttpFetch): Promise<ClarityPageFriction[]> {
  const res = await http("https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=1&dimension1=URL", {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  return parseClarity(json(res, "Clarity"));
}

const CLARITY_FIELDS: Record<string, keyof Omit<ClarityPageFriction, "url" | "sessions">> = {
  RageClickCount: "rageClickPct",
  DeadClickCount: "deadClickPct",
  QuickbackClick: "quickBackPct",
};

export function parseClarity(body: unknown): ClarityPageFriction[] {
  if (!Array.isArray(body)) throw new Error("Clarity: respuesta que no es una lista");
  const byUrl = new Map<string, ClarityPageFriction>();
  const row = (url: string) => {
    let r = byUrl.get(url);
    if (!r) byUrl.set(url, (r = { url, sessions: 0, rageClickPct: null, deadClickPct: null, quickBackPct: null }));
    return r;
  };
  for (const m of body as { metricName?: unknown; information?: Record<string, unknown>[] }[]) {
    if (!Array.isArray(m?.information)) continue;
    for (const info of m.information) {
      const url = typeof info.Url === "string" ? info.Url : typeof info.URL === "string" ? info.URL : null;
      if (!url) continue;
      if (m.metricName === "Traffic") {
        row(url).sessions = num(info.totalSessionCount) ?? num(info.sessionsCount) ?? 0;
        continue;
      }
      const field = typeof m.metricName === "string" ? CLARITY_FIELDS[m.metricName] : undefined;
      if (!field) continue;
      const r = row(url);
      r[field] = num(info.sessionsWithMetricPercentage);
      r.sessions = Math.max(r.sessions, num(info.sessionsCount) ?? 0);
    }
  }
  return [...byUrl.values()];
}

// ---------------------------------------------------------------- PostHog

/**
 * Fricción por ruta en PostHog (ya instalado en la web, con consentimiento y en la UE):
 * sesiones con $pageview, con $rageclick y con $dead_click en 7 días, solo en miwebdeboda.com.
 * Clave personal con solo «query:read».
 */
export const POSTHOG_FRICTION_HOGQL = `
select properties.$pathname as path,
  count(distinct if(event = '$pageview', $session_id, null)) as sessions,
  count(distinct if(event = '$rageclick', $session_id, null)) as rage,
  count(distinct if(event = '$dead_click', $session_id, null)) as dead
from events
where timestamp > now() - interval 7 day
  and properties.$host in ('miwebdeboda.com', 'www.miwebdeboda.com')
  and event in ('$pageview', '$rageclick', '$dead_click')
group by path
having sessions >= 10
order by sessions desc
limit 200`;

export async function fetchPosthogFriction(opts: { key: string; projectId: string; host?: string }, http: HttpFetch = defaultHttpFetch): Promise<ClarityPageFriction[]> {
  const host = (opts.host ?? "https://eu.posthog.com").replace(/\/+$/, "");
  const res = await http(`${host}/api/projects/${encodeURIComponent(opts.projectId)}/query/`, {
    method: "POST",
    headers: { authorization: `Bearer ${opts.key}`, "content-type": "application/json" },
    body: JSON.stringify({ query: { kind: "HogQLQuery", query: POSTHOG_FRICTION_HOGQL } }),
  });
  return parsePosthogFriction(json(res, "PostHog"));
}

export function parsePosthogFriction(body: unknown): ClarityPageFriction[] {
  const b = body as { columns?: unknown[]; results?: unknown[][] };
  if (!Array.isArray(b?.results) || !Array.isArray(b.columns)) throw new Error("PostHog: respuesta sin columns/results");
  const col = (name: string) => b.columns!.indexOf(name);
  const [iPath, iSessions, iRage, iDead] = ["path", "sessions", "rage", "dead"].map(col);
  if ([iPath, iSessions, iRage, iDead].some((i) => i < 0)) throw new Error("PostHog: faltan columnas");
  return b.results
    .filter((r) => typeof r[iPath] === "string")
    .map((r) => {
      const sessions = num(r[iSessions]) ?? 0;
      const pct = (v: unknown) => (sessions > 0 ? ((num(v) ?? 0) / sessions) * 100 : null);
      return { url: `https://miwebdeboda.com${r[iPath] as string}`, sessions, rageClickPct: pct(r[iRage]), deadClickPct: pct(r[iDead]), quickBackPct: null };
    });
}

// ---------------------------------------------------------------- SerpAPI

/** Búsquedas que quedan este mes. La consulta de la cuenta no gasta búsquedas. */
export async function fetchSerpApiLeft(key: string, http: HttpFetch = defaultHttpFetch): Promise<number> {
  const res = await http(`https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`);
  const left = num((json(res, "SerpAPI cuenta") as { plan_searches_left?: unknown })?.plan_searches_left);
  if (left === null) throw new Error("SerpAPI cuenta: sin plan_searches_left");
  return left;
}

export interface SerpResult {
  position: number;
  domain: string;
  url: string;
}

/** Top 20 orgánico de Google España para una consulta (gasta 1 búsqueda). */
export async function fetchSerp(query: string, key: string, http: HttpFetch = defaultHttpFetch): Promise<SerpResult[]> {
  const qs = new URLSearchParams({ engine: "google", q: query, google_domain: "google.es", gl: "es", hl: "es", num: "20", api_key: key });
  const res = await http(`https://serpapi.com/search.json?${qs}`);
  return parseSerp(json(res, "SerpAPI"));
}

export function parseSerp(body: unknown): SerpResult[] {
  const rows = (body as { organic_results?: { position?: unknown; link?: unknown }[] })?.organic_results;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ position: num(r?.position), url: typeof r?.link === "string" ? r.link : "" }))
    .filter((r): r is { position: number; url: string } => r.position !== null && /^https?:\/\//.test(r.url))
    .map((r) => ({ ...r, domain: bareDomain(r.url) }));
}

// ---------------------------------------------------------------- Google Alerts

/** URLs de las entradas de un feed Atom de Google Alerts (la URL real va en el parámetro url=). */
export function parseAlertsFeed(xml: string): string[] {
  const out = new Set<string>();
  for (const m of xml.matchAll(/<link\b[^>]*href="([^"]+)"/gi)) {
    const href = m[1].replace(/&amp;/g, "&");
    let real: string | null = null;
    try {
      const u = new URL(href);
      real = /(^|\.)google\.[a-z.]+$/.test(u.hostname) ? u.searchParams.get("url") : href;
    } catch {
      continue;
    }
    if (real && /^https?:\/\//.test(real) && !/(^|\.)google\.[a-z.]+\//.test(real.replace(/^https?:\/\//, ""))) out.add(real);
  }
  return [...out];
}
