// src/projectStatus/buildSnapshot.ts
// Estado del proyecto para el resumen de /admin/super: qué ha encontrado la revisión semanal y la
// auditorías claude-seo y GEO, y quién tiene que moverse (el fundador, aprobar a la IA, o nadie porque la
// IA ya lo arregla). Puro: recibe las tareas abiertas de Órbita y la última revisión, y devuelve el JSON.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ORBITA_APP_URL = process.env.ORBITA_APP_URL ?? "https://orbita-sooty-tau.vercel.app";
const PROPOSAL_LABEL = "propuesta";
const REVIEW_LABEL = "revisión semanal";
const REVIEW_PREFIX = /^Revisión semanal · /;
const AUDIT_TITLE = /Auditoría (claude-seo|GEO) · /;

export interface ListedTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  executor: string;
  labels: string[];
  blocked_reason: string | null;
}

/** fundador: le toca a él · aprobar: la IA espera su visto bueno · bloqueada: la IA no puede seguir · ia: la IA lo está arreglando. */
export type StatusKind = "fundador" | "aprobar" | "bloqueada" | "pr" | "ia";

/** PR abierto por la IA de Órbita (rama ia/…) en la web, esperando a que alguien lo fusione. */
export interface OpenPr {
  number: number;
  title: string;
  url: string;
  /** ok: CI en verde · fallo: algo rojo · pendiente: aún corriendo o sin checks */
  ci: "ok" | "fallo" | "pendiente";
}

export interface StatusItem {
  id: string;
  title: string;
  origin: "revision" | "auditoria" | "pr";
  priority: string;
  kind: StatusKind;
  status: string;
  blockedReason: string | null;
  url: string;
}

export interface ReviewSummary {
  date: string;
  problems: number;
  summary: string | null;
}

export interface ProjectStatusData {
  version: 1;
  generatedAt: string;
  review: ReviewSummary | null;
  items: StatusItem[];
  /** Scorecard semanal (src/metrics/scorecard.ts), ya formateado. */
  scorecard?: { label: string; value: string; previous: string; better: boolean | null }[];
}

const PRIORITY_ORDER: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
const KIND_ORDER: Record<StatusKind, number> = { fundador: 0, aprobar: 1, pr: 2, bloqueada: 3, ia: 4 };

export function classifyTask(t: ListedTask): StatusKind {
  if (t.executor !== "ai") return "fundador";
  if (t.status === "blocked") return "bloqueada";
  if (t.labels.includes(PROPOSAL_LABEL)) return "aprobar";
  return "ia";
}

export function buildSnapshot(tasks: ListedTask[], review: ReviewSummary | null, now = new Date(), prs: OpenPr[] = []): ProjectStatusData {
  const prItems: StatusItem[] = prs.map((p) => ({
    id: `pr-${p.number}`,
    title: `#${p.number} ${p.title}`.slice(0, 300),
    origin: "pr",
    priority: p.ci === "fallo" ? "low" : "medium",
    kind: "pr",
    status: p.ci,
    blockedReason: null,
    url: p.url,
  }));
  const items = tasks
    .map((t): StatusItem | null => {
      const origin = t.labels.includes(REVIEW_LABEL) || REVIEW_PREFIX.test(t.title) ? "revision" : AUDIT_TITLE.test(t.title) ? "auditoria" : null;
      if (!origin) return null;
      return {
        id: t.id,
        title: t.title.replace(/^SEO: /, "").replace(REVIEW_PREFIX, "").replace(/^Auditoría claude-seo · /, "").replace(/^Auditoría GEO · /, "GEO · ").trim().slice(0, 300),
        origin,
        priority: t.priority,
        kind: classifyTask(t),
        status: t.status,
        blockedReason: t.blocked_reason ? t.blocked_reason.slice(0, 500) : null,
        url: `${ORBITA_APP_URL}/tareas/${t.id}`,
      };
    })
    .filter((i): i is StatusItem => i !== null)
    .concat(prItems)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9));
  return { version: 1, generatedAt: now.toISOString(), review, items };
}

/** Última revisión semanal terminada (carpeta con problemas.json). El resumen es la primera línea con texto tras el título del informe. */
export function latestReview(dir: string): ReviewSummary | null {
  if (!existsSync(dir)) return null;
  const days = readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort().reverse();
  for (const date of days) {
    let problems: unknown;
    try {
      problems = JSON.parse(readFileSync(join(dir, date, "problemas.json"), "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(problems)) continue;
    let summary: string | null = null;
    try {
      const line = readFileSync(join(dir, date, "informe.md"), "utf8")
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      summary = line ? line.replace(/[*_`]/g, "").slice(0, 300) : null;
    } catch {}
    return { date, problems: problems.length, summary };
  }
  return null;
}

/** gh pr list --json number,title,url,headRefName,statusCheckRollup → PRs de la IA (ramas ia/…). */
export function parseOpenPrs(raw: unknown): OpenPr[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => p && typeof p.headRefName === "string" && p.headRefName.startsWith("ia/") && typeof p.number === "number")
    .map((p) => {
      const checks: { conclusion?: string; state?: string; status?: string }[] = Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup : [];
      const states = checks.map((c) => String(c.conclusion || c.state || c.status || "").toUpperCase());
      const ci = states.some((x) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(x))
        ? "fallo"
        : states.length > 0 && states.every((x) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(x))
          ? "ok"
          : "pendiente";
      return { number: p.number, title: String(p.title ?? "").slice(0, 250), url: String(p.url ?? ""), ci };
    });
}
