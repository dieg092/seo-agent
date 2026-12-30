// src/claudeSeoAudit/mapAudit.ts
// Hallazgos de la auditoría semanal de claude-seo (audit-data.json) → Finding.
// Lógica pura. Decide qué hace la IA y qué es del fundador:
// - con operación del catálogo y URLs públicas: la IA hace el cambio y abre PR;
// - otro cambio de código: la IA investiga y deja una propuesta;
// - fuera del código o con datos sin confirmar: tarea manual (un cambio de código grande, la IA lo investiga).
import { isPrivateUrl } from "../privacy/sitePrivacy";
import type { Finding, FindingType } from "../prioritization/types";

export const SITE = "https://miwebdeboda.com";

export interface AuditFinding {
  title?: string;
  severity?: string;
  description?: string;
  recommendation?: string;
  effort?: string;
  surface?: string;
  verify_check?: string;
  /** Clave estable que pide el prompt (se reutiliza entre semanas para el mismo problema). */
  key?: string;
  urls?: unknown;
  operation?: unknown;
  /** Qué pasa, para alguien que no sabe de SEO. */
  plain?: string;
  /** Pasos fáciles, en orden. */
  steps?: unknown;
}

export interface AuditData {
  meta?: { audit_date?: string; domain?: string };
  categories?: { name?: string; findings?: AuditFinding[] }[];
}

/** Operaciones que el prompt puede proponer y su tipo de hallazgo. */
export const AUDIT_OPERATIONS: Readonly<Record<string, FindingType>> = {
  "meta-title-description": "audit-meta",
  "image-alt": "audit-image-alt",
  "jsonld-fix": "audit-jsonld",
  "broken-internal-link-fix": "audit-broken-link",
};

const UNCONFIRMED = /TO CONFIRM|POR CONFIRMAR|sin confirmar|\bconfirmar con\b/i;

function guessOperation(text: string): string | null {
  if (/\b(title|t[ií]tulos?|meta ?description|descripci[oó]n meta|metadescripci[oó]n)\b/i.test(text)) return "meta-title-description";
  if (/\balt\b|texto alternativo/i.test(text)) return "image-alt";
  if (/json-?ld|schema|datos estructurados|structured data/i.test(text)) return "jsonld-fix";
  if (/(enlace|link)s? (interno|internal)?.{0,20}(roto|broken|404)|404.{0,30}enlace/i.test(text)) return "broken-internal-link-fix";
  return null;
}

/** URLs públicas de miwebdeboda.com del hallazgo (las rutas «/blog/…» se completan con el dominio). */
export function auditUrls(f: AuditFinding): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const u = raw.trim().replace(/[),.;:»"'`]+$/, "");
    const full = u.startsWith("/") ? `${SITE}${u}` : u;
    try {
      const parsed = new URL(full);
      if (parsed.hostname !== "miwebdeboda.com") return;
      const clean = `${SITE}${parsed.pathname.replace(/(.)\/+$/, "$1")}`;
      if (!isPrivateUrl(clean)) out.add(clean);
    } catch {
      /* no es URL */
    }
  };
  if (Array.isArray(f.urls)) for (const u of f.urls) if (typeof u === "string") add(u);
  const text = [f.title, f.description, f.recommendation].filter(Boolean).join(" ");
  for (const m of text.matchAll(/https?:\/\/(?:www\.)?miwebdeboda\.com\/[^\s«»"'`<>]*/g)) add(m[0]);
  // Rutas sueltas («/sobre-nosotros», «/blog/x/y»): la clasificación de privacidad descarta las que no son públicas.
  for (const m of text.matchAll(/(?<![\w.:/])\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\/?(?![\w.])/g)) add(m[0]);
  return [...out].slice(0, 20);
}

export function slugKey(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/** Categorías donde «sin confirmar» es algo que se mide o se investiga en el código (lo hace la IA), no un dato del negocio. */
const TECH_CATEGORY = /performance|cwv|technical|t[eé]cnic|rendimiento|images?|im[aá]genes|security|seguridad|accessib|accesib|crawl|ai crawler|agentic/i;

export function classifyAuditFinding(f: AuditFinding, urls: string[], category = ""): FindingType | null {
  const severity = (f.severity ?? "").toLowerCase();
  if (severity === "info" || !f.title) return null;
  const text = [f.title, f.description, f.recommendation].filter(Boolean).join(" ");
  const inCode = (f.surface ?? "Codebase/CMS") === "Codebase/CMS";
  // al fundador solo lo que no es código o depende de datos sin confirmar; un cambio de código grande lo investiga la IA
  if (!inCode || (UNCONFIRMED.test(text) && !TECH_CATEGORY.test(category))) return "audit-manual";
  if ((f.effort ?? "").toLowerCase() === "high") return "audit-code";
  // El contrato prohíbe tocar canonical, noindex, robots y redirecciones: eso solo se propone.
  if (/canonical|noindex|robots|redirecci|redirect|hreflang/i.test(text)) return "audit-code";
  const op = typeof f.operation === "string" && AUDIT_OPERATIONS[f.operation] ? f.operation : guessOperation(text);
  if (op && urls.length > 0) return AUDIT_OPERATIONS[op];
  return "audit-code";
}

export function mapAudit(data: AuditData, engine: { source: "claudeSeoAudit" | "geoSeoAudit"; label: string } = { source: "claudeSeoAudit", label: "claude-seo" }): Finding[] {
  const keyPrefix = engine.source === "claudeSeoAudit" ? "" : "geo:";
  const auditDate = data.meta?.audit_date ?? "";
  const findings: Finding[] = [];
  for (const cat of data.categories ?? []) {
    const category = cat.name ?? "General";
    for (const f of cat.findings ?? []) {
      const urls = auditUrls(f);
      const findingType = classifyAuditFinding(f, urls, category);
      if (!findingType) continue;
      const key = slugKey(f.key || f.title || "");
      if (!key) continue;
      findings.push({
        source: engine.source,
        findingType,
        stableKeyInput: `${keyPrefix}${slugKey(category)}:${key}`,
        title: `Auditoría ${engine.label} · ${f.title}`.slice(0, 200),
        detail: {
          category,
          severity: f.severity ?? null,
          effort: f.effort ?? null,
          surface: f.surface ?? null,
          description: f.description ?? null,
          recommendation: f.recommendation ?? null,
          verify: f.verify_check ?? null,
          plain: typeof f.plain === "string" ? f.plain : null,
          steps: Array.isArray(f.steps) ? f.steps.filter((x): x is string => typeof x === "string").slice(0, 12) : null,
          ...(urls[0] ? { url: urls[0] } : {}),
          urls,
          auditDate,
        },
        sourceRefId: `${engine.source === "claudeSeoAudit" ? "claude-seo-audit" : "geo-seo-audit"}:${auditDate}`,
      });
    }
  }
  return findings;
}

/** Claves de la auditoría anterior, para que el modelo las reutilice si es el mismo problema. */
export function previousKeys(data: AuditData): { category: string; key: string; title: string }[] {
  const out: { category: string; key: string; title: string }[] = [];
  for (const cat of data.categories ?? [])
    for (const f of cat.findings ?? []) {
      const key = slugKey(f.key || f.title || "");
      if (key) out.push({ category: cat.name ?? "General", key, title: f.title ?? "" });
    }
  return out;
}
