import { test } from "node:test";
import assert from "node:assert/strict";
import { alertWorthy, categorize, computeBankroll, countsAsCash, signedLossCap, toLedgerEntry, euros } from "./ledger";

const NOW = new Date("2026-12-12T12:00:00Z");
const PAST = new Date("2026-12-01T00:00:00Z");
const FUTURE = new Date("2026-12-20T00:00:00Z");

test("taxonomía de movimientos de Stripe", () => {
  assert.equal(categorize({ type: "charge" }), "venta");
  assert.equal(categorize({ type: "payment" }), "venta");
  assert.equal(categorize({ type: "refund" }), "reembolso");
  assert.equal(categorize({ type: "payout" }), "transferencia");
  assert.equal(categorize({ type: "stripe_fee" }), "comision");
  assert.equal(categorize({ type: "adjustment", reporting_category: "dispute" }), "contracargo");
  assert.equal(categorize({ type: "adjustment", reporting_category: "dispute_reversal" }), "contracargo");
  assert.equal(categorize({ type: "adjustment", reporting_category: "other_adjustment" }), "ajuste");
  assert.equal(categorize({ type: "refund_failure" }), "reembolso");
  assert.equal(categorize({ type: "algo_nuevo" }), "ajuste");
});

test("toLedgerEntry no guarda nada más que importes, fechas e ids", () => {
  const e = toLedgerEntry({
    id: "txn_1", type: "charge", amount: 11900, fee: 197, net: 11703, currency: "eur",
    created: 1_790_000_000, available_on: 1_790_200_000, source: { id: "ch_1" },
  });
  assert.equal(e.category, "venta");
  assert.equal(e.occurredAt.getTime(), 1_790_000_000_000);
  assert.deepEqual(Object.keys(e).sort(), ["amountCents", "availableOn", "category", "currency", "feeCents", "id", "netCents", "occurredAt", "stripeType"]);
});

test("las transferencias al banco no restan caja; los reembolsos sí", () => {
  const entries = [
    { category: "venta" as const, netCents: 11703, availableOn: PAST },
    { category: "venta" as const, netCents: 11703, availableOn: PAST },
    { category: "transferencia" as const, netCents: -23406, availableOn: PAST },
    { category: "reembolso" as const, netCents: -2000, availableOn: PAST },
  ];
  const b = computeBankroll({ entries, now: NOW, reservedCents: 0, adSpendCents: 0, lossCapCents: 5000 });
  assert.equal(b.netRevenueCents, 21406);
  assert.equal(b.liquidCents, 21406);
  assert.equal(b.stakeCents, 5000);
});

test("sin política firmada (tope 0) no se arriesga nada; el gasto consume el tope", () => {
  const entries = [{ category: "venta" as const, netCents: 25829, availableOn: PAST }];
  assert.equal(computeBankroll({ entries, now: NOW, reservedCents: 0, adSpendCents: 0, lossCapCents: 0 }).stakeCents, 0);
  assert.equal(computeBankroll({ entries, now: NOW, reservedCents: 0, adSpendCents: 1200, lossCapCents: 5000 }).stakeCents, 3800);
  assert.equal(computeBankroll({ entries, now: NOW, reservedCents: 0, adSpendCents: 6000, lossCapCents: 5000 }).stakeCents, 0);
});

test("la caja libre limita el riesgo aunque el tope sea mayor", () => {
  const b = computeBankroll({ entries: [{ category: "venta", netCents: 3000, availableOn: PAST }], now: NOW, reservedCents: 1000, adSpendCents: 0, lossCapCents: 5000 });
  assert.equal(b.liquidCents, 2000);
  assert.equal(b.stakeCents, 2000);
});

test("avisos: reembolsos, contracargos y transferencias fallidas", () => {
  const mk = (type: string, reporting_category?: string) =>
    toLedgerEntry({ id: type, type, amount: -1, fee: 0, net: -1, currency: "eur", created: 1, available_on: 1, source: null, reporting_category });
  const out = alertWorthy([mk("charge"), mk("refund"), mk("adjustment", "dispute"), mk("payout"), mk("payout_failure")]);
  assert.deepEqual(out.map((e) => e.id), ["refund", "adjustment", "payout_failure"]);
  assert.equal(euros(25829), "258,29 €");
});

test("ventas aún no disponibles y abonos desconocidos no cuentan como caja; los cargos sí", () => {
  assert.equal(countsAsCash({ category: "venta", netCents: 11703, availableOn: FUTURE }, NOW), false);
  assert.equal(countsAsCash({ category: "venta", netCents: 11703, availableOn: PAST }, NOW), true);
  assert.equal(countsAsCash({ category: "ajuste", netCents: 5000, availableOn: PAST }, NOW), false);
  assert.equal(countsAsCash({ category: "ajuste", netCents: -300, availableOn: PAST }, NOW), true);
  assert.equal(countsAsCash({ category: "reembolso", netCents: -2000, availableOn: FUTURE }, NOW), true);
});

test("el tope de pérdida solo vale firmado con caducidad futura de 90 días como máximo", () => {
  assert.equal(signedLossCap(5000, undefined, NOW), 0);
  assert.equal(signedLossCap(5000, "2026-12-01", NOW), 0);
  assert.equal(signedLossCap(5000, "2027-12-01", NOW), 0);
  assert.equal(signedLossCap(5000, "2027-03-01", NOW), 5000);
  assert.equal(signedLossCap(Number.NaN, "2027-03-01", NOW), 0);
  assert.equal(signedLossCap(-1, "2027-03-01", NOW), 0);
});
