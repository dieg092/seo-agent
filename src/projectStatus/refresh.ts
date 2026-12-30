// src/projectStatus/refresh.ts
// Lo llama el puente en cada pasada (:00/:30): guarda en una sola fila el estado que pinta el resumen de /admin/super.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { prisma } from "../db";
import { addPlainTask, listOpenTasks, markTaskDone } from "../bridge/orbitaCli";
import { planDelivery, readDeliveryState } from "./deliveryWatch";
import { buildSnapshot, latestReview, parseOpenPrs, type OpenPr } from "./buildSnapshot";
import { latestScorecard, toPanelLines } from "../metrics/scorecard";

const REVIEWS_DIR = process.env.WEEKLY_REVIEWS_DIR ?? join(homedir(), "Projects/production/miwebdeboda/tareas/revisiones");

const WEB_REPO = "dieg092/wedding-invite-2";

/** PRs abiertos de la IA en la web. Sin gh o sin red: lista vacía (el resto del estado sigue valiendo). */
function openAiPrs(): OpenPr[] {
  try {
    const out = execFileSync("gh", ["pr", "list", "-R", WEB_REPO, "--state", "open", "--limit", "50", "--json", "number,title,url,headRefName,statusCheckRollup"], { encoding: "utf8", timeout: 60_000 });
    return parseOpenPrs(JSON.parse(out));
  } catch (error) {
    console.error("estado del proyecto: no se pudieron leer los PR", String(error).slice(0, 200));
    return [];
  }
}

/** Abre o cierra las tareas de lo que frena los despliegues (CI de main, huella, despliegue fallido). */
async function watchDelivery(): Promise<boolean> {
  try {
    const actions = planDelivery(readDeliveryState(), await listOpenTasks());
    for (const a of actions) {
      if (a.kind === "add") await addPlainTask(a);
      else await markTaskDone(a.id);
      console.log(`  entregas: ${a.kind === "add" ? "abre" : "cierra"} «${a.title}»`);
    }
    return actions.length > 0;
  } catch (error) {
    console.error("vigilante de entregas:", String(error).slice(0, 300));
    return false;
  }
}

export async function refreshProjectStatus(): Promise<number> {
  await watchDelivery();
  const data = buildSnapshot(await listOpenTasks(), latestReview(REVIEWS_DIR), new Date(), openAiPrs());
  // Sin el scorecard el resto del estado sigue valiendo.
  data.scorecard = await latestScorecard()
    .then(toPanelLines)
    .catch((error) => (console.error("estado del proyecto: scorecard", String(error).slice(0, 200)), []));
  const json = JSON.parse(JSON.stringify(data));
  await prisma.projectStatusSnapshot.upsert({ where: { id: "global" }, create: { id: "global", data: json }, update: { data: json } });
  return data.items.length;
}
