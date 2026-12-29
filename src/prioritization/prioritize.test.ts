import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { computeCurrentFindings, syncOpportunities } from "./prioritize";

// resetAuditTables() below unscopedly deletes Opportunity (real, currently-open
// production findings) many times throughout this file, with no restore of its own —
// it treats Opportunity like the audit-result tables (cheap to regenerate by rerunning
// audits), but Opportunity also carries real status/history (open/resolved/reopened)
// synced over time. Back it up once before any test runs and restore it once after all
// tests finish, so the many resetAuditTables() calls in between are free to operate on
// an already-safely-backed-up table without permanently destroying real data.
let opportunityBackup: Awaited<ReturnType<typeof prisma.opportunity.findMany>> = [];

before(async () => {
  opportunityBackup = await prisma.opportunity.findMany({});
});

after(async () => {
  await prisma.opportunity.deleteMany({});
  if (opportunityBackup.length > 0) {
    await prisma.opportunity.createMany({ data: opportunityBackup as Prisma.OpportunityCreateManyInput[] });
  }
});

async function resetAuditTables() {
  await prisma.opportunity.deleteMany({});
  await prisma.sitemapAuditResult.deleteMany({});
  await prisma.robotsAuditResult.deleteMany({});
  await prisma.structuredDataAuditResult.deleteMany({});
  await prisma.performanceAuditResult.deleteMany({});
}

// Since computeCurrentFindings({ annexB: false }) now also reads real LinkSuggestion/
// SearchConsoleSnapshot rows unconditionally (Task 8), every test below
// that counts opportunities/findings WITHOUT filtering by source must
// isolate those two tables too — resetAuditTables() only ever cleared the
// 4 audit-result tables + Opportunity, which was correct before Task 8 but
// now leaves 140+ unrelated real findings bleeding into these assertions.
test("computeCurrentFindings + syncOpportunities creates an Opportunity from a real robots finding", async () => {
  await withEmptyLinkSuggestions(() =>
    withEmptySearchConsoleSnapshots(async () => {
      await resetAuditTables();

      await prisma.robotsAuditResult.create({
        data: { isValid: false, errors: ["robots.txt contiene 'Disallow: /' — bloquearía la indexación de todo el sitio"] },
      });

      const findings = await computeCurrentFindings({ annexB: false });
      const result = await syncOpportunities(findings);

      assert.equal(result.created, 1);
      const opportunities = await prisma.opportunity.findMany({ where: { status: "open" } });
      assert.equal(opportunities.length, 1);
      assert.equal(opportunities[0].findingType, "robots-blocks-all");
      assert.equal(opportunities[0].impactScore, 10);
      // §12.2: critical (10) × value 1 × observed (1) × urgency 3 / (effort 1 × A1 1).
      assert.equal(opportunities[0].priorityScore, 30);
      // Crítico: se abre con 1 evaluación y va al carril urgente.
      assert.equal(opportunities[0].state, "open");
      assert.equal(opportunities[0].lane, "urgent");

      await resetAuditTables();
    })
  );
});

test("running syncOpportunities twice with the same findings does not duplicate", async () => {
  await withEmptyLinkSuggestions(() =>
    withEmptySearchConsoleSnapshots(async () => {
      await resetAuditTables();

      await prisma.robotsAuditResult.create({
        data: { isValid: false, errors: ["robots.txt no declara ninguna directiva Sitemap:"] },
      });

      const findings1 = await computeCurrentFindings({ annexB: false });
      await syncOpportunities(findings1);
      const findings2 = await computeCurrentFindings({ annexB: false });
      const result2 = await syncOpportunities(findings2);

      assert.equal(result2.created, 0);
      assert.equal(result2.updated, 1);
      const opportunities = await prisma.opportunity.findMany({});
      assert.equal(opportunities.length, 1);

      await resetAuditTables();
    })
  );
});

test("an Opportunity is auto-resolved when its finding disappears, then reopened if it reappears", async () => {
  await withEmptyLinkSuggestions(() =>
    withEmptySearchConsoleSnapshots(async () => {
      await resetAuditTables();

      await prisma.robotsAuditResult.create({
        data: { isValid: false, errors: ["robots.txt no declara ninguna directiva Sitemap:"] },
      });
      await syncOpportunities(await computeCurrentFindings({ annexB: false }));

      // Second run: robots.txt is now fixed, no errors.
      await prisma.robotsAuditResult.create({ data: { isValid: true, errors: [] } });
      const resultResolved = await syncOpportunities(await computeCurrentFindings({ annexB: false }));

      assert.equal(resultResolved.resolved, 1);
      let opportunity = await prisma.opportunity.findFirstOrThrow({});
      assert.equal(opportunity.status, "resolved");
      assert.ok(opportunity.resolvedAt);

      // Third run: the same problem comes back.
      await prisma.robotsAuditResult.create({
        data: { isValid: false, errors: ["robots.txt no declara ninguna directiva Sitemap:"] },
      });
      const resultReopened = await syncOpportunities(await computeCurrentFindings({ annexB: false }));

      assert.equal(resultReopened.reopened, 1);
      opportunity = await prisma.opportunity.findFirstOrThrow({});
      assert.equal(opportunity.status, "open");
      assert.equal(opportunity.resolvedAt, null);

      await resetAuditTables();
    })
  );
});

test("computeCurrentFindings only reads the most recent structuredData batch, not older runs", async () => {
  await resetAuditTables();

  const olderRunAt = new Date(Date.now() - 60_000);
  await prisma.structuredDataAuditResult.create({
    data: { url: "https://example.com/old", schemaType: "none", isValid: false, errors: ["stale"], runAt: olderRunAt },
  });

  const newerRunAt = new Date();
  await prisma.structuredDataAuditResult.create({
    data: { url: "https://example.com/new", schemaType: "none", isValid: false, errors: ["fresh"], runAt: newerRunAt },
  });

  const findings = await computeCurrentFindings({ annexB: false });
  const structuredDataFindings = findings.filter((f) => f.source === "structuredData");

  assert.equal(structuredDataFindings.length, 1);
  assert.ok(String(structuredDataFindings[0].stableKeyInput).includes("example.com/new"));

  await resetAuditTables();
});

// The live database holds real production rows in LinkSuggestion (from Tasks 4-5)
// and SearchConsoleSnapshot (from the Fase 1 daily collector). Tests that need an
// empty table must back these up and restore them afterwards rather than deleting
// them permanently.
async function withEmptyLinkSuggestions<T>(fn: () => Promise<T>): Promise<T> {
  const backup = await prisma.linkSuggestion.findMany({});
  await prisma.linkSuggestion.deleteMany({});
  try {
    return await fn();
  } finally {
    await prisma.linkSuggestion.deleteMany({});
    if (backup.length > 0) {
      await prisma.linkSuggestion.createMany({ data: backup });
    }
  }
}

async function withEmptySearchConsoleSnapshots<T>(fn: () => Promise<T>): Promise<T> {
  const backup = await prisma.searchConsoleSnapshot.findMany({});
  await prisma.searchConsoleSnapshot.deleteMany({});
  try {
    return await fn();
  } finally {
    await prisma.searchConsoleSnapshot.deleteMany({});
    if (backup.length > 0) {
      await prisma.searchConsoleSnapshot.createMany({ data: backup });
    }
  }
}

test("computeCurrentFindings returns no findings when an audit table has zero rows (first run)", async () => {
  await resetAuditTables();

  await withEmptyLinkSuggestions(() =>
    withEmptySearchConsoleSnapshots(async () => {
      const findings = await computeCurrentFindings({ annexB: false });
      assert.deepEqual(findings, []);
    })
  );
});

test("computeCurrentFindings includes open LinkSuggestion rows as internal-link findings", async () => {
  await resetAuditTables();

  await withEmptyLinkSuggestions(async () => {
    await prisma.linkSuggestion.create({
      data: {
        sourceSlug: "a",
        targetSlug: "b",
        similarity: 0.5,
        stableKey: `test-link-${Math.random()}`,
        status: "open",
      },
    });

    const findings = await computeCurrentFindings({ annexB: false });
    const linkFindings = findings.filter((f) => f.source === "internalLinking");
    assert.equal(linkFindings.length, 1);
  });

  await resetAuditTables();
});

test("syncOpportunities only auto-resolves opportunities whose source is in sourcesInScope", async () => {
  await resetAuditTables();

  await prisma.opportunity.create({
    data: {
      source: "robots",
      findingType: "robots-blocks-all",
      stableKey: `test-scope-robots-${Math.random()}`,
      sourceRefId: "x",
      title: "robots opportunity, should stay open",
      detail: {},
      impactScore: 10,
      confidenceScore: 1,
      effortScore: 1,
      priorityScore: 10,
      status: "open",
    },
  });

  const siteArchStableKey = `test-scope-sitearch-${Math.random()}`;
  await prisma.opportunity.create({
    data: {
      source: "siteArchitecture",
      findingType: "site-architecture-near-duplicate",
      stableKey: siteArchStableKey,
      sourceRefId: "y",
      title: "site architecture opportunity, should be resolved",
      detail: {},
      impactScore: 3,
      confidenceScore: 1,
      effortScore: 5,
      priorityScore: 0.6,
      status: "open",
    },
  });

  // Simulate a monthly site-architecture-only run that no longer finds this opportunity.
  const result = await syncOpportunities([], { sourcesInScope: ["siteArchitecture"] });

  assert.equal(result.resolved, 1);

  const robotsOpp = await prisma.opportunity.findFirst({ where: { source: "robots" } });
  assert.equal(robotsOpp?.status, "open");

  const siteArchOpp = await prisma.opportunity.findUnique({ where: { stableKey: siteArchStableKey } });
  assert.equal(siteArchOpp?.status, "resolved");

  await resetAuditTables();
});

test("syncOpportunities defaults sourcesInScope to all sources when not provided, preserving existing behavior", async () => {
  await resetAuditTables();

  await prisma.opportunity.create({
    data: {
      source: "robots",
      findingType: "robots-blocks-all",
      stableKey: `test-default-scope-${Math.random()}`,
      sourceRefId: "x",
      title: "should be resolved since default scope is all sources",
      detail: {},
      impactScore: 10,
      confidenceScore: 1,
      effortScore: 1,
      priorityScore: 10,
      status: "open",
    },
  });

  const result = await syncOpportunities([]);

  assert.equal(result.resolved, 1);

  await resetAuditTables();
});

test("syncOpportunities guarda el estado §6 y los factores de prioridad §12.2 del hallazgo", async () => {
  // Solo toca su propia fila: sourcesInScope vacío no resuelve nada más.
  const suffix = Math.random().toString(36).slice(2);
  const finding = {
    source: "content" as const,
    findingType: "content-low-ctr" as const,
    stableKeyInput: `content-low-ctr:https://miwebdeboda.com/precios?prueba=${suffix}`,
    title: "CTR bajo en una página de prueba",
    detail: { page: "https://miwebdeboda.com/precios" },
    sourceRefId: `prueba-${suffix}`,
  };
  const t0 = new Date("2026-11-01T06:00:00Z");
  try {
    await syncOpportunities([finding], { sourcesInScope: [], now: t0 });
    let opp = await prisma.opportunity.findFirstOrThrow({ where: { sourceRefId: finding.sourceRefId } });
    assert.equal(opp.state, "detected");
    assert.equal(opp.confirmations, 1);
    assert.equal(opp.status, "open");
    assert.equal(opp.lane, "content");
    assert.equal(opp.operation, "meta-title-description");
    assert.equal(opp.page, "https://miwebdeboda.com/precios");
    // product: value = 2; medium (2,5) × 2 × derived (0,8) / (effort 2 × A1 1) = 2.
    assert.equal(opp.businessValue, 2);
    const factors = opp.priorityFactors as Record<string, number>;
    assert.equal(factors.severityW, 2.5);
    assert.equal(factors.confidenceW, 0.8);
    assert.equal(factors.effort, 2);
    assert.ok(Math.abs(opp.priorityScore - 2) < 1e-9);

    await syncOpportunities([finding], { sourcesInScope: [], now: new Date(t0.getTime() + 24 * 60 * 60 * 1000) });
    opp = await prisma.opportunity.findFirstOrThrow({ where: { sourceRefId: finding.sourceRefId } });
    assert.equal(opp.state, "open");
    assert.equal(opp.confirmations, 2);
  } finally {
    await prisma.opportunity.deleteMany({ where: { sourceRefId: finding.sourceRefId } });
  }
});

test("openOnFirstSight: un hallazgo de la auditoría semanal queda abierto a la primera", async () => {
  const suffix = Math.random().toString(36).slice(2);
  const finding = {
    source: "claudeSeoAudit" as const,
    findingType: "audit-meta" as const,
    stableKeyInput: `on-page-seo:prueba-${suffix}`,
    title: "Auditoría claude-seo · título largo",
    detail: { url: "https://miwebdeboda.com/precios" },
    sourceRefId: `prueba-${suffix}`,
  };
  try {
    await syncOpportunities([finding], { sourcesInScope: [], openOnFirstSight: true });
    const opp = await prisma.opportunity.findFirstOrThrow({ where: { sourceRefId: finding.sourceRefId } });
    assert.equal(opp.state, "open");
    assert.equal(opp.autonomy, "A2");
    assert.equal(opp.operation, "meta-title-description");
  } finally {
    await prisma.opportunity.deleteMany({ where: { sourceRefId: finding.sourceRefId } });
  }
});

test("computeCurrentFindings includes cannibalization findings computed from recent SearchConsoleSnapshot rows", async () => {
  await resetAuditTables();

  await withEmptySearchConsoleSnapshots(async () => {
    const today = new Date();
    await prisma.searchConsoleSnapshot.create({
      data: { date: today, page: "/blog/a", query: "misma query", clicks: 1, impressions: 10, ctr: 0.1, position: 8 },
    });
    await prisma.searchConsoleSnapshot.create({
      data: { date: today, page: "/blog/b", query: "misma query", clicks: 1, impressions: 10, ctr: 0.1, position: 12 },
    });

    const findings = await computeCurrentFindings({ annexB: false });
    const contentFindings = findings.filter((f) => f.findingType === "content-cannibalization");
    assert.equal(contentFindings.length, 1);
  });

  await resetAuditTables();
});

test("computeCurrentFindings includes a content-low-ctr finding for a page ranking 1-10 with CTR well below expected", async () => {
  await resetAuditTables();

  await withEmptySearchConsoleSnapshots(async () => {
    const today = new Date();
    // posición 5 → CTR esperado 6%; 0 clics de 25 impresiones está muy por debajo.
    await prisma.searchConsoleSnapshot.create({
      data: { date: today, page: "/blog/low-ctr-page", query: "q", clicks: 0, impressions: 25, ctr: 0, position: 5 },
    });

    const findings = await computeCurrentFindings({ annexB: false });
    const lowCtrFindings = findings.filter((f) => f.findingType === "content-low-ctr" && f.sourceRefId === "/blog/low-ctr-page");
    assert.equal(lowCtrFindings.length, 1);
  });

  await resetAuditTables();
});

test("computeCurrentFindings includes a content-high-impression-low-position finding for a page in position 21-40 with 75+ impressions", async () => {
  await resetAuditTables();

  await withEmptySearchConsoleSnapshots(async () => {
    const today = new Date();
    await prisma.searchConsoleSnapshot.create({
      data: { date: today, page: "/blog/buried-page", query: "q", clicks: 0, impressions: 80, ctr: 0, position: 30 },
    });

    const findings = await computeCurrentFindings({ annexB: false });
    const buried = findings.filter(
      (f) => f.findingType === "content-high-impression-low-position" && f.sourceRefId === "/blog/buried-page"
    );
    assert.equal(buried.length, 1);
  });

  await resetAuditTables();
});
