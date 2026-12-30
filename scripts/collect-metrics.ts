// scripts/collect-metrics.ts
// Métricas externas y scorecard → MetricSnapshot (src/metrics/collect.ts).
// Uso: pnpm collect:metrics [--force=weekly,monthly] [--only=crux,ahrefs]
// Sin la clave de una fuente, esa fuente se salta. Sale con 1 solo si alguna falla.
import { prisma } from "../src/db";
import { collectMetrics, type Cadence } from "../src/metrics/collect";
import { latestScorecard, renderScorecard } from "../src/metrics/scorecard";

const WORKFLOW = "metrics";

function arg(name: string): string[] | undefined {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3).split(",").filter(Boolean) : undefined;
}

async function main(): Promise<number> {
  let status = "ok";
  try {
    const outcomes = await collectMetrics({ force: arg("force") as Cadence[] | undefined, only: arg("only") });
    for (const o of outcomes) console.log(`${o.source}: ${o.status} (${o.rows} filas)${o.note ? ` · ${o.note}` : ""}`);
    if (process.argv.includes("--print")) console.log(`\n${renderScorecard(await latestScorecard())}`);
    if (outcomes.some((o) => o.status === "failed")) {
      status = "failed";
      return 1;
    }
    return 0;
  } catch (error) {
    status = "failed";
    console.error("collect-metrics failed:", error instanceof Error ? error.message : error);
    return 1;
  } finally {
    await prisma.workflowHeartbeat
      .upsert({
        where: { workflowName: WORKFLOW },
        create: { workflowName: WORKFLOW, lastStatus: status },
        update: { lastRunAt: new Date(), lastStatus: status },
      })
      .catch(() => {});
    await prisma.$disconnect();
  }
}

main().then((code) => process.exit(code));
