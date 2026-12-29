// src/projectStatus/buildSnapshot.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshot, classifyTask, latestReview, type ListedTask } from "./buildSnapshot";

const task = (over: Partial<ListedTask>): ListedTask => ({
  id: "t1",
  title: "Revisión semanal · Algo roto",
  status: "todo",
  priority: "medium",
  executor: "ai",
  labels: ["revisión semanal"],
  blocked_reason: null,
  ...over,
});

test("clasifica quién tiene que actuar", () => {
  assert.equal(classifyTask(task({ executor: "manual" })), "fundador");
  assert.equal(classifyTask(task({ labels: ["revisión semanal", "propuesta"] })), "aprobar");
  assert.equal(classifyTask(task({ status: "blocked", labels: ["propuesta"] })), "bloqueada");
  assert.equal(classifyTask(task({ labels: ["aprobada sola"] })), "ia");
  assert.equal(classifyTask(task({ status: "in_progress" })), "ia");
});

test("solo entran las tareas de la revisión y de la auditoría, con título limpio y enlace a Órbita", () => {
  const s = buildSnapshot(
    [
      task({ id: "a", executor: "manual", priority: "high", title: "Revisión semanal · Reactivar Ads" }),
      task({ id: "b", title: "SEO: Auditoría claude-seo · CSP con unsafe-inline", labels: ["seo"], executor: "manual" }),
      task({ id: "c", title: "Otra tarea cualquiera", labels: [] }),
      task({ id: "d", labels: ["revisión semanal", "propuesta"], priority: "low" }),
    ],
    { date: "2026-12-29", problems: 10, summary: "La web funciona." },
    new Date("2026-12-29T15:00:00Z"),
  );
  assert.deepEqual(s.items.map((i) => i.id), ["a", "b", "d"]);
  assert.equal(s.items[0]!.title, "Reactivar Ads");
  assert.equal(s.items[1]!.title, "CSP con unsafe-inline");
  assert.equal(s.items[1]!.origin, "auditoria");
  assert.equal(s.items[2]!.kind, "aprobar");
  assert.match(s.items[0]!.url, /\/tareas\/a$/);
  assert.equal(s.generatedAt, "2026-12-29T15:00:00.000Z");
});

test("ordena: primero lo del fundador y, dentro, por prioridad", () => {
  const s = buildSnapshot(
    [
      task({ id: "ia", labels: ["revisión semanal", "aprobada sola"], priority: "urgent" }),
      task({ id: "f-low", executor: "manual", priority: "low" }),
      task({ id: "f-high", executor: "manual", priority: "high" }),
      task({ id: "ap", labels: ["revisión semanal", "propuesta"], priority: "high" }),
    ],
    null,
  );
  assert.deepEqual(s.items.map((i) => i.id), ["f-high", "f-low", "ap", "ia"]);
});

test("latestReview lee la última revisión terminada y su primera línea", () => {
  const dir = mkdtempSync(join(tmpdir(), "rev-"));
  mkdirSync(join(dir, "2026-12-22"));
  writeFileSync(join(dir, "2026-12-22", "problemas.json"), "[]");
  mkdirSync(join(dir, "2026-12-29"));
  writeFileSync(join(dir, "2026-12-29", "problemas.json"), JSON.stringify([{ clave: "x" }, { clave: "y" }]));
  writeFileSync(join(dir, "2026-12-29", "informe.md"), "# Revisión\n\nLa web **funciona**. Hay 2 problemas.\n");
  mkdirSync(join(dir, "2027-01-05")); // en marcha: aún sin problemas.json
  assert.deepEqual(latestReview(dir), { date: "2026-12-29", problems: 2, summary: "La web funciona. Hay 2 problemas." });
  assert.equal(latestReview(join(dir, "no-existe")), null);
});

test("parseTaskList lee la lista de varias líneas de Órbita", async () => {
  const { parseTaskList } = await import("../bridge/orbitaCli");
  const out = 'aviso suelto\n[\n  {\n    "id": "x",\n    "title": "t",\n    "status": "todo",\n    "priority": "low",\n    "executor": "ai",\n    "labels": [],\n    "blocked_reason": null\n  }\n]\n';
  assert.equal(parseTaskList(out)[0]!.id, "x");
  assert.throws(() => parseTaskList("nada"));
});

test("los PR de la IA entran como «pr» con su estado de CI; los demás PR no", async () => {
  const { parseOpenPrs } = await import("./buildSnapshot");
  const prs = parseOpenPrs([
    { number: 7, title: "arregla x", url: "https://github.com/dieg092/wedding-invite-2/pull/7", headRefName: "ia/miwebdeboda-com-t-1234abcd", statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }] },
    { number: 8, title: "rompe y", url: "https://github.com/dieg092/wedding-invite-2/pull/8", headRefName: "ia/miwebdeboda-com-t-5678abcd", statusCheckRollup: [{ conclusion: "FAILURE" }] },
    { number: 9, title: "en marcha", url: "https://github.com/dieg092/wedding-invite-2/pull/9", headRefName: "ia/x", statusCheckRollup: [{ status: "IN_PROGRESS" }] },
    { number: 10, title: "mío", url: "https://github.com/dieg092/wedding-invite-2/pull/10", headRefName: "estado-proyecto", statusCheckRollup: [] },
  ]);
  assert.deepEqual(prs.map((p) => `${p.number}:${p.ci}`), ["7:ok", "8:fallo", "9:pendiente"]);
  const s = buildSnapshot([task({ id: "f", executor: "manual" })], null, new Date(), prs);
  assert.deepEqual(s.items.map((i) => i.kind), ["fundador", "pr", "pr", "pr"]);
  assert.equal(s.items[1]!.title, "#7 arregla x");
});

test("las tareas de la auditoría GEO entran como auditoría y conservan «GEO ·»", () => {
  const s = buildSnapshot([task({ id: "g", title: "SEO: Auditoría GEO · Falta llms-full.txt", labels: ["seo"] })], null);
  assert.equal(s.items[0]!.origin, "auditoria");
  assert.equal(s.items[0]!.title, "GEO · Falta llms-full.txt");
});
