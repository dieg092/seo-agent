// scripts/claude-seo-audit.ts
// `run`: auditoría semanal con claude-seo (LaunchAgent com.miwebdeboda.claude-seo-audit, domingo).
// No toca la base: el puente la ingiere en su siguiente pasada (ingestPendingAudit).
import { runAudit } from "../src/claudeSeoAudit/runner";

async function main(): Promise<number> {
  const r = await runAudit();
  console.log(`${new Date().toISOString()} auditoría claude-seo: ${r.note} (${r.dir})`);
  return r.ok ? 0 : 1;
}

main().then((c) => process.exit(c));
