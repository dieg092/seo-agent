// src/metrics/collect.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db";
import { cadencesFor, collectMetrics, metricsEnvFromProcess, publicSiteUrl } from "./collect";
import type { HttpFetch } from "./sources";

// Fecha de 1999 para no pisar datos reales: el test solo borra esas filas.
const NOW = new Date("1999-02-01T06:00:00Z"); // lunes y día 1
const cleanup = () => prisma.metricSnapshot.deleteMany({ where: { capturedAt: NOW } });

test("cadencesFor: diario siempre, semanal los lunes, mensual el día 1", () => {
  assert.deepEqual([...cadencesFor(new Date("2026-12-30T06:00:00Z"))], ["daily"]);
  assert.deepEqual([...cadencesFor(NOW)].sort(), ["daily", "monthly", "weekly"]);
  assert.deepEqual([...cadencesFor(new Date("2026-12-30T06:00:00Z"), ["monthly"])].sort(), ["daily", "monthly"]);
});

test("metricsEnvFromProcess: CrUX cae a la clave de PageSpeed y los feeds tienen que ser de Google Alerts", () => {
  const env = metricsEnvFromProcess({ PAGESPEED_API_KEY: "psi", GOOGLE_ALERTS_FEEDS: "https://www.google.com/alerts/feeds/1/2, https://malo.es/feed" });
  assert.equal(env.cruxKey, "psi");
  assert.deepEqual(env.alertsFeeds, ["https://www.google.com/alerts/feeds/1/2"]);
  assert.equal(metricsEnvFromProcess({ CRUX_API_KEY: "crux", PAGESPEED_API_KEY: "psi" }).cruxKey, "crux");
});

test("publicSiteUrl quita la query y descarta lo ajeno", () => {
  assert.equal(publicSiteUrl("https://www.miwebdeboda.com/precios?utm=x#a"), "https://miwebdeboda.com/precios");
  assert.equal(publicSiteUrl("https://otra.es/precios"), null);
  assert.equal(publicSiteUrl("no es url"), null);
});

test("collectMetrics: sin clave se salta, guarda las cifras y no guarda URLs ajenas de Clarity", async () => {
  await cleanup();
  const http: HttpFetch = async (url) => {
    if (url.includes("observatory")) return { status: 200, text: JSON.stringify({ grade: "B+", score: 80, tests_failed: 1 }) };
    if (url.includes("clarity.ms"))
      return {
        status: 200,
        text: JSON.stringify([
          { metricName: "Traffic", information: [{ totalSessionCount: "30", Url: "https://miwebdeboda.com/precios?x=1" }, { totalSessionCount: "30", Url: "https://otra.es/" }] },
        ]),
      };
    throw new Error(`petición inesperada ${url}`);
  };
  try {
    const out = await collectMetrics({ now: NOW, http, env: { clarityToken: "t" }, only: ["observatory", "clarity", "ahrefs"] });
    assert.deepEqual(
      out.map((o) => [o.source, o.status, o.rows]),
      [
        ["observatory", "ok", 1],
        ["ahrefs", "skipped", 0],
        ["clarity", "ok", 1],
      ],
    );
    const rows = await prisma.metricSnapshot.findMany({ where: { capturedAt: NOW }, orderBy: { metric: "asc" } });
    assert.deepEqual(
      rows.map((r) => [r.metric, r.subject, r.value, r.text]),
      [
        ["clarity.friction", "https://miwebdeboda.com/precios", 30, null],
        ["observatory.score", "miwebdeboda.com", 80, "B+"],
      ],
    );
  } finally {
    await cleanup();
  }
});

test("collectMetrics: un fallo de una fuente no para las demás", async () => {
  await cleanup();
  const http: HttpFetch = async (url) => (url.includes("observatory") ? { status: 500, text: "error" } : { status: 200, text: JSON.stringify({ ranks: [{ date: "1999-01-31", rank: 1234 }] }) });
  try {
    const out = await collectMetrics({ now: NOW, http, env: {}, only: ["observatory", "tranco"] });
    assert.equal(out.find((o) => o.source === "observatory")?.status, "failed");
    assert.equal(out.find((o) => o.source === "tranco")?.status, "ok");
  } finally {
    await cleanup();
  }
});
