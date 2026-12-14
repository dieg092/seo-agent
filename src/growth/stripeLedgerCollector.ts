// src/growth/stripeLedgerCollector.ts
// Libro mínimo de Growth OS: lee de Stripe el saldo y los movimientos con una
// clave RESTRINGIDA de solo lectura (rk_…, permisos «Balance: Read» y «Balance
// transactions: Read»), los guarda clasificados y deja una foto diaria con la
// caja que se puede arriesgar en Ads. Solo peticiones GET; una clave sk_ (acceso
// completo) se rechaza. Que la rk_ sea de solo lectura depende de cómo se cree
// en Stripe (docs/growth/03-herramientas.md). No guarda descripciones ni datos de clientes.
import { prisma } from "../db";
import { sendTelegramMessage } from "../alerts/sendTelegramMessage";
import { alertWorthy, computeBankroll, euros, madridDay, toLedgerEntry, type StripeBalanceTxn } from "./ledger";

const STRIPE_API = "https://api.stripe.com/v1";
// Se relee el historial entero cada día (hoy son unas decenas de movimientos):
// sin cursor no se puede perder un movimiento tardío. Si un día pasa de este
// límite, falla en vez de calcular con una lista incompleta.
const MAX_PAGES = 200;

export type StripeGet = (path: string) => Promise<unknown>;

export function assertReadOnlyKey(key: string): void {
  if (!key.startsWith("rk_")) {
    throw new Error("STRIPE_LEDGER_KEY debe ser una clave restringida (rk_…) de solo lectura; no se acepta una clave secreta completa.");
  }
}

export function stripeGetter(key: string, fetchImpl: typeof fetch = fetch): StripeGet {
  assertReadOnlyKey(key);
  return async (path) => {
    const res = await fetchImpl(`${STRIPE_API}${path}`, { method: "GET", headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`Stripe GET ${path.split("?")[0]} → ${res.status}`);
    return res.json();
  };
}

type BalanceAmount = { amount: number; currency: string };

async function fetchAllTxns(get: StripeGet): Promise<StripeBalanceTxn[]> {
  const out: StripeBalanceTxn[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = `/balance_transactions?limit=100${after ? `&starting_after=${after}` : ""}`;
    const body = (await get(q)) as { data?: StripeBalanceTxn[]; has_more?: boolean };
    if (!Array.isArray(body.data) || typeof body.has_more !== "boolean") throw new Error("respuesta de Stripe incoherente en balance_transactions");
    out.push(...body.data);
    if (!body.has_more) return out;
    if (body.data.length === 0) throw new Error("Stripe dice que hay más movimientos pero no devuelve ninguno");
    after = body.data[body.data.length - 1].id;
  }
  throw new Error(`más de ${MAX_PAGES * 100} movimientos: hay que pasar a lectura incremental antes de seguir`);
}

export async function collectStripeLedger(deps: {
  get: StripeGet;
  now?: Date;
  lossCapCents?: number;
  notify?: (text: string) => Promise<void>;
}): Promise<{ fetched: number; inserted: number; day: string; stakeCents: number; liquidCents: number }> {
  const now = deps.now ?? new Date();
  const notify = deps.notify ?? sendTelegramMessage;
  const entries = (await fetchAllTxns(deps.get)).filter((t) => t.currency === "eur").map(toLedgerEntry);
  const known = new Set(
    (await prisma.growthLedgerEntry.findMany({ where: { id: { in: entries.map((e) => e.id) } }, select: { id: true } })).map((r) => r.id),
  );
  const fresh = entries.filter((e) => !known.has(e.id));

  const balance = (await deps.get("/balance")) as { available: BalanceAmount[]; pending: BalanceAmount[] };
  const sumEur = (xs: BalanceAmount[]) => xs.filter((x) => x.currency === "eur").reduce((s, x) => s + x.amount, 0);
  const reserved = await prisma.growthReserve.aggregate({ where: { active: true }, _sum: { amountCents: true } });
  const adSpend = await prisma.growthAdSpend.aggregate({ _sum: { costCents: true } });
  // La caja se calcula con lo leído hoy de Stripe (historial completo), no con la tabla.
  const bankroll = computeBankroll({
    entries,
    now,
    reservedCents: reserved._sum.amountCents ?? 0,
    adSpendCents: adSpend._sum.costCents ?? 0,
    lossCapCents: deps.lossCapCents ?? 0,
  });

  const day = madridDay(now);
  const snapshot = {
    availableCents: sumEur(balance.available),
    pendingCents: sumEur(balance.pending),
    reservedCents: bankroll.reservedCents,
    liquidCents: bankroll.liquidCents,
    adSpendCents: bankroll.adSpendCents,
    lossCapCents: bankroll.lossCapCents,
    stakeCents: bankroll.stakeCents,
  };
  await prisma.growthBalanceSnapshot.upsert({ where: { day }, create: { day, ...snapshot }, update: snapshot });

  // Primero el aviso y después guardar: si algo falla entre medias, el aviso se
  // repite al día siguiente en vez de perderse.
  const alerts = alertWorthy(fresh);
  if (alerts.length) {
    const lines = alerts.map((e) => `• ${e.category} (${e.stripeType}) ${euros(e.netCents)} el ${madridDay(e.occurredAt)}`);
    await notify(`💶 <b>Growth · Stripe</b>\n${lines.join("\n")}\nCaja libre: ${euros(bankroll.liquidCents)}`);
  }
  if (fresh.length) await prisma.growthLedgerEntry.createMany({ data: fresh, skipDuplicates: true });

  return { fetched: entries.length, inserted: fresh.length, day, stakeCents: bankroll.stakeCents, liquidCents: bankroll.liquidCents };
}
