// scripts/collect-stripe-ledger.ts
// Libro mínimo de Growth OS (docs/growth). Necesita STRIPE_LEDGER_KEY (clave
// restringida rk_ de solo lectura). Sin ella no hace nada y sale bien, para no
// romper la recogida diaria mientras la clave no exista.
import { collectStripeLedger, stripeGetter } from "../src/growth/stripeLedgerCollector";
import { prisma } from "../src/db";
import { signedLossCap } from "../src/growth/ledger";

async function main(): Promise<number> {
  const key = process.env.STRIPE_LEDGER_KEY;
  if (!key) {
    console.log("Sin STRIPE_LEDGER_KEY: libro de Stripe sin actualizar.");
    return 0;
  }
  try {
    // Tope firmado por el fundador; sin fecha de caducidad válida (≤ 90 días) vale 0.
    const lossCapCents = signedLossCap(Number(process.env.GROWTH_LOSS_CAP_CENTS ?? "0"), process.env.GROWTH_POLICY_EXPIRES, new Date());
    const r = await collectStripeLedger({ get: stripeGetter(key), lossCapCents });
    console.log(`Libro de Stripe ${r.day}: ${r.fetched} movimientos leídos, ${r.inserted} nuevos; caja libre ${r.liquidCents / 100} €, arriesgable ${r.stakeCents / 100} €`);
    return 0;
  } catch (error) {
    console.error("Libro de Stripe:", error);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().then((code) => process.exit(code));
