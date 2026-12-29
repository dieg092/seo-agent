// src/claudeSeoAudit/runner.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrompt, dataFile, ingestPendingAudit, pendingAudit } from "./runner";

const finding = (title: string) => ({ title, severity: "Medium", effort: "Low", surface: "Codebase/CMS" });

function audit(root: string, date: string, data: unknown) {
  const dir = join(root, date);
  mkdirSync(join(dir, "miwebdeboda.com-audit"), { recursive: true });
  writeFileSync(dataFile(dir), JSON.stringify(data));
  return dir;
}

test("ingiere la auditoría más reciente una sola vez", async () => {
  const root = mkdtempSync(join(tmpdir(), "audit-"));
  audit(root, "2027-01-03", { meta: { audit_date: "2027-01-03" }, categories: [{ name: "On-Page SEO", findings: [finding("a"), finding("b"), finding("c")] }] });
  const synced: number[] = [];
  const deps = { root, sync: async (f: unknown[]) => synced.push(f.length), alert: async () => assert.fail("no debe avisar") };
  const r = await ingestPendingAudit(deps);
  assert.equal(r.kind, "ingested");
  assert.deepEqual(synced, [3]);
  assert.equal((await ingestPendingAudit(deps)).kind, "none");
});

test("auditoría rota o con ERROR: avisa una vez y no cierra las oportunidades anteriores", async () => {
  const root = mkdtempSync(join(tmpdir(), "audit-"));
  audit(root, "2027-01-03", { categories: [{ name: "x", findings: [finding("a")] }] });
  const alerts: string[] = [];
  const deps = { root, sync: async () => assert.fail("no debe sincronizar"), alert: async (s: string) => alerts.push(s) };
  assert.equal((await ingestPendingAudit(deps)).kind, "failed");
  assert.equal((await ingestPendingAudit(deps)).kind, "none");
  assert.equal(alerts.length, 1);

  const dir = join(root, "2027-01-10");
  mkdirSync(dir);
  writeFileSync(join(dir, "ERROR"), "claude salió con 1");
  assert.equal(pendingAudit(root)?.error, "claude salió con 1");
});

test("sin audit-data.json todavía (en marcha): nada que hacer", () => {
  const root = mkdtempSync(join(tmpdir(), "audit-"));
  mkdirSync(join(root, "2027-01-03"));
  assert.equal(pendingAudit(root), null);
  assert.equal(existsSync(join(root, "2027-01-03", ".avisada")), false);
});

test("el prompt pide key, urls y operation, y prohíbe git y datos privados", () => {
  const p = buildPrompt("/tmp/x", true);
  for (const s of ['"key"', '"urls"', '"operation"', "previous-keys.json", "git", "privadas", "--autocomplete", "miwebdeboda.com"]) assert.ok(p.includes(s), s);
  assert.ok(!buildPrompt("/tmp/x", false).includes("previous-keys.json"));
});

test("la auditoría GEO va aparte: su carpeta, sus marcas y su fuente", async () => {
  const { GEO } = await import("./runner");
  const root = mkdtempSync(join(tmpdir(), "audit-"));
  const dir = audit(root, "2027-01-03", { meta: { audit_date: "2027-01-03" }, categories: [{ name: "x", findings: [finding("a"), finding("b"), finding("c")] }] });
  // claude-seo terminada, GEO aún en marcha: solo se ingiere la primera.
  assert.equal(pendingAudit(root, GEO), null);
  const synced: { source: string; title: string; key: string }[] = [];
  const sync = async (f: { source: string; title: string; stableKeyInput: string }[]) => synced.push(...f.map((x) => ({ source: x.source, title: x.title, key: x.stableKeyInput })));
  const alert = async () => assert.fail("no debe avisar");
  assert.equal((await ingestPendingAudit({ root, sync, alert })).kind, "ingested");

  mkdirSync(join(dir, GEO.subdir), { recursive: true });
  writeFileSync(dataFile(dir, GEO), JSON.stringify({ meta: { audit_date: "2027-01-03" }, categories: [{ name: "AI Citability", findings: [finding("d"), finding("e"), finding("f")] }] }));
  assert.equal((await ingestPendingAudit({ root, sync, alert, engine: GEO })).kind, "ingested");
  assert.equal((await ingestPendingAudit({ root, sync, alert, engine: GEO })).kind, "none");
  const geo = synced.filter((s) => s.source === "geoSeoAudit");
  assert.equal(geo.length, 3);
  assert.match(geo[0]!.title, /^Auditoría GEO · /);
  assert.match(geo[0]!.key, /^geo:/);
  assert.ok(existsSync(join(dir, ".ingerida-geo")));
});

test("el prompt GEO pide audit-data.json, evita lo comercial y no repite claude-seo", async () => {
  const { GEO } = await import("./runner");
  const p = buildPrompt("/tmp/x", true, GEO);
  for (const s of ["/geo-audit", "audit-data.json", "geo-proposal", "miwebdeboda.com-audit", "previous-keys-geo.json", "git", "privadas"]) assert.ok(p.includes(s), s);
});
