// src/metrics/partners.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, renderPartners, scorePartner } from "./partners";

const NONE = { dr: null, openPageRank: null, trancoRank: null, ageDays: null };

test("parseCsv respeta comillas, comas y comillas escapadas", () => {
  const rows = parseCsv('dominio,motivo\nblog.es,"lista, corta ""top"""\r\notra.es,\n');
  assert.deepEqual(rows, [
    { dominio: "blog.es", motivo: 'lista, corta "top"' },
    { dominio: "otra.es", motivo: "" },
  ]);
});

test("un dominio con autoridad y relevancia alta sale «contactar»", () => {
  const s = scorePartner({ domain: "https://www.blog.es/", relevance: "alta" }, { dr: 45, openPageRank: 4.5, trancoRank: 500_000, ageDays: 3000 }, []);
  assert.equal(s.domain, "blog.es");
  assert.equal(s.verdict, "contactar");
});

test("un dominio de menos de 3 meses queda penalizado y avisado", () => {
  const s = scorePartner({ domain: "lensandvows.com", relevance: "media" }, { dr: 33, openPageRank: null, trancoRank: null, ageDays: 80 }, []);
  assert.ok(s.flags.includes("dominio de menos de 3 meses"));
  assert.equal(s.verdict, "descartar");
});

test("un competidor se descarta siempre", () => {
  const s = scorePartner({ domain: "bodas.net", relevance: "alta" }, { dr: 80, openPageRank: 6, trancoRank: 5000, ageDays: 9000 }, ["bodas.net"]);
  assert.equal(s.verdict, "descartar");
  assert.ok(s.flags.includes("competidor"));
});

test("renderPartners ordena por puntos y cita a Ahrefs", () => {
  const md = renderPartners([scorePartner({ domain: "b.es" }, NONE, []), scorePartner({ domain: "a.es", relevance: "alta" }, { ...NONE, dr: 30 }, [])], "2026-12-30");
  assert.match(md, /Domain Rating by Ahrefs/);
  assert.ok(md.indexOf("| a.es |") < md.indexOf("| b.es |"));
});
