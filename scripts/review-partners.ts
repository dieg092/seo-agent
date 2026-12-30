// scripts/review-partners.ts
// Revisión crítica de los socios pendientes antes de escribirles (src/partners/review.ts).
// Lee outreach.csv y la última puntuación (docs/growth/socios-*.md, de pnpm partners:score),
// abre cada página y decide escribir / calentar antes / no escribir, con borrador si toca.
// Escribe docs/growth/contacto-AAAA-MM-DD.md (solo local, está en .gitignore).
// Uso: pnpm partners:review [--domains=genbeta.com,tooltester.com] [--limit=5] [--all]
//   --all incluye los «quizá»; por defecto solo los «contactar».
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bareDomain } from "../src/metrics/sources";
import { parseCsv } from "../src/metrics/partners";
import { claudeRunner } from "../src/editorial/evaluator";
import { parseLessons } from "../src/partners/followup";
import {
  REVIEW_SYSTEM,
  buildReviewPrompt,
  checkReview,
  hardStop,
  isPersonType,
  pageSignals,
  parseScoresTable,
  renderReviews,
  reviewSchema,
  type PartnerContext,
  type Review,
  type ReviewedPartner,
} from "../src/partners/review";

const arg = (n: string) => process.argv.find((x) => x.startsWith(`--${n}=`))?.slice(n.length + 3);
const flag = (n: string) => process.argv.includes(`--${n}`);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";

async function main() {
  const growth = join(__dirname, "..", "docs", "growth");
  const csvPath = arg("csv") ?? join(__dirname, "..", "..", "wedding-invite-2", "docs", "geo", "outreach.csv");
  if (!existsSync(csvPath)) throw new Error(`no encuentro ${csvPath}`);
  const latest = readdirSync(growth).filter((f) => /^socios-\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().pop();
  if (!latest) throw new Error("no hay puntuación: ejecuta antes pnpm partners:score");
  const scores = parseScoresTable(readFileSync(join(growth, latest), "utf8"));
  const lessonsFile = join(growth, "socios-lecciones.md");
  const lessons = existsSync(lessonsFile) ? parseLessons(readFileSync(lessonsFile, "utf8")) : [];

  const only = new Set((arg("domains") ?? "").split(",").filter(Boolean).map(bareDomain));
  const allowed = flag("all") ? ["contactar", "quizá"] : ["contactar"];
  const rows = parseCsv(readFileSync(csvPath, "utf8")).filter((r) => {
    if (!r.dominio || !r.url) return false;
    const d = bareDomain(r.dominio);
    if (only.size) return only.has(d);
    return (r.estado || "pendiente") === "pendiente" && allowed.includes(scores.get(d)?.verdict ?? "");
  });
  const limit = Number(arg("limit") ?? 10);
  console.log(`${rows.length} páginas (puntuación de ${latest}); reviso ${Math.min(rows.length, limit)}.`);

  const items: ReviewedPartner[] = [];
  for (const r of rows.slice(0, limit)) {
    const domain = bareDomain(r.dominio);
    const sc = scores.get(domain);
    const ctx: PartnerContext = {
      domain,
      url: r.url,
      person: r.persona ?? "",
      contact: r.contacto ?? "",
      type: r.tipo_oportunidad ?? "",
      fit: r.pagina_encaje ?? "",
      reason: r.motivo_real ?? "",
      points: sc?.points ?? null,
      verdict: sc?.verdict ?? null,
      dr: sc?.dr ?? null,
      tranco: sc?.tranco ?? null,
    };
    try {
      const res = await fetch(r.url, { headers: { "user-agent": UA, "accept-language": "es-ES,es;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
      const signals = pageSignals(await res.text(), r.url, res.status);
      const stop = hardStop(ctx, signals);
      if (stop) {
        items.push({ ctx, signals, stop, review: null, warnings: [] });
        console.log(`- ${domain}: ${stop}`);
        continue;
      }
      const review = (await claudeRunner({ system: REVIEW_SYSTEM, user: buildReviewPrompt(ctx, signals, lessons), schema: reviewSchema })) as Review;
      const warnings = checkReview(review, signals, isPersonType(ctx.type, ctx.person));
      items.push({ ctx, signals, stop: null, review, warnings });
      console.log(`- ${domain}: ${review.verdict}${warnings.length ? ` (${warnings.length} avisos)` : ""}`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      items.push({ ctx, signals: null, stop: null, review: null, warnings: [], error });
      console.log(`- ${domain}: error ${error}`);
    }
  }
  const date = new Date().toISOString().slice(0, 10);
  const out = join(growth, `contacto-${date}.md`);
  writeFileSync(out, `${renderReviews(items, date)}\n`);
  console.log(`→ ${out}`);
}

main().catch((e) => {
  console.error("review-partners failed:", e instanceof Error ? e.message : e);
  process.exit(1);
});
