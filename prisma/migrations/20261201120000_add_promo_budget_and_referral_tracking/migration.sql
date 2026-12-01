-- Phase 2: Budget-tracked Promos, Coupons, Delivery Promos & Referrals

ALTER TABLE "discounts"
  ADD COLUMN IF NOT EXISTS "campaign_type" TEXT NOT NULL DEFAULT 'COUPON',
  ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
  ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "per_use_amount_kobo" INTEGER,
  ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID;

CREATE INDEX IF NOT EXISTS "discounts_campaign_type_idx" ON "discounts"("campaign_type");

ALTER TABLE "discount_usages"
  ADD COLUMN IF NOT EXISTS "discount_amount_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "free_delivery_promos"
  ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
  ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "estimated_fee_per_order_kobo" INTEGER,
  ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID;

ALTER TABLE "free_delivery_claims"
  ADD COLUMN IF NOT EXISTS "waived_amount_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "vendor_delivery_promos"
  ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
  ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "estimated_fee_per_order_kobo" INTEGER,
  ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID;

ALTER TABLE "vendor_delivery_claims"
  ADD COLUMN IF NOT EXISTS "waived_amount_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false;
