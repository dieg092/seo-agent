-- CreateTable
CREATE TABLE "seo_agent"."MetricSnapshot" (
    "id" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metric" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "value" DOUBLE PRECISION,
    "text" TEXT,
    "source" TEXT NOT NULL,
    "detail" JSONB,

    CONSTRAINT "MetricSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MetricSnapshot_metric_subject_capturedAt_idx" ON "seo_agent"."MetricSnapshot"("metric", "subject", "capturedAt");

-- CreateIndex
CREATE INDEX "MetricSnapshot_capturedAt_idx" ON "seo_agent"."MetricSnapshot"("capturedAt");
