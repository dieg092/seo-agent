// src/projectStatus/deliveryWatch.ts
// Vigila que lo fusionado llegue a producción. En cada pasada del puente mira la CI de main de la web y el último
// despliegue y, si algo lo frena, deja una tarea en Órbita (sale en el panel de /admin/super); cuando se arregla, la
// cierra. Sin esto, una CI de main en rojo o una huella sin firmar paraban los despliegues sin que nadie se enterase.
import { execFileSync } from "node:child_process";

export const WEB_REPO = "dieg092/wedding-invite-2";
export const DEPLOY_REPO = "dieg092/miwebdeboda-deploy";
const LABELS = ["revisión semanal"];
export const CI_TITLE = "Revisión semanal · La CI de main está en rojo y no se puede desplegar";
export const HUELLA_PREFIX = "Revisión semanal · Firmar la huella de ";
export const DEPLOY_TITLE = "Revisión semanal · El despliegue a producción ha fallado";

export interface RunInfo {
  conclusion: string;
  url: string;
  sha?: string;
  /** Líneas de error del job fallido. */
  excerpt: string;
}

export interface DeliveryState {
  mainCi: RunInfo | null;
  deploy: RunInfo | null;
}

export type DeliveryAction =
  | { kind: "add"; title: string; description: string; priority: string; labels: string[]; aiPrompt?: string }
  | { kind: "done"; id: string; title: string };

const HUELLA = /huella/i;

/** Misma forma que las demás tareas («### …»): Órbita la pinta por bloques. */
export function brief(who: string, what: string, goal: string, todo: string, check: string): string {
  return ["### Quién", who, "", "### Qué pasa", what, "", "### Para qué sirve", goal, "", "### Qué hay que hacer", todo, "", "### Cómo sabes que ya está", check].join("\n");
}

/** Qué tareas abrir o cerrar según el estado. Puro. `open` son las tareas abiertas de la actividad (id y título). */
export function planDelivery(state: DeliveryState, open: { id: string; title: string }[]): DeliveryAction[] {
  const actions: DeliveryAction[] = [];
  const has = (pred: (t: string) => boolean) => open.filter((t) => pred(t.title));
  const close = (pred: (t: string) => boolean) => has(pred).forEach((t) => actions.push({ kind: "done", id: t.id, title: t.title }));

  const ci = state.mainCi;
  if (ci?.conclusion === "failure") {
    if (!has((t) => t === CI_TITLE).length)
      actions.push({
        kind: "add",
        title: CI_TITLE,
        priority: "urgent",
        labels: LABELS,
        description: brief(
          "**Lo hace la IA** y abre un PR. Tú no tienes que hacer nada.",
          `Las comprobaciones automáticas de la web (la «CI») fallan en ${ci.sha?.slice(0, 7) ?? "el último cambio"}. Mientras fallen, no se puede publicar nada nuevo en miwebdeboda.com.`,
          "Que se pueda volver a publicar.",
          "La IA busca el error y lo corrige con el cambio más pequeño posible.",
          `La CI de main está en verde (esta tarea se cierra sola). Run: ${ci.url}. Lo que dice: ${ci.excerpt || "sin detalle"}`,
        ),
        aiPrompt: `La CI de main de wedding-invite-2 está en rojo (${ci.url}) y bloquea los despliegues. Encuentra el error, corrígelo con el cambio más pequeño posible (si es un test que se ha quedado viejo, arregla el test; si es el código, el código), compruébalo en local y guarda con un commit. Lo que dice la CI: ${ci.excerpt || "mira el log del run"}`,
      });
  } else if (ci?.conclusion === "success") close((t) => t === CI_TITLE);

  const d = state.deploy;
  if (d?.conclusion === "failure") {
    const sha = /\b[0-9a-f]{40}\b/.exec(d.excerpt)?.[0] ?? d.sha;
    if (HUELLA.test(d.excerpt) && sha) {
      const title = `${HUELLA_PREFIX}${sha.slice(0, 7)} para desplegar`;
      if (!has((t) => t === title).length)
        actions.push({
          kind: "add",
          title,
          priority: "high",
          labels: LABELS,
          description: brief(
            "**Te toca a ti.** Las huellas solo las firmas tú: es la llave que deja publicar cambios en ficheros delicados.",
            `Hay cambios listos para publicarse en miwebdeboda.com, pero tocan ficheros protegidos y esperan tu firma.`,
            "Que esos cambios lleguen a la web.",
            `1. Abre la app Terminal.
2. Pega esto y pulsa Enter: \`cd ~/Projects/infra/miwebdeboda-deploy && bash scripts/aprobar.sh huella ${sha}\`
3. Si te pide confirmar, escribe «s» y Enter.
4. Ya está: la publicación sale sola en unos minutos.`,
            `La tarea se cierra sola cuando la publicación termina bien (commit ${sha.slice(0, 7)}).`,
          ),
        });
      close((t) => t.startsWith(HUELLA_PREFIX) && t !== title);
    } else if (!(ci?.conclusion === "failure" && /CI de main/i.test(d.excerpt)) && !has((t) => t === DEPLOY_TITLE).length) {
      // si falla porque la CI de main está en rojo, ya hay tarea para eso
      actions.push({
        kind: "add",
        title: DEPLOY_TITLE,
        priority: "high",
        labels: LABELS,
        description: brief(
          "**Lo investiga la IA.** Tú no tienes que hacer nada.",
          "La última publicación de la web en producción ha fallado: los cambios nuevos no están en miwebdeboda.com.",
          "Que lo último que se ha hecho llegue a la web.",
          "La IA mira qué paso falló. Si es del código, lo arregla con un PR; si es de la plataforma (Vercel, red), lo explica en un comentario.",
          `La tarea se cierra sola cuando una publicación termina bien. Run: ${d.url}. Lo que dice: ${d.excerpt || "sin detalle"}`,
        ),
        aiPrompt: `El último despliegue a producción de miwebdeboda.com ha fallado (${d.url}). Lo que dice: ${d.excerpt || "mira el log del run con gh run view --log-failed"}. Si el fallo es del código de wedding-invite-2, corrígelo con el cambio más pequeño, compruébalo en local y guarda con un commit. Si es de la plataforma (red, Vercel, cuota), no cambies código: explica en el comentario final qué ha pasado y si basta con relanzarlo.`,
      });
    }
  } else if (d?.conclusion === "success") close((t) => t.startsWith(HUELLA_PREFIX) || t === DEPLOY_TITLE);
  return actions;
}

/** Líneas de error de un log de `gh run view --log-failed`, sin marcas de tiempo. */
export function errorLines(log: string, max = 1200): string {
  const lines = log
    .split("\n")
    .map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, "").replace(/^﻿?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, "").replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter((l) => /##\[error\]|\bFAIL\b|error TS\d+|✖|\b\d+ failed\b/i.test(l) && !/Process completed with exit code/.test(l));
  return [...new Set(lines)].slice(-6).join(" · ").slice(0, max);
}

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
}

function lastRun(repo: string, extra: string[]): RunInfo | null {
  const runs = JSON.parse(gh(["run", "list", "-R", repo, ...extra, "-L", "5", "--json", "databaseId,status,conclusion,url,headSha"])) as {
    databaseId: number; status: string; conclusion: string; url: string; headSha: string;
  }[];
  // la última que ha terminado (una en curso no dice nada todavía); las canceladas por la cola no cuentan
  const r = runs.find((x) => x.status === "completed" && x.conclusion !== "cancelled" && x.conclusion !== "skipped");
  if (!r) return null;
  let excerpt = "";
  if (r.conclusion === "failure") {
    try {
      excerpt = errorLines(gh(["run", "view", String(r.databaseId), "-R", repo, "--log-failed"]));
    } catch {}
  }
  return { conclusion: r.conclusion, url: r.url, sha: r.headSha, excerpt };
}

export function readDeliveryState(): DeliveryState {
  const safe = (f: () => RunInfo | null) => {
    try {
      return f();
    } catch (e) {
      console.error("vigilante de entregas:", String(e).slice(0, 200));
      return null;
    }
  };
  return {
    mainCi: safe(() => lastRun(WEB_REPO, ["-b", "main", "-w", "CI", "--event", "push"])),
    // el run del despliegue es del repo de despliegue: su headSha no es el de la web (el de la web va en el log)
    deploy: safe(() => {
      const r = lastRun(DEPLOY_REPO, ["-w", "deploy.yml"]);
      return r ? { ...r, sha: undefined } : null;
    }),
  };
}
