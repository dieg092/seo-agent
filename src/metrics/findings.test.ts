// src/metrics/findings.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorityFindings, cwvFindings, frictionFindings, mentionFindings, securityFindings, type Snap } from "./findings";
import { getCatalogEntry } from "../prioritization/catalog";
import { getHeuristic } from "../prioritization/heuristics";
import { getTier } from "../tier1/tierAssignment";
import { buildContract, renderDescription } from "../bridge/contract";
import { toPanelLines } from "./scorecard";

const T = new Date("2026-12-28T06:00:00Z");
const snap = (metric: string, subject: string, value: number | null, extra: Partial<Snap> = {}): Snap => ({ capturedAt: T, metric, subject, value, text: null, detail: null, ...extra });

test("cwvFindings: solo lo propio por encima de «bueno»; la toma más reciente manda", () => {
  const f = cwvFindings([
    snap("crux.lcp", "https://miwebdeboda.com", 3100),
    snap("crux.lcp", "https://miwebdeboda.com", 2000, { capturedAt: new Date("2026-12-01") }),
    snap("crux.inp", "https://miwebdeboda.com", 150),
    snap("crux.cls", "https://miwebdeboda.com/precios", 0.3),
    snap("crux.lcp", "bodas.net", 5000),
  ]);
  assert.deepEqual(f.map((x) => x.stableKeyInput).sort(), ["cwv-field-poor:cls:https://miwebdeboda.com/precios", "cwv-field-poor:lcp:https://miwebdeboda.com"]);
  assert.match(f.find((x) => x.stableKeyInput.includes("cls"))!.title, /malo/);
});

test("cwvFindings marca la regresión si el origen estaba bien hace 4 semanas", () => {
  const [f] = cwvFindings([
    snap("crux.lcp", "https://miwebdeboda.com", 2900),
    snap("crux-history.lcp", "https://miwebdeboda.com", 2900, { detail: { p75s: [2600, 2650, 2700, 2750, 2800, 2850, 2900, 2900] } }),
  ]);
  assert.equal((f.detail as { before?: number }).before, undefined);
  const [g] = cwvFindings([
    snap("crux.lcp", "https://miwebdeboda.com", 2900),
    snap("crux-history.lcp", "https://miwebdeboda.com", 2900, { detail: { p75s: [2100, 2200, 2300, 2400, 2450, 2700, 2800, 2900] } }),
  ]);
  assert.equal((g.detail as { before?: number }).before, 2400);
  assert.match((g.detail as { plain: string }).plain, /empeorado/);
});

test("securityFindings salta por debajo de A- y no con A", () => {
  assert.equal(securityFindings([snap("observatory.score", "miwebdeboda.com", 80, { text: "B+", detail: { testsFailed: 1 } })]).length, 1);
  assert.equal(securityFindings([snap("observatory.score", "miwebdeboda.com", 100, { text: "A" })]).length, 0);
});

test("authorityFindings: caída de 3 puntos entre tomas separadas ≥ 20 días", () => {
  const prev = snap("authority.ahrefs-dr", "miwebdeboda.com", 26, { capturedAt: new Date("2026-11-28") });
  assert.equal(authorityFindings([prev, snap("authority.ahrefs-dr", "miwebdeboda.com", 23)]).length, 1);
  assert.equal(authorityFindings([prev, snap("authority.ahrefs-dr", "miwebdeboda.com", 24)]).length, 0);
  assert.equal(authorityFindings([snap("authority.ahrefs-dr", "miwebdeboda.com", 26, { capturedAt: new Date("2026-12-20") }), snap("authority.ahrefs-dr", "miwebdeboda.com", 20)]).length, 0);
});

test("mentionFindings: menciones sin enlace de los últimos 90 días", () => {
  const f = mentionFindings(
    [
      snap("brand.mention", "https://blog.es/a", 0),
      snap("brand.mention", "https://blog.es/b", 1),
      snap("brand.mention", "https://blog.es/c", 0, { capturedAt: new Date("2026-08-01") }),
    ],
    T,
  );
  assert.deepEqual(f.map((x) => x.title), ["blog.es nombra miwebdeboda.com sin enlazarla"]);
});

test("frictionFindings: umbrales de sesiones, clics de rabia y clics muertos", () => {
  const f = frictionFindings([
    snap("ux.friction", "https://miwebdeboda.com/precios", 40, { detail: { rageClickPct: 6, deadClickPct: 1 } }),
    snap("ux.friction", "https://miwebdeboda.com/", 10, { detail: { rageClickPct: 50 } }),
    snap("ux.friction", "https://miwebdeboda.com/blog", 100, { detail: { rageClickPct: 1, deadClickPct: 16 } }),
    snap("ux.friction", "https://miwebdeboda.com/ok", 100, { detail: { rageClickPct: 1, deadClickPct: 3 } }),
  ]);
  assert.deepEqual(f.map((x) => (x.detail as { url: string }).url).sort(), ["https://miwebdeboda.com/blog", "https://miwebdeboda.com/precios"]);
});

test("los tipos nuevos están en el catálogo, las heurísticas y los tiers, y la tarea sale por secciones", () => {
  const all = [
    ...cwvFindings([snap("crux.lcp", "https://miwebdeboda.com", 3100)]),
    ...securityFindings([snap("observatory.score", "miwebdeboda.com", 80, { text: "B+" })]),
    ...mentionFindings([snap("brand.mention", "https://blog.es/a", 0)], T),
  ];
  for (const f of all) {
    const entry = getCatalogEntry(f.findingType);
    assert.ok(entry && getHeuristic(f.findingType) && getTier(f.findingType));
    const c = buildContract(
      { id: "x", stableKey: "a".repeat(64), findingType: f.findingType, title: f.title, detail: f.detail, page: null, operation: entry.operation, autonomy: entry.autonomy, lane: entry.lane, severity: entry.severity },
      { now: T, changeId: "c" },
    );
    const text = renderDescription(c);
    assert.match(text, /### Qué pasa\n[^\n]*[a-z]/);
    assert.match(text, /### Cómo sabes que ya está/);
  }
  assert.match(renderDescription(buildContract({ id: "x", stableKey: "a".repeat(64), findingType: "brand-mention-unlinked", title: "t", detail: all[2].detail, page: null, operation: "manual", autonomy: "A3", lane: "links", severity: "low" }, { now: T, changeId: "c" })), /Te toca a ti/);
});

test("toPanelLines formatea y sabe en qué métricas bajar es mejorar", () => {
  const lines = toPanelLines([
    { metric: "scorecard.funnel-pagos", label: "Pagos (28 d)", value: 3, previous: 1 },
    { metric: "scorecard.gsc-position", label: "Posición media", value: 30, previous: 41.9 },
    { metric: "scorecard.gsc-ctr", label: "CTR", value: 0.012, previous: null },
    { metric: "crux.lcp", label: "LCP", value: 3000, previous: 2500 },
  ]);
  assert.deepEqual(
    lines.map((l) => [l.value, l.previous, l.better]),
    [
      ["3", "1", true],
      ["30,00", "41,90", true],
      ["1,2 %", "—", null],
      ["3.000", "2.500", false],
    ],
  );
});
