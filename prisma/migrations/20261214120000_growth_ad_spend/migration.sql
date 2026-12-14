CREATE TABLE "seo_agent"."GrowthAdSpend" (
    "day" TEXT NOT NULL,
    "costCents" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GrowthAdSpend_pkey" PRIMARY KEY ("day")
);
