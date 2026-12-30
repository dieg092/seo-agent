// src/metrics/sources.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bareDomain,
  fetchDomainCreated,
  fetchCruxP75,
  gradeRank,
  parseAhrefsDr,
  parseAlertsFeed,
  parseClarity,
  parseCruxHistory,
  parseCruxRecord,
  parseObservatory,
  parseOpenPageRank,
  parsePosthogFriction,
  parseRdapCreated,
  parseSerp,
  parseTranco,
  type HttpFetch,
} from "./sources";

test("bareDomain quita esquema, www, ruta y mayúsculas", () => {
  assert.equal(bareDomain("https://www.Zankyou.es/bodas?x=1"), "zankyou.es");
  assert.equal(bareDomain("lensandvows.com"), "lensandvows.com");
});

test("parseCruxRecord lee los p75 (CLS llega como texto)", () => {
  const body = {
    record: {
      metrics: {
        largest_contentful_paint: { percentiles: { p75: 2900 } },
        interaction_to_next_paint: { percentiles: { p75: 180 } },
        cumulative_layout_shift: { percentiles: { p75: "0.12" } },
      },
    },
  };
  assert.deepEqual(parseCruxRecord(body), { lcp: 2900, inp: 180, cls: 0.12 });
  assert.throws(() => parseCruxRecord({}));
});

test("fetchCruxP75 devuelve null si CrUX no tiene datos (404) y lanza en 403", async () => {
  const notFound: HttpFetch = async () => ({ status: 404, text: "{}" });
  assert.equal(await fetchCruxP75({ origin: "https://x.es" }, "k", notFound), null);
  const denied: HttpFetch = async () => ({ status: 403, text: '{"error":"PERMISSION_DENIED"}' });
  await assert.rejects(fetchCruxP75({ origin: "https://x.es" }, "k", denied), /HTTP 403/);
});

test("parseCruxHistory devuelve la serie de p75 con huecos como null", () => {
  const body = { record: { metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s: [2000, "NaN", 2600] } } } } };
  assert.deepEqual(parseCruxHistory(body), { lcp: [2000, null, 2600] });
});

test("parseAhrefsDr y parseOpenPageRank normalizan el dominio", () => {
  const dr = parseAhrefsDr({ domain_rating: { targets: [{ target: "https://www.bodas.net/", domain_rating: 71.2 }, { target: "x.es" }] } });
  assert.deepEqual([...dr], [["bodas.net", 71.2]]);
  const opr = parseOpenPageRank({ response: [{ domain: "bodas.net", page_rank_decimal: 5.6, status_code: 200 }, { domain: "nada.es", page_rank_decimal: 0, status_code: 404 }] });
  assert.deepEqual([...opr], [["bodas.net", 5.6]]);
});

test("parseRdapCreated toma el evento registration", () => {
  const d = parseRdapCreated({ events: [{ eventAction: "expiration", eventDate: "2027-10-10T00:00:00Z" }, { eventAction: "registration", eventDate: "2026-10-10T12:00:00Z" }] });
  assert.equal(d?.toISOString(), "2026-10-10T12:00:00.000Z");
  assert.equal(parseRdapCreated({}), null);
});

test("parseTranco devuelve el puesto más reciente", () => {
  assert.equal(parseTranco({ ranks: [{ date: "2026-12-28", rank: 900 }, { date: "2026-12-29", rank: 850 }] }), 850);
  assert.equal(parseTranco({ ranks: [] }), null);
});

test("parseObservatory y el orden de notas", () => {
  assert.deepEqual(parseObservatory({ grade: "B+", score: 80, tests_failed: 1, details_url: "https://d" }), { grade: "B+", score: 80, testsFailed: 1, detailsUrl: "https://d" });
  assert.throws(() => parseObservatory({ error: "invalid-hostname" }));
  assert.ok(gradeRank("B+") < gradeRank("A-"));
  assert.equal(gradeRank("Z"), -1);
});

test("parseClarity junta tráfico y fricción por URL", () => {
  const body = [
    { metricName: "Traffic", information: [{ totalSessionCount: "40", Url: "https://miwebdeboda.com/precios" }] },
    { metricName: "RageClickCount", information: [{ sessionsCount: "40", sessionsWithMetricPercentage: 7.5, Url: "https://miwebdeboda.com/precios" }] },
    { metricName: "DeadClickCount", information: [{ sessionsCount: "40", sessionsWithMetricPercentage: 2, Url: "https://miwebdeboda.com/precios" }] },
    { metricName: "ScrollDepth", information: [{ averageScrollDepth: 50, Url: "https://miwebdeboda.com/precios" }] },
  ];
  assert.deepEqual(parseClarity(body), [{ url: "https://miwebdeboda.com/precios", sessions: 40, rageClickPct: 7.5, deadClickPct: 2, quickBackPct: null }]);
  assert.throws(() => parseClarity({}));
});

test("parseSerp se queda con posición, URL y dominio", () => {
  const serp = parseSerp({ organic_results: [{ position: 1, link: "https://www.bodas.net/web" }, { position: 2, link: "javascript:x" }, { link: "https://x.es" }] });
  assert.deepEqual(serp, [{ position: 1, url: "https://www.bodas.net/web", domain: "bodas.net" }]);
  assert.deepEqual(parseSerp({}), []);
});

test("parseAlertsFeed saca la URL real de los enlaces de Google y descarta los de Google", () => {
  const xml = `<feed><link href="https://www.google.com/alerts/feeds/1/2" rel="self"/>
    <entry><link href="https://www.google.com/url?rct=j&amp;sa=t&amp;url=https://blog.es/bodas-2027&amp;ct=ga"/></entry>
    <entry><link href="https://www.google.com/url?url=https://blog.es/bodas-2027"/></entry>
    <entry><link href="https://otra.es/post"/></entry></feed>`;
  assert.deepEqual(parseAlertsFeed(xml), ["https://blog.es/bodas-2027", "https://otra.es/post"]);
});

test("parsePosthogFriction pasa a porcentaje de sesiones por ruta", () => {
  const rows = parsePosthogFriction({ columns: ["path", "sessions", "rage", "dead"], results: [["/precios", 40, 3, 8], [null, 10, 1, 1]] });
  assert.deepEqual(rows, [{ url: "https://miwebdeboda.com/precios", sessions: 40, rageClickPct: 7.5, deadClickPct: 20, quickBackPct: null }]);
  assert.throws(() => parsePosthogFriction({ columns: ["path"], results: [] }));
});

test("fetchDomainCreated reintenta los 429 y da null en 404", async () => {
  let calls = 0;
  const flaky: HttpFetch = async () => (++calls < 3 ? { status: 429, text: "" } : { status: 200, text: JSON.stringify({ events: [{ eventAction: "registration", eventDate: "2026-10-10T00:00:00Z" }] }) });
  assert.equal((await fetchDomainCreated("x.com", flaky, 0))?.toISOString(), "2026-10-10T00:00:00.000Z");
  assert.equal(calls, 3);
  assert.equal(await fetchDomainCreated("x.es", async () => ({ status: 404, text: "" }), 0), null);
});
