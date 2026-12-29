// src/projectStatus/refresh.ts
// Lo llama el puente en cada pasada (:00/:30): guarda en una sola fila el estado que pinta el resumen de /admin/super.
import { homedir } from "node:os";
import { join } from "node:path";
import { prisma } from "../db";
import { listOpenTasks } from "../bridge/orbitaCli";
import { buildSnapshot, latestReview } from "./buildSnapshot";

const REVIEWS_DIR = process.env.WEEKLY_REVIEWS_DIR ?? join(homedir(), "Projects/production/miwebdeboda/tareas/revisiones");

export async function refreshProjectStatus(): Promise<number> {
  const data = buildSnapshot(await listOpenTasks(), latestReview(REVIEWS_DIR));
  const json = JSON.parse(JSON.stringify(data));
  await prisma.projectStatusSnapshot.upsert({ where: { id: "global" }, create: { id: "global", data: json }, update: { data: json } });
  return data.items.length;
}
