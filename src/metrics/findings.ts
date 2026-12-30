// src/metrics/findings.ts
// Hallazgos a partir de MetricSnapshot (src/metrics/collect.ts). Lógica pura sobre
// las últimas tomas; computeMetricFindings las carga. Cada hallazgo trae el texto
// llano (plain/steps/verify) que el puente pinta en la tarea de Órbita.
import { prisma } from "../db";
import type { Finding } from "../prioritization/types";
import { CWV_GOOD, CWV_POOR, gradeRank, type CruxMetric } from "./sources";
import { SITE_DOMAIN, SITE_ORIGIN } from "./collect";

export interface Snap {
  capturedAt: Date;
  metric: string;
  subject: string;
  value: number | null;
  text: string | null;
  detail: unknown;
}

const DAY = 24 * 60 * 60 * 1000;

const CWV_NAME: Record<CruxMetric, string> = {
  lcp: "LCP (lo que tarda en verse lo principal)",
  inp: "INP (lo que tarda en responder al tocar)",
  cls: "CLS (saltos de la página al cargar)",
};
const CWV_FIX: Record<CruxMetric, string> = {
  lcp: "Dar prioridad a la imagen o el bloque grande de arriba (fetchPriority, tamaño correcto, sin carga diferida) y revisar fuentes y JS que bloquean el pintado.",
  inp: "Buscar el JS que bloquea al tocar (manejadores pesados, hidratación de componentes que no hacen falta arriba) y partirlo o retrasarlo.",
  cls: "Reservar el alto de imágenes, banners y avisos (cookies incluidos) antes de que carguen.",
};
const fmtCwv = (m: CruxMetric, v: number) => (m === "cls" ? v.toFixed(2) : `${Math.round(v)} ms`);

/** Últimas tomas por (métrica, sujeto). */
export function latestBy(snaps: Snap[]): Map<string, Snap> {
  const out = new Map<string, Snap>();
  for (const s of snaps) {
    const k = `${s.metric}|${s.subject}`;
    const cur = out.get(k);
    if (!cur || s.capturedAt > cur.capturedAt) out.set(k, s);
  }
  return out;
}

/** Core Web Vitals reales (CrUX, móvil, p75) peor que «bueno» en el origen o en una página propia. */
export function cwvFindings(snaps: Snap[]): Finding[] {
  const findings: Finding[] = [];
  const latest = latestBy(snaps.filter((s) => s.metric.startsWith("crux.")));
  const history = latestBy(snaps.filter((s) => s.metric.startsWith("crux-history.")));
  for (const s of latest.values()) {
    const m = s.metric.slice("crux.".length) as CruxMetric;
    if (!(m in CWV_GOOD) || s.value === null) continue;
    if (s.subject !== SITE_ORIGIN && !s.subject.startsWith(`${SITE_ORIGIN}/`)) continue;
    if (s.value <= CWV_GOOD[m]) continue;
    const isOrigin = s.subject === SITE_ORIGIN;
    const series = (history.get(`crux-history.${m}|${SITE_ORIGIN}`)?.detail as { p75s?: (number | null)[] } | undefined)?.p75s ?? [];
    const before = series.length >= 5 ? series[series.length - 5] : null;
    const regressed = isOrigin && before !== null && before <= CWV_GOOD[m];
    const level = s.value > CWV_POOR[m] ? "malo" : "mejorable";
    findings.push({
      source: "metrics",
      findingType: "cwv-field-poor",
      stableKeyInput: `cwv-field-poor:${m}:${s.subject}`,
      title: `${m.toUpperCase()} real en móvil ${level} en ${isOrigin ? "toda la web" : s.subject}: ${fmtCwv(m, s.value)} (bueno ≤ ${fmtCwv(m, CWV_GOOD[m])})`,
      detail: {
        url: isOrigin ? `${SITE_ORIGIN}/` : s.subject,
        metric: m,
        p75: s.value,
        good: CWV_GOOD[m],
        ...(regressed ? { before } : {}),
        plain: `Con usuarios reales en móvil (datos de Chrome, 28 días), el ${CWV_NAME[m]} está en ${fmtCwv(m, s.value)}; Google lo considera bueno por debajo de ${fmtCwv(m, CWV_GOOD[m])}.${regressed ? ` Hace unas semanas estaba bien (${fmtCwv(m, before!)}): algo reciente lo ha empeorado.` : ""} Afecta al posicionamiento y a cuánta gente se va antes de ver la página.`,
        steps: [
          regressed ? "Mirar qué se desplegó en las semanas en que empeoró y empezar por ahí." : "Medir la página con PageSpeed Insights para ver qué elemento causa el problema.",
          CWV_FIX[m],
          "Abrir un PR con el cambio y comprobar en PageSpeed (laboratorio) que mejora.",
        ],
        verify: "En 4 semanas, el p75 de CrUX baja del umbral y el hallazgo se cierra solo.",
      },
      sourceRefId: `crux:${s.capturedAt.toISOString().slice(0, 10)}`,
    });
  }
  return findings;
}

/** Cabeceras de seguridad por debajo de A- en el HTTP Observatory. */
export function securityFindings(snaps: Snap[]): Finding[] {
  const s = latestBy(snaps.filter((x) => x.metric === "observatory.score")).get(`observatory.score|${SITE_DOMAIN}`);
  if (!s?.text || gradeRank(s.text) < 0 || gradeRank(s.text) >= gradeRank("A-")) return [];
  const d = (s.detail ?? {}) as { testsFailed?: number; detailsUrl?: string };
  return [
    {
      source: "metrics",
      findingType: "security-headers-weak",
      stableKeyInput: "security-headers-weak:miwebdeboda.com",
      title: `Cabeceras de seguridad con nota ${s.text} (${d.testsFailed ?? "?"} pruebas suspensas en Mozilla Observatory)`,
      detail: {
        url: `${SITE_ORIGIN}/`,
        grade: s.text,
        score: s.value,
        testsFailed: d.testsFailed,
        plain: `La web saca un ${s.text} en las cabeceras de seguridad del navegador (CSP, HSTS, etc.). No es grave, pero una A da confianza técnica y protege a las parejas frente a inyecciones de código.`,
        steps: [
          `Abrir el informe (${d.detailsUrl ?? "developer.mozilla.org/en-US/observatory"}) y ver qué prueba falla.`,
          "Añadir o corregir esa cabecera en la configuración de Next.js (headers) sin romper scripts que ya se cargan (analítica, Stripe, mapas).",
          "Abrir un PR y comprobar en la vista previa que la web, el editor y el pago siguen funcionando.",
        ],
        verify: "El siguiente escaneo semanal da A- o más y el hallazgo se cierra solo.",
      },
      sourceRefId: `observatory:${s.capturedAt.toISOString().slice(0, 10)}`,
    },
  ];
}

/** El DR propio baja 3 puntos o más entre dos tomas mensuales: puede haberse perdido un enlace fuerte. */
export function authorityFindings(snaps: Snap[]): Finding[] {
  const own = snaps
    .filter((s) => s.metric === "authority.ahrefs-dr" && s.subject === SITE_DOMAIN && s.value !== null)
    .sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());
  if (own.length < 2) return [];
  const [now, prev] = own;
  if (now.capturedAt.getTime() - prev.capturedAt.getTime() < 20 * DAY || prev.value! - now.value! < 3) return [];
  return [
    {
      source: "metrics",
      findingType: "authority-dropped",
      stableKeyInput: `authority-dropped:${now.capturedAt.toISOString().slice(0, 7)}`,
      title: `Baja la autoridad del dominio: DR ${prev.value} → ${now.value} (Domain Rating by Ahrefs)`,
      detail: {
        before: prev.value,
        now: now.value,
        plain: `La fuerza de los enlaces que recibe miwebdeboda.com (DR de Ahrefs) ha bajado de ${prev.value} a ${now.value} en un mes. Suele pasar cuando una web importante quita su enlace.`,
        steps: [
          "Comparar los dominios que enlazan ahora (Bing Webmaster → Backlinks y Search Console → Enlaces) con los del mes pasado.",
          "Si falta una web con autoridad, escribirle para recuperar el enlace o pedir que lo corrija si cambió la URL.",
        ],
        verify: "El DR vuelve a subir en la próxima toma mensual.",
      },
      sourceRefId: `ahrefs:${now.capturedAt.toISOString().slice(0, 10)}`,
    },
  ];
}

/** Menciones de la marca de los últimos 90 días sin enlace a la web. */
export function mentionFindings(snaps: Snap[], now: Date): Finding[] {
  return snaps
    .filter((s) => s.metric === "brand.mention" && s.value === 0 && now.getTime() - s.capturedAt.getTime() <= 90 * DAY)
    .map((s) => {
      let host = s.subject;
      try {
        host = new URL(s.subject).hostname;
      } catch {
        /* queda la URL */
      }
      return {
        source: "metrics" as const,
        findingType: "brand-mention-unlinked" as const,
        stableKeyInput: `brand-mention-unlinked:${s.subject}`,
        title: `${host} nombra miwebdeboda.com sin enlazarla`,
        detail: {
          target: s.subject,
          plain: `Esta página habla de miwebdeboda.com pero no pone un enlace a la web. Un enlace desde ahí ayuda a Google y trae visitas; pedirlo cuesta un correo.`,
          steps: [
            "Abrir la página y comprobar que de verdad nos nombra (y en qué tono).",
            "Buscar el contacto de quien la escribe (página de contacto, autor o redes).",
            "Escribirle agradeciendo la mención y pidiendo el enlace a https://miwebdeboda.com (o a la página concreta de la que habla).",
            "Si contesta que sí, cerrar la tarea; si no contesta en dos semanas, cerrarla también.",
          ],
          verify: "La página enlaza a miwebdeboda.com.",
        },
        sourceRefId: `google-alerts:${s.capturedAt.toISOString().slice(0, 10)}`,
      };
    });
}

/** PostHog (o Clarity): páginas públicas con muchas sesiones con clics de rabia o clics muertos. */
export const FRICTION_MIN_SESSIONS = 20;
export const RAGE_PCT = 5;
export const DEAD_PCT = 15;

export function frictionFindings(snaps: Snap[]): Finding[] {
  const findings: Finding[] = [];
  for (const s of latestBy(snaps.filter((x) => x.metric === "ux.friction")).values()) {
    if ((s.value ?? 0) < FRICTION_MIN_SESSIONS) continue;
    const d = (s.detail ?? {}) as { rageClickPct?: number | null; deadClickPct?: number | null };
    const rage = d.rageClickPct ?? 0;
    const dead = d.deadClickPct ?? 0;
    if (rage < RAGE_PCT && dead < DEAD_PCT) continue;
    findings.push({
      source: "metrics",
      findingType: "ux-friction",
      stableKeyInput: `ux-friction:${s.subject}`,
      title: `Fricción en ${s.subject}: ${rage.toFixed(1)} % de sesiones con clics de rabia y ${dead.toFixed(1)} % con clics muertos`,
      detail: {
        url: s.subject,
        sessions: s.value,
        rageClickPct: rage,
        deadClickPct: dead,
        plain: `En la analítica de comportamiento, muchas visitas de esta página hacen clics repetidos con prisa (algo no responde) o pulsan cosas que no hacen nada. Es gente que quería avanzar y no pudo.`,
        steps: [
          "Abrir PostHog → Product analytics → eventos $rageclick y $dead_click de esta ruta (o su mapa de calor en la Toolbar) y ver qué elemento pulsan.",
          "Apuntar qué elemento pulsan y qué esperaban que pasara.",
          "Proponer el arreglo (hacerlo clicable, quitar lo que parece botón y no lo es, o arreglar lo que falla).",
        ],
        verify: "En la semana siguiente al arreglo, el porcentaje baja de los umbrales y el hallazgo se cierra solo.",
      },
      sourceRefId: `ux:${s.capturedAt.toISOString().slice(0, 10)}`,
    });
  }
  return findings;
}

export function metricFindings(snaps: Snap[], now: Date): Finding[] {
  return [...cwvFindings(snaps), ...securityFindings(snaps), ...authorityFindings(snaps), ...mentionFindings(snaps, now), ...frictionFindings(snaps)];
}

/** Carga las tomas que usan los detectores (90 días; el DR, 120) y devuelve los hallazgos. */
export async function computeMetricFindings(now: Date = new Date()): Promise<Finding[]> {
  const snaps = await prisma.metricSnapshot.findMany({
    where: {
      capturedAt: { gte: new Date(now.getTime() - 120 * DAY) },
      metric: { in: ["crux.lcp", "crux.inp", "crux.cls", "crux-history.lcp", "crux-history.inp", "crux-history.cls", "observatory.score", "authority.ahrefs-dr", "brand.mention", "ux.friction"] },
    },
    select: { capturedAt: true, metric: true, subject: true, value: true, text: true, detail: true },
  });
  // Fricción y CrUX: solo cuenta la toma de los últimos 14 días (si una fuente deja de correr, su hallazgo se cierra).
  const fresh = snaps.filter((s) => !/^(crux|crux-history|ux)\./.test(s.metric) || now.getTime() - s.capturedAt.getTime() <= 14 * DAY);
  return metricFindings(fresh, now);
}
