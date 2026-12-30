// scripts/score-partners.ts
// Puntúa los dominios de outreach.csv (y los que se pasen sueltos) para decidir a quién
// escribir. Escribe docs/growth/socios-AAAA-MM-DD.md (solo local, está en .gitignore).
// Uso: pnpm partners:score [--csv=ruta] [--domains=lensandvows.com,otro.es]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMERCIAL_COMPETITORS } from "../src/strategy/competitors";
import { metricsEnvFromProcess } from "../src/metrics/collect";
import { bareDomain, fetchAhrefsDr, fetchDomainCreated, fetchOpenPageRank, fetchTrancoRank } from "../src/metrics/sources";
import { parseCsv, renderPartners, scorePartner, type PartnerInput } from "../src/metrics/partners";

const arg = (n: string) => process.argv.find((x) => x.startsWith(`--${n}=`))?.slice(n.length + 3);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const csvPath = arg("csv") ?? join(__dirname, "..", "..", "wedding-invite-2", "docs", "geo", "outreach.csv");
  const inputs = new Map<string, PartnerInput>();
  if (existsSync(csvPath)) {
    for (const r of parseCsv(readFileSync(csvPath, "utf8"))) {
      if (!r.dominio) continue;
      const domain = bareDomain(r.dominio);
      inputs.set(domain, { domain, relevance: r.relevancia, type: r.tipo_oportunidad, status: r.estado });
    }
  } else console.warn(`No encuentro ${csvPath}; solo puntúo --domains.`);
  for (const d of (arg("domains") ?? "").split(",").filter(Boolean)) inputs.set(bareDomain(d), { domain: bareDomain(d) });
  const domains = [...inputs.keys()];
  if (!domains.length) throw new Error("no hay dominios que puntuar");

  const env = metricsEnvFromProcess();
  const dr = env.ahrefsKey ? await fetchAhrefsDr(domains, env.ahrefsKey).catch((e) => (console.warn(`Ahrefs: ${e.message}`), new Map<string, number>())) : new Map<string, number>();
  const opr = env.openPageRankKey ? await fetchOpenPageRank(domains, env.openPageRankKey).catch((e) => (console.warn(`Open PageRank: ${e.message}`), new Map<string, number>())) : new Map<string, number>();
  if (!env.ahrefsKey) console.warn("Sin AHREFS_API_KEY: puntuación sin DR.");
  if (!env.openPageRankKey) console.warn("Sin OPEN_PAGERANK_KEY: puntuación sin Open PageRank.");

  const scores = [];
  for (const d of domains) {
    const created = await fetchDomainCreated(d).catch(() => null);
    const tranco = await fetchTrancoRank(d).catch(() => null);
    scores.push(
      scorePartner(
        inputs.get(d)!,
        { dr: dr.get(d) ?? null, openPageRank: opr.get(d) ?? null, trancoRank: tranco, ageDays: created ? Math.floor((Date.now() - created.getTime()) / 86_400_000) : null },
        COMMERCIAL_COMPETITORS,
      ),
    );
    await sleep(1100); // Tranco y rdap.org: como mucho una petición por segundo.
  }
  const date = new Date().toISOString().slice(0, 10);
  const out = join(__dirname, "..", "docs", "growth", `socios-${date}.md`);
  writeFileSync(out, `${renderPartners(scores, date)}\n`);
  const counts = scores.reduce<Record<string, number>>((acc, s) => ((acc[s.verdict] = (acc[s.verdict] ?? 0) + 1), acc), {});
  console.log(`${scores.length} dominios → ${out}`, counts);
}

main().catch((e) => {
  console.error("score-partners failed:", e instanceof Error ? e.message : e);
  process.exit(1);
});
