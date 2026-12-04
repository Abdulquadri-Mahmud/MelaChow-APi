ALTER TABLE "parcel_orders"
  ADD COLUMN "amount_refunded_kobo" BIGINT NOT NULL DEFAULT 0;

ALTER TABLE "go_logistics_deliveries"
  ADD COLUMN "resolution_status" TEXT NOT NULL DEFAULT 'open',
  ADD COLUMN "resolution_notes" TEXT,
  ADD COLUMN "resolved_at" TIMESTAMP(3),
  ADD COLUMN "resolved_by" UUID;

CREATE INDEX "go_logistics_deliveries_resolution_status_external_status_idx"
  ON "go_logistics_deliveries"("resolution_status", "external_status");
