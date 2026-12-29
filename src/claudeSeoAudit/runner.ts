// src/claudeSeoAudit/runner.ts
// Auditoría semanal con el plugin claude-seo (/claude-seo:seo-audit).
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
const AUDIT_DIR = "miwebdeboda.com-audit";
const TIMEOUT_MS = 4 * 60 * 60 * 1000;
/** Menos hallazgos que esto es una auditoría rota: no se cierran las oportunidades de la anterior. */
export const MIN_FINDINGS = 3;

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

export const dataFile = (dir: string) => join(dir, AUDIT_DIR, "audit-data.json");

export function buildPrompt(outDir: string, hasPrevious: boolean): string {
  return [
    `Ejecuta la skill /claude-seo:seo-audit sobre https://miwebdeboda.com y guarda todo en ${join(outDir, AUDIT_DIR)}/ (es la carpeta {domain}-audit de la skill).`,
    "",
    "Es una ejecución desatendida y semanal del agente SEO:",
    "- No preguntes nada ni esperes respuesta. No generes PDF, HTML ni XLSX: basta con FULL-AUDIT-REPORT.md, ACTION-PLAN.md y audit-data.json validado.",
    "- No uses --autocomplete de keyword_discover.py (no hay permiso para mandar palabras a terceros).",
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
    `- "key": identificador corto en kebab-case del problema.${hasPrevious ? " Si es el mismo problema que uno de previous-keys.json (en esta carpeta), reutiliza su key exacta." : ""}`,
    '- "urls": las URLs públicas de miwebdeboda.com afectadas (completas, con https). Lista vacía si es de todo el sitio.',
    `- "operation": uno de ${Object.keys(AUDIT_OPERATIONS).map((o) => `"${o}"`).join(", ")} si el arreglo es solo eso en esas URLs; si no, null.`,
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

export async function runAudit(now = new Date()): Promise<{ dir: string; ok: boolean; note: string }> {
  const dir = join(AUDIT_ROOT, madridDate(now));
  mkdirSync(dir, { recursive: true });
  const previous = auditDirs().find((d) => d !== dir && existsSync(dataFile(d)));
  if (previous) writeFileSync(join(dir, "previous-keys.json"), JSON.stringify(previousKeys(JSON.parse(readFileSync(dataFile(previous), "utf8"))), null, 2));
  const prompt = buildPrompt(dir, !!previous);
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
  writeFileSync(join(dir, "claude.log"), log.join(""));
  const ok = code === 0 && existsSync(dataFile(dir));
  const note = ok ? "auditoría lista" : `claude salió con ${code}${existsSync(dataFile(dir)) ? "" : " y sin audit-data.json"}`;
  if (!ok) writeFileSync(join(dir, "ERROR"), note);
  return { dir, ok, note };
}

export type IngestOutcome =
  | { kind: "none" }
  | { kind: "failed"; dir: string; reason: string }
  | { kind: "ingested"; dir: string; findings: number; byType: Record<string, number> };

/** Siguiente auditoría sin procesar (marca .ingerida o .avisada al terminar). Solo lee ficheros. */
export function pendingAudit(root = AUDIT_ROOT): { dir: string; error: string | null } | null {
  const dir = auditDirs(root)[0];
  if (!dir || existsSync(join(dir, ".ingerida")) || existsSync(join(dir, ".avisada"))) return null;
  if (existsSync(join(dir, "ERROR"))) return { dir, error: readFileSync(join(dir, "ERROR"), "utf8") };
  if (!existsSync(dataFile(dir))) return null; // sigue en marcha
  return { dir, error: null };
}

export function parseAudit(dir: string): { data: AuditData; error: string | null } {
  try {
    const data = JSON.parse(readFileSync(dataFile(dir), "utf8")) as AuditData;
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
}): Promise<IngestOutcome> {
  const p = pendingAudit(deps.root);
  if (!p) return { kind: "none" };
  const reason = p.error ?? parseAudit(p.dir).error;
  if (reason) {
    await deps.alert("La auditoría semanal de claude-seo ha fallado", `${reason}. Carpeta: ${p.dir}. Las tareas de la semana anterior siguen abiertas.`);
    writeFileSync(join(p.dir, ".avisada"), new Date().toISOString());
    return { kind: "failed", dir: p.dir, reason };
  }
  const findings = mapAudit(parseAudit(p.dir).data);
  await deps.sync(findings);
  writeFileSync(join(p.dir, ".ingerida"), new Date().toISOString());
  const byType: Record<string, number> = {};
  for (const f of findings) byType[f.findingType] = (byType[f.findingType] ?? 0) + 1;
  return { kind: "ingested", dir: p.dir, findings: findings.length, byType };
}
