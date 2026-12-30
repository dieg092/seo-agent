// src/claudeSeoAudit/runner.ts
// Auditorías semanales: el plugin claude-seo (/claude-seo:seo-audit) y, después,
// geo-seo-claude (/geo-audit, visibilidad en buscadores de IA). Cada una es un AuditEngine.
// - runAudit(): lanza `claude -p` en el Mac (LaunchAgent del domingo). Solo
//   escribe ficheros en seo-audits/semanal/<fecha>/; no toca la base.
// - ingestPendingAudit(): la llama el puente a :00/:30 (Neon ya despierto):
//   pasa los hallazgos a Opportunity y el puente crea las tareas de Órbita.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mapAudit, previousKeys, AUDIT_OPERATIONS, type AuditData } from "./mapAudit";

export const WORKSPACE = join(homedir(), "Projects/production/miwebdeboda");
export const AUDIT_ROOT = join(WORKSPACE, "seo-audits/semanal");
const CLAUDE = process.env.CLAUDE_BIN ?? join(homedir(), "npm/bin/claude");
const TIMEOUT_MS = 4 * 60 * 60 * 1000;
/** Menos hallazgos que esto es una auditoría rota: no se cierran las oportunidades de la anterior. */
export const MIN_FINDINGS = 3;

export interface AuditEngine {
  source: "claudeSeoAudit" | "geoSeoAudit";
  /** Va en el título de las tareas («Auditoría <label> · …») y en los avisos. */
  label: string;
  /** Subcarpeta de la fecha donde la skill deja su informe y audit-data.json. */
  subdir: string;
  /** Sufijo de ERROR, marcas, previous-keys y log (vacío en claude-seo, por compatibilidad). */
  suffix: string;
  alertType: string;
}

export const CLAUDE_SEO: AuditEngine = {
  source: "claudeSeoAudit",
  label: "claude-seo",
  subdir: "miwebdeboda.com-audit",
  suffix: "",
  alertType: "claude-seo-audit-incomplete",
};

export const GEO: AuditEngine = {
  source: "geoSeoAudit",
  label: "GEO",
  subdir: "miwebdeboda.com-geo",
  suffix: "-geo",
  alertType: "geo-seo-audit-incomplete",
};

/** En este orden: la GEO lee los hallazgos de claude-seo para no repetirlos. */
export const ENGINES: readonly AuditEngine[] = [CLAUDE_SEO, GEO];

export const madridDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(d);

/** Carpetas de auditoría, de la más reciente a la más antigua. */
export function auditDirs(root = AUDIT_ROOT): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
    .sort()
    .reverse()
    .map((n) => join(root, n));
}

export const dataFile = (dir: string, engine: AuditEngine = CLAUDE_SEO) => join(dir, engine.subdir, "audit-data.json");

function intro(outDir: string, engine: AuditEngine): string[] {
  if (engine.source === "claudeSeoAudit")
    return [
      `Ejecuta la skill /claude-seo:seo-audit sobre https://miwebdeboda.com y guarda todo en ${join(outDir, engine.subdir)}/ (es la carpeta {domain}-audit de la skill).`,
      "",
      "Es una ejecución desatendida y semanal del agente SEO:",
      "- No preguntes nada ni esperes respuesta. No generes PDF, HTML ni XLSX: basta con FULL-AUDIT-REPORT.md, ACTION-PLAN.md y audit-data.json validado.",
      "- No uses --autocomplete de keyword_discover.py (no hay permiso para mandar palabras a terceros).",
    ];
  const out = join(outDir, engine.subdir);
  return [
    `Ejecuta la skill /geo-audit (geo-seo-claude) sobre https://miwebdeboda.com y guarda todo en ${out}/: GEO-AUDIT-REPORT.md y audit-data.json.`,
    "",
    "Es una ejecución desatendida y semanal del agente SEO:",
    "- No preguntes nada ni esperes respuesta. No generes PDF, propuestas comerciales ni nada de geo-prospect, geo-proposal o geo-report-pdf.",
    "- Céntrate en la visibilidad en buscadores de IA: citabilidad, crawlers de IA, llms.txt, menciones de marca, plataformas (ChatGPT, Perplexity, Google AI Overviews, Gemini, Copilot) y schema para IA.",
    `- Hoy ya ha pasado la auditoría de claude-seo (${join(outDir, CLAUDE_SEO.subdir, "audit-data.json")}, si existe): no repitas hallazgos que ya estén ahí.`,
    `- audit-data.json tiene esta forma: {"meta":{"audit_date":"AAAA-MM-DD","domain":"miwebdeboda.com"},"summary":{"geo_score":0-100},"categories":[{"name":"…","score":0-100,"findings":[{"title","severity":"Critical|High|Medium|Low|Info","description","recommendation","effort":"Low|Medium|High","surface":"Codebase/CMS|Off-Site Accounts|Hosting/DNS","verify_check"}]}]}.`,
  ];
}

export function buildPrompt(outDir: string, hasPrevious: boolean, engine: AuditEngine = CLAUDE_SEO): string {
  return [
    ...intro(outDir, engine),
    "- No toques ningún repositorio, no hagas git ni gh, y no escribas fuera de esa carpeta.",
    "- Nunca abras ni cites webs de boda de parejas (son privadas). Solo páginas públicas de miwebdeboda.com.",
    "- No inventes datos, precios ni cifras. Lo que no esté comprobado va como «TO CONFIRM».",
    "- Escribe en castellano de España. En textos públicos la marca es siempre «miwebdeboda.com».",
    "",
    "Decisiones ya tomadas por el fundador (no las propongas de nuevo):",
    "- Pinterest oficial: es.pinterest.com/miwebdeboda_com (pinterest.es/miwebdeboda no es suyo). Las bios ya enlazan a la web.",
    "- Moz Pro descartado. ai-train=yes es correcto.",
    "- Autoría del blog: Organization «Equipo de miwebdeboda.com», nunca Person.",
    "- Testimonios solo reales, de la encuesta post-boda.",
    "",
    "Además de lo que pide la skill, cada hallazgo de categories[].findings[] en audit-data.json lleva estos campos:",
    `- "key": identificador corto en kebab-case del problema.${hasPrevious ? ` Si es el mismo problema que uno de previous-keys${engine.suffix}.json (en ${outDir}), reutiliza su key exacta.` : ""}`,
    '- "urls": las URLs públicas de miwebdeboda.com afectadas (completas, con https). Lista vacía si es de todo el sitio.',
    `- "operation": uno de ${Object.keys(AUDIT_OPERATIONS).map((o) => `"${o}"`).join(", ")} si el arreglo es solo eso en esas URLs; si no, null.`,
    '- "plain": qué pasa explicado a alguien que no sabe nada de SEO ni de programación, en 2 o 3 frases cortas, sin siglas sin explicar (si dices LCP, di qué es) y diciendo por qué le importa al negocio.',
    '- "steps": la lista de pasos para arreglarlo, en orden, uno por acción, para un novato. Si lo hace una persona fuera del código (cuentas, perfiles, directorios), cada paso dice dónde entrar (URL completa), qué pulsar y qué escribir; si hay que elegir, elige tú y dilo. Si es un cambio de código, qué hay que cambiar y dónde, en palabras llanas. Nunca «revisar», «valorar» o «considerar» sin decir qué hacer.',
    "Usa severity \"Info\" para lo que está bien o no requiere acción.",
  ].join("\n");
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // El modelo no necesita ninguna credencial: fuera bases de datos y claves.
  for (const k of Object.keys(env)) if (/DATABASE|DIRECT_URL|SECRET|TOKEN|PASSWORD|_KEY$|^AWS_/i.test(k)) delete env[k];
  env.PATH = [join(homedir(), "npm/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", env.PATH ?? ""].join(":");
  return env;
}

export async function runAudit(now = new Date(), engine: AuditEngine = CLAUDE_SEO): Promise<{ dir: string; ok: boolean; note: string }> {
  const dir = join(AUDIT_ROOT, madridDate(now));
  mkdirSync(join(dir, engine.subdir), { recursive: true });
  const previous = auditDirs().find((d) => d !== dir && existsSync(dataFile(d, engine)));
  if (previous)
    writeFileSync(join(dir, `previous-keys${engine.suffix}.json`), JSON.stringify(previousKeys(JSON.parse(readFileSync(dataFile(previous, engine), "utf8"))), null, 2));
  const prompt = buildPrompt(dir, !!previous, engine);
  const log: string[] = [];
  const code = await new Promise<number>((resolve) => {
    const child = spawn(
      CLAUDE,
      ["-p", prompt, "--permission-mode", "bypassPermissions", "--disallowedTools", "Bash(git:*)", "Bash(gh:*)", "Bash(pnpm:*)", "Bash(npm:*)"],
      { cwd: WORKSPACE, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.stdout.on("data", (d) => log.push(String(d)));
    child.stderr.on("data", (d) => log.push(String(d)));
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve(c ?? 1);
    });
    child.on("error", (e) => {
      log.push(String(e));
      clearTimeout(timer);
      resolve(1);
    });
  });
  writeFileSync(join(dir, `claude${engine.suffix}.log`), log.join(""));
  const ok = code === 0 && existsSync(dataFile(dir, engine));
  const note = ok ? "auditoría lista" : `claude salió con ${code}${existsSync(dataFile(dir, engine)) ? "" : " y sin audit-data.json"}`;
  if (!ok) writeFileSync(join(dir, `ERROR${engine.suffix}`), note);
  return { dir, ok, note };
}

export type IngestOutcome =
  | { kind: "none" }
  | { kind: "failed"; dir: string; reason: string }
  | { kind: "ingested"; dir: string; findings: number; byType: Record<string, number> };

/** Siguiente auditoría sin procesar (marca .ingerida o .avisada al terminar). Solo lee ficheros. */
export function pendingAudit(root = AUDIT_ROOT, engine: AuditEngine = CLAUDE_SEO): { dir: string; error: string | null } | null {
  const dir = auditDirs(root)[0];
  const s = engine.suffix;
  if (!dir || existsSync(join(dir, `.ingerida${s}`)) || existsSync(join(dir, `.avisada${s}`))) return null;
  if (existsSync(join(dir, `ERROR${s}`))) return { dir, error: readFileSync(join(dir, `ERROR${s}`), "utf8") };
  if (!existsSync(dataFile(dir, engine))) return null; // sigue en marcha
  return { dir, error: null };
}

export function parseAudit(dir: string, engine: AuditEngine = CLAUDE_SEO): { data: AuditData; error: string | null } {
  try {
    const data = JSON.parse(readFileSync(dataFile(dir, engine), "utf8")) as AuditData;
    const n = (data.categories ?? []).reduce((s, c) => s + (c.findings?.length ?? 0), 0);
    if (n < MIN_FINDINGS) return { data, error: `audit-data.json solo trae ${n} hallazgos` };
    return { data, error: null };
  } catch (e) {
    return { data: {}, error: `audit-data.json ilegible: ${String(e).slice(0, 200)}` };
  }
}

export async function ingestPendingAudit(deps: {
  sync: (findings: ReturnType<typeof mapAudit>) => Promise<unknown>;
  alert: (subject: string, body: string) => Promise<unknown>;
  root?: string;
  engine?: AuditEngine;
}): Promise<IngestOutcome> {
  const engine = deps.engine ?? CLAUDE_SEO;
  const p = pendingAudit(deps.root, engine);
  if (!p) return { kind: "none" };
  const reason = p.error ?? parseAudit(p.dir, engine).error;
  if (reason) {
    await deps.alert(`La auditoría semanal ${engine.label} ha fallado`, `${reason}. Carpeta: ${p.dir}. Las tareas de la semana anterior siguen abiertas.`);
    writeFileSync(join(p.dir, `.avisada${engine.suffix}`), new Date().toISOString());
    return { kind: "failed", dir: p.dir, reason };
  }
  const findings = mapAudit(parseAudit(p.dir, engine).data, engine);
  await deps.sync(findings);
  writeFileSync(join(p.dir, `.ingerida${engine.suffix}`), new Date().toISOString());
  const byType: Record<string, number> = {};
  for (const f of findings) byType[f.findingType] = (byType[f.findingType] ?? 0) + 1;
  return { kind: "ingested", dir: p.dir, findings: findings.length, byType };
}
