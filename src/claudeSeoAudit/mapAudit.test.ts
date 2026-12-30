// src/claudeSeoAudit/mapAudit.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditUrls, classifyAuditFinding, mapAudit, previousKeys, type AuditData, type AuditFinding } from "./mapAudit";
import { buildContract, effectiveOperation, validateContract } from "../bridge/contract";
import { getCatalogEntry } from "../prioritization/catalog";

const base: AuditFinding = { severity: "Medium", effort: "Low", surface: "Codebase/CMS" };

test("enlace roto con URL: la IA lo arregla con broken-internal-link-fix", () => {
  const f = { ...base, title: "Dos enlaces internos a 404 en /organizar-boda-guia", description: "Enlazan a /blog/organizar-boda/elegir-fotografo-boda, que no existe." };
  const urls = auditUrls(f);
  assert.deepEqual(urls, ["https://miwebdeboda.com/organizar-boda-guia", "https://miwebdeboda.com/blog/organizar-boda/elegir-fotografo-boda"]);
  assert.equal(classifyAuditFinding(f, urls), "audit-broken-link");
});

test("la operación que propone el modelo manda si está en la lista", () => {
  const f = { ...base, title: "Título demasiado largo", operation: "meta-title-description", urls: ["https://miwebdeboda.com/precios"] };
  assert.equal(classifyAuditFinding(f, auditUrls(f)), "audit-meta");
  const raro = { ...base, title: "Algo", operation: "rm-rf", urls: ["https://miwebdeboda.com/precios"] };
  assert.equal(classifyAuditFinding(raro, auditUrls(raro)), "audit-code");
});

test("canonical, noindex, robots o redirecciones: propuesta, nunca un cambio directo", () => {
  const f = { ...base, title: "/profesionales/alta sin canonical", description: "Añadir canonical y revisar el title", urls: ["https://miwebdeboda.com/profesionales/alta"] };
  assert.equal(classifyAuditFinding(f, auditUrls(f)), "audit-code");
});

test("sin URL, una operación del catálogo queda en propuesta de la IA", () => {
  const f = { ...base, title: "Faltan textos alternativos en imágenes" };
  assert.equal(classifyAuditFinding(f, auditUrls(f)), "audit-code");
});

test("fuera del código o con datos por confirmar: manual; un cambio de código grande lo investiga la IA", () => {
  assert.equal(classifyAuditFinding({ ...base, title: "Perfil de Google Business", surface: "Off-Site Accounts" }, []), "audit-manual");
  assert.equal(classifyAuditFinding({ ...base, title: "El LCP de campo empeora", effort: "High" }, []), "audit-code");
  assert.equal(classifyAuditFinding({ ...base, title: "Añadir precio", description: "Precio TO CONFIRM" }, []), "audit-manual");
  // en rendimiento, lo «sin confirmar» lo mide la IA
  assert.equal(classifyAuditFinding({ ...base, title: "LCP", recommendation: "Qué elemento es el LCP está TO CONFIRM." }, [], "Performance (CWV)"), "audit-code");
});

test("Info y hallazgos sin título no son tareas", () => {
  assert.equal(classifyAuditFinding({ ...base, title: "Bien", severity: "Info" }, []), null);
  assert.equal(classifyAuditFinding({ ...base }, []), null);
});

test("solo URLs públicas de miwebdeboda.com", () => {
  const urls = auditUrls({ ...base, title: "x", urls: ["https://otra.com/blog/a", "https://miwebdeboda.com/ana-y-luis-2027", "https://miwebdeboda.com/precios/"] });
  assert.deepEqual(urls, ["https://miwebdeboda.com/precios"]);
});

test("clave estable: categoría + key del modelo (o el título)", () => {
  const data: AuditData = {
    meta: { audit_date: "2027-01-03" },
    categories: [{ name: "On-Page SEO", findings: [{ ...base, title: "Título largo en precios", key: "titulo-largo-precios" }, { ...base, title: "Otra cosa" }] }],
  };
  const out = mapAudit(data);
  assert.equal(out.length, 2);
  assert.equal(out[0].stableKeyInput, "on-page-seo:titulo-largo-precios");
  assert.equal(out[1].stableKeyInput, "on-page-seo:otra-cosa");
  assert.equal(out[0].source, "claudeSeoAudit");
  assert.deepEqual(previousKeys(data).map((k) => k.key), ["titulo-largo-precios", "otra-cosa"]);
});

test("los contratos salen válidos: PR sin fusión automática, y manual sin IA", () => {
  const data: AuditData = {
    meta: { audit_date: "2027-01-03" },
    categories: [
      { name: "Images", findings: [{ ...base, title: "Imagen sin alt", operation: "image-alt", urls: ["https://miwebdeboda.com/blog/organizar-boda/dia-antes-boda"] }] },
      { name: "AI Search Readiness", findings: [{ ...base, title: "Perfil de LinkedIn", surface: "Off-Site Accounts" }] },
    ],
  };
  const [auto, manual] = mapAudit(data);
  const contractOf = (f: (typeof auto)) => {
    const e = getCatalogEntry(f.findingType);
    return buildContract(
      { id: "x", stableKey: "a".repeat(64), findingType: f.findingType, title: f.title, detail: f.detail, page: (f.detail as { url?: string }).url ?? null, operation: e.operation, autonomy: e.autonomy, lane: e.lane, severity: e.severity },
      { now: new Date("2027-01-04T10:00:00Z"), changeId: "c" },
    );
  };
  const a = contractOf(auto);
  assert.equal(a.operation, "image-alt");
  assert.equal(a.publishPolicy, "pr-only");
  assert.deepEqual(validateContract(a), []);
  const m = contractOf(manual);
  assert.equal(effectiveOperation(m), "manual");
  assert.deepEqual(validateContract(m), []);
});
