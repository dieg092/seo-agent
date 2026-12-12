CREATE TABLE "seo_agent"."GrowthLedgerEntry" (
    "id" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "stripeType" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "feeCents" INTEGER NOT NULL,
    "netCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "availableOn" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GrowthLedgerEntry_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "GrowthLedgerEntry_occurredAt_idx" ON "seo_agent"."GrowthLedgerEntry"("occurredAt");

CREATE TABLE "seo_agent"."GrowthBalanceSnapshot" (
    "day" TEXT NOT NULL,
    "availableCents" INTEGER NOT NULL,
    "pendingCents" INTEGER NOT NULL,
    "reservedCents" INTEGER NOT NULL,
    "liquidCents" INTEGER NOT NULL,
    "adSpendCents" INTEGER NOT NULL DEFAULT 0,
    "lossCapCents" INTEGER NOT NULL,
    "stakeCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GrowthBalanceSnapshot_pkey" PRIMARY KEY ("day")
);

CREATE TABLE "seo_agent"."GrowthReserve" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GrowthReserve_pkey" PRIMARY KEY ("id")
);
