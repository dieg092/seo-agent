// scripts/claude-seo-audit.ts
// `run`: auditorías semanales (LaunchAgent com.miwebdeboda.claude-seo-audit, domingo): primero
// claude-seo y después GEO (geo-seo-claude). No tocan la base: el puente las ingiere (ingestPendingAudit).
import { ENGINES, runAudit } from "../src/claudeSeoAudit/runner";

async function main(): Promise<number> {
  const now = new Date();
  let failed = 0;
  for (const engine of ENGINES) {
    const r = await runAudit(now, engine);
    console.log(`${new Date().toISOString()} auditoría ${engine.label}: ${r.note} (${r.dir})`);
    if (!r.ok) failed++;
  }
  return failed ? 1 : 0;
}

main().then((c) => process.exit(c));
