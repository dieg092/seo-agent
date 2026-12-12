// src/growth/ledger.ts
// Growth OS · libro mínimo (docs/growth/02-consenso-ronda1.md). Lógica pura:
// taxonomía de los movimientos del saldo de Stripe y cálculo de la caja que se
// puede arriesgar en Ads. La caja sale solo de ingresos de Stripe ya cobrados
// (nunca de ingresos futuros ni del valor esperado de cohortes).

export type LedgerCategory = "venta" | "comision" | "reembolso" | "contracargo" | "transferencia" | "ajuste";

// Subconjunto de un balance_transaction de Stripe. No se guardan descripciones
// (pueden llevar el email del cliente) ni metadatos.
export type StripeBalanceTxn = {
  id: string;
  type: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  created: number; // segundos Unix
  available_on: number;
  source?: unknown;
  reporting_category?: string;
};

export type LedgerEntry = {
  id: string;
  category: LedgerCategory;
  stripeType: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  occurredAt: Date;
  availableOn: Date;
};

const SALE = new Set(["charge", "payment"]);
// refund_failure / payment_failure_refund devuelven dinero (net > 0): mismo grupo, signo contrario.
const REFUND = new Set(["refund", "payment_refund", "refund_failure", "payment_failure_refund"]);
const DISPUTE = new Set(["dispute", "dispute_reversal"]);
const DISPUTE_REPORTING = new Set(["dispute", "dispute_reversal"]);
const PAYOUT = new Set(["payout", "payout_cancel", "payout_failure"]);
const FEE = new Set(["stripe_fee", "stripe_fx_fee", "tax_fee", "application_fee", "network_cost"]);

export function categorize(t: Pick<StripeBalanceTxn, "type" | "reporting_category">): LedgerCategory {
  if (SALE.has(t.type)) return "venta";
  if (REFUND.has(t.type)) return "reembolso";
  if (PAYOUT.has(t.type)) return "transferencia";
  if (FEE.has(t.type)) return "comision";
  // Los contracargos llegan como «adjustment» con reporting_category «dispute».
  if (DISPUTE.has(t.type) || DISPUTE_REPORTING.has(t.reporting_category ?? "")) return "contracargo";
  return "ajuste";
}

export function toLedgerEntry(t: StripeBalanceTxn): LedgerEntry {
  return {
    id: t.id,
    category: categorize(t),
    stripeType: t.type,
    amountCents: t.amount,
    feeCents: t.fee,
    netCents: t.net,
    currency: t.currency,
    occurredAt: new Date(t.created * 1000),
    availableOn: new Date(t.available_on * 1000),
  };
}

export type Bankroll = {
  netRevenueCents: number; // ventas − comisiones − reembolsos − contracargos ± ajustes (sin transferencias)
  reservedCents: number;
  adSpendCents: number;
  liquidCents: number;
  lossCapCents: number;
  stakeCents: number;
};

/**
 * Lo que cuenta como caja generada por Stripe, de forma conservadora:
 * - ventas solo cuando ya están disponibles (available_on pasado);
 * - comisiones, reembolsos y contracargos siempre, con su signo (net ya es amount − fee);
 * - ajustes y tipos desconocidos solo si restan (un abono que no sabemos de dónde viene no es caja);
 * - las transferencias al banco no cuentan: es el mismo dinero en otro sitio.
 */
export function countsAsCash(e: Pick<LedgerEntry, "category" | "netCents" | "availableOn">, now: Date): boolean {
  switch (e.category) {
    case "transferencia":
      return false;
    case "venta":
      return e.availableOn.getTime() <= now.getTime();
    case "ajuste":
      return e.netCents < 0;
    default:
      return true;
  }
}

/** Tope de pérdida firmado: vale solo con fecha de caducidad futura (90 días como máximo). */
export function signedLossCap(capCents: number, expiresIso: string | undefined, now: Date): number {
  if (!Number.isFinite(capCents) || capCents <= 0 || !expiresIso || !/^\d{4}-\d{2}-\d{2}$/.test(expiresIso)) return 0;
  const expires = new Date(`${expiresIso}T23:59:59+01:00`).getTime();
  const maxAhead = now.getTime() + 91 * 86_400_000;
  if (!(expires > now.getTime()) || expires > maxAhead) return 0;
  return Math.floor(capCents);
}

/**
 * Caja para Ads. Lo arriesgable es lo que queda del tope de pérdida firmado,
 * sin pasar nunca de la caja libre. Sin política firmada el tope es 0.
 */
export function computeBankroll(input: {
  entries: Pick<LedgerEntry, "category" | "netCents" | "availableOn">[];
  now: Date;
  reservedCents: number;
  adSpendCents: number;
  lossCapCents: number;
}): Bankroll {
  const netRevenueCents = input.entries.filter((e) => countsAsCash(e, input.now)).reduce((s, e) => s + e.netCents, 0);
  const liquidCents = netRevenueCents - input.reservedCents - input.adSpendCents;
  const stakeCents = Math.max(0, Math.min(input.lossCapCents - input.adSpendCents, liquidCents));
  return {
    netRevenueCents,
    reservedCents: input.reservedCents,
    adSpendCents: input.adSpendCents,
    liquidCents,
    lossCapCents: input.lossCapCents,
    stakeCents,
  };
}

/** Movimientos nuevos que merecen aviso inmediato por Telegram. */
export function alertWorthy(entries: LedgerEntry[]): LedgerEntry[] {
  return entries.filter(
    (e) => e.category === "reembolso" || e.category === "contracargo" || e.stripeType === "payout_failure",
  );
}

export function euros(cents: number): string {
  return `${(cents / 100).toFixed(2).replace(".", ",")} €`;
}

/** Fecha YYYY-MM-DD en Europe/Madrid. */
export function madridDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
