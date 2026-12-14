// BD local de tests; Stripe simulado. Solo filas con ids «txn_test_ledger_…» y
// días de 1999-2000, que no existen en datos reales.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../db";
import { assertReadOnlyKey, collectStripeLedger, stripeGetter, type StripeGet } from "./stripeLedgerCollector";

const NOW = new Date("2000-01-31T12:00:00Z");
const DAY = "2000-01-31";

async function cleanup() {
  await prisma.growthLedgerEntry.deleteMany({ where: { id: { startsWith: "txn_test_ledger_" } } });
  await prisma.growthBalanceSnapshot.deleteMany({ where: { day: { startsWith: "2000-" } } });
  await prisma.growthAdSpend.deleteMany({ where: { day: { startsWith: "2000-" } } });
}
before(cleanup);
after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

const txn = (id: string, type: string, net: number, created: number, reporting_category?: string) => ({
  id: `txn_test_ledger_${id}`, type, amount: net, fee: 0, net, currency: "eur", created, available_on: created, reporting_category,
});

function fakeStripe(txns: ReturnType<typeof txn>[]): { get: StripeGet; paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    get: async (path) => {
      paths.push(path);
      if (path.startsWith("/balance_transactions")) return { data: txns, has_more: false };
      if (path === "/balance") return { available: [{ amount: 1000, currency: "eur" }], pending: [{ amount: 500, currency: "eur" }] };
      throw new Error(`ruta inesperada ${path}`);
    },
  };
}

test("solo acepta claves restringidas y solo hace GET", async () => {
  assert.throws(() => assertReadOnlyKey("sk_live_x"), /restringida/);
  assert.doesNotThrow(() => assertReadOnlyKey("rk_live_x"));
  const methods: string[] = [];
  const get = stripeGetter("rk_test_x", (async (_u: unknown, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch);
  await get("/balance");
  assert.deepEqual(methods, ["GET"]);
});

test("guarda movimientos una vez, deja la foto del día y avisa solo de lo nuevo", async () => {
  const t0 = 946_000_000;
  const stripe = fakeStripe([txn("a", "charge", 11703, t0), txn("b", "payout", -11703, t0 + 10), txn("c", "refund", -2000, t0 + 20)]);
  const sent: string[] = [];
  const notify = async (s: string) => void sent.push(s);

  const r1 = await collectStripeLedger({ get: stripe.get, now: NOW, lossCapCents: 5000, notify });
  assert.equal(r1.inserted, 3);
  assert.equal(r1.liquidCents >= 0, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /reembolso/);

  const r2 = await collectStripeLedger({ get: stripe.get, now: NOW, lossCapCents: 5000, notify });
  assert.equal(r2.inserted, 0);
  assert.equal(sent.length, 1);

  const snap = await prisma.growthBalanceSnapshot.findUniqueOrThrow({ where: { day: DAY } });
  assert.equal(snap.availableCents, 1000);
  assert.equal(snap.pendingCents, 500);
  assert.equal(snap.lossCapCents, 5000);
  const stored = await prisma.growthLedgerEntry.findMany({ where: { id: { startsWith: "txn_test_ledger_" } }, orderBy: { id: "asc" } });
  assert.deepEqual(stored.map((e) => e.category), ["venta", "transferencia", "reembolso"]);
});

test("falla si Stripe responde algo incoherente en vez de calcular con datos a medias", async () => {
  const get: StripeGet = async (path) => (path.startsWith("/balance_transactions") ? { data: [], has_more: true } : {});
  await assert.rejects(collectStripeLedger({ get, now: NOW, notify: async () => {} }), /no devuelve ninguno/);
});

test("si el aviso falla no guarda los movimientos, para avisar al día siguiente", async () => {
  const stripe = fakeStripe([txn("z", "refund", -500, 946_100_000)]);
  await assert.rejects(collectStripeLedger({ get: stripe.get, now: NOW, notify: async () => { throw new Error("telegram caído"); } }));
  assert.equal(await prisma.growthLedgerEntry.count({ where: { id: "txn_test_ledger_z" } }), 0);
});

test("resta el gasto en Ads de la caja y de lo que queda por arriesgar", async () => {
  await prisma.growthAdSpend.create({ data: { day: "2000-01-15", costCents: 1200 } });
  const stripe = fakeStripe([txn("s", "charge", 11703, 946_200_000)]);
  const r = await collectStripeLedger({ get: stripe.get, now: NOW, lossCapCents: 5000, notify: async () => {} });
  const snap = await prisma.growthBalanceSnapshot.findUniqueOrThrow({ where: { day: DAY } });
  assert.equal(snap.adSpendCents, 1200);
  assert.equal(r.stakeCents, Math.min(5000 - 1200, r.liquidCents));
});
