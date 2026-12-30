// src/projectStatus/deliveryWatch.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CI_TITLE, DEPLOY_TITLE, HUELLA_PREFIX, errorLines, planDelivery } from "./deliveryWatch";

const SHA = "fca73476f793d6f9b332761a52d90ccbf31a8ac8";
const ok = { conclusion: "success", url: "u", excerpt: "" };

test("CI de main en rojo: tarea de IA urgente una sola vez; en verde, se cierra", () => {
  const red = { mainCi: { conclusion: "failure", url: "https://github.com/x/actions/runs/1", sha: SHA, excerpt: "1 failed" }, deploy: ok };
  const a = planDelivery(red, []);
  assert.equal(a.length, 1);
  assert.equal(a[0]!.kind, "add");
  assert.ok(a[0]!.kind === "add" && a[0]!.aiPrompt?.includes("1 failed") && a[0]!.priority === "urgent");
  assert.deepEqual(planDelivery(red, [{ id: "t", title: CI_TITLE }]), []);
  assert.deepEqual(planDelivery({ mainCi: ok, deploy: ok }, [{ id: "t", title: CI_TITLE }]), [{ kind: "done", id: "t", title: CI_TITLE }]);
});

test("despliegue parado por la huella: tarea del fundador con el comando; al desplegar, se cierra", () => {
  const st = { mainCi: ok, deploy: { conclusion: "failure", url: "u", excerpt: `##[error]falta la huella de ${SHA}` } };
  const a = planDelivery(st, []);
  assert.equal(a.length, 1);
  assert.ok(a[0]!.kind === "add" && !a[0]!.aiPrompt && a[0]!.description.includes(`aprobar.sh huella ${SHA}`));
  const title = `${HUELLA_PREFIX}${SHA.slice(0, 7)} para desplegar`;
  assert.equal(a[0]!.title, title);
  assert.deepEqual(planDelivery({ mainCi: ok, deploy: ok }, [{ id: "h", title }]), [{ kind: "done", id: "h", title }]);
});

test("despliegue parado porque main está en rojo: no duplica la tarea de la CI", () => {
  const st = {
    mainCi: { conclusion: "failure", url: "u", sha: SHA, excerpt: "x" },
    deploy: { conclusion: "failure", url: "u", excerpt: "la CI de main no ha terminado en verde sobre ..." },
  };
  assert.deepEqual(planDelivery(st, [{ id: "c", title: CI_TITLE }]), []);
});

test("otro fallo del despliegue: tarea para revisarlo", () => {
  const a = planDelivery({ mainCi: ok, deploy: { conclusion: "failure", url: "u", excerpt: "smoke test 500" } }, []);
  assert.equal(a[0]!.title, DEPLOY_TITLE);
});

test("errorLines se queda con las líneas del error", () => {
  const log = "Build\tE2E\t2026-12-29T20:15:54.1138140Z   1 failed\nBuild\tE2E\t2026-12-29T20:15:54.1Z ##[error]Process completed with exit code 1.\nBuild\tE2E\t2026-12-29T20:15:50Z todo bien";
  assert.equal(errorLines(log), "1 failed");
});
