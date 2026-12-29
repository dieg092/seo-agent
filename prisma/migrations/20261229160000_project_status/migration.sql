CREATE TABLE "seo_agent"."ProjectStatusSnapshot" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProjectStatusSnapshot_pkey" PRIMARY KEY ("id")
);
