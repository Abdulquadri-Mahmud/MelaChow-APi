import prisma from "../../config/prisma.js";
import logger from "../../config/logger.js";

/**
 * Idempotent DDL ensuring all Phase 2 promo/referral budget columns and
 * Phase 3 investor treasury, budget bucket, asset inventory, monthly bill,
 * investor payout, and finance audit log tables exist in PostgreSQL even
 * when Render runs `node index.js` without executing `prisma migrate deploy`.
 */
const TREASURY_AND_PROMO_DDL_STATEMENTS = [
  // Phase 2: Promo, Coupon, Delivery Promo & Referral Budget Tracking
  `ALTER TABLE "discounts"
     ADD COLUMN IF NOT EXISTS "campaign_type" TEXT NOT NULL DEFAULT 'COUPON',
     ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
     ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "per_use_amount_kobo" INTEGER,
     ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID`,
  `CREATE INDEX IF NOT EXISTS "discounts_campaign_type_is_active_idx"
     ON "discounts"("campaign_type", "is_active")`,

  `ALTER TABLE "discount_usages"
     ADD COLUMN IF NOT EXISTS "discount_amount_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false`,
  `CREATE INDEX IF NOT EXISTS "discount_usages_discount_id_is_new_customer_idx"
     ON "discount_usages"("discount_id", "is_new_customer")`,

  `ALTER TABLE "free_delivery_promos"
     ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
     ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "estimated_fee_per_order_kobo" INTEGER,
     ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID`,

  `ALTER TABLE "free_delivery_claims"
     ADD COLUMN IF NOT EXISTS "waived_amount_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false`,
  `CREATE INDEX IF NOT EXISTS "free_delivery_claims_promo_id_is_new_customer_idx"
     ON "free_delivery_claims"("promo_id", "is_new_customer")`,

  `ALTER TABLE "vendor_delivery_promos"
     ADD COLUMN IF NOT EXISTS "total_budget_kobo" BIGINT,
     ADD COLUMN IF NOT EXISTS "spent_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "estimated_fee_per_order_kobo" INTEGER,
     ADD COLUMN IF NOT EXISTS "exhausted_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID`,

  `ALTER TABLE "vendor_delivery_claims"
     ADD COLUMN IF NOT EXISTS "waived_amount_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "order_total_kobo" INTEGER NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "is_new_customer" BOOLEAN NOT NULL DEFAULT false`,
  `CREATE INDEX IF NOT EXISTS "vendor_delivery_claims_promo_id_is_new_customer_idx"
     ON "vendor_delivery_claims"("promo_id", "is_new_customer")`,

  // Phase 3: Investor Funding Pools, Tranches, Immutable Budget Buckets & Line Items,
  // Physical Asset & Spend Inventory, Monthly Operating Bills, Investor Payouts & Audit Log
  `CREATE TABLE IF NOT EXISTS "investor_funding_pools" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "name" TEXT NOT NULL,
     "investor_name" TEXT NOT NULL DEFAULT '',
     "target_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "collected_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "return_cap_multiplier" DOUBLE PRECISION NOT NULL DEFAULT 1.5,
     "profit_share_pct" DOUBLE PRECISION NOT NULL DEFAULT 25,
     "grace_period_months" INTEGER NOT NULL DEFAULT 3,
     "start_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "status" TEXT NOT NULL DEFAULT 'ACTIVE',
     "notes" TEXT NOT NULL DEFAULT '',
     "created_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "investor_funding_pools_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE INDEX IF NOT EXISTS "investor_funding_pools_status_created_at_idx"
     ON "investor_funding_pools"("status", "created_at")`,

  `CREATE TABLE IF NOT EXISTS "investor_tranches" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "pool_id" UUID NOT NULL,
     "investor_name" TEXT NOT NULL,
     "amount_kobo" BIGINT NOT NULL,
     "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "payment_method" TEXT NOT NULL DEFAULT 'BANK_TRANSFER',
     "reference" TEXT NOT NULL DEFAULT '',
     "receipt_url" TEXT,
     "notes" TEXT NOT NULL DEFAULT '',
     "recorded_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "investor_tranches_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "investor_tranches_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investor_funding_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "investor_tranches_pool_id_received_at_idx"
     ON "investor_tranches"("pool_id", "received_at")`,

  `CREATE TABLE IF NOT EXISTS "budget_buckets" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "pool_id" UUID NOT NULL,
     "code" TEXT NOT NULL DEFAULT '',
     "name" TEXT NOT NULL,
     "description" TEXT NOT NULL DEFAULT '',
     "allocated_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "sort_order" INTEGER NOT NULL DEFAULT 0,
     "status" TEXT NOT NULL DEFAULT 'ACTIVE',
     "created_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "budget_buckets_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "budget_buckets_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investor_funding_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "budget_buckets_pool_id_sort_order_idx"
     ON "budget_buckets"("pool_id", "sort_order")`,

  `CREATE TABLE IF NOT EXISTS "budget_line_items" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "bucket_id" UUID NOT NULL,
     "name" TEXT NOT NULL,
     "description" TEXT NOT NULL DEFAULT '',
     "quantity" INTEGER NOT NULL DEFAULT 1,
     "unit_cost_kobo" BIGINT NOT NULL DEFAULT 0,
     "allocated_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "status" TEXT NOT NULL DEFAULT 'PLANNED',
     "notes" TEXT NOT NULL DEFAULT '',
     "created_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "budget_line_items_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "budget_line_items_bucket_id_fkey" FOREIGN KEY ("bucket_id") REFERENCES "budget_buckets"("id") ON DELETE RESTRICT ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "budget_line_items_bucket_id_created_at_idx"
     ON "budget_line_items"("bucket_id", "created_at")`,

  `CREATE TABLE IF NOT EXISTS "capital_expenses" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "pool_id" UUID,
     "bucket_id" UUID,
     "line_item_id" UUID,
     "funding_source" TEXT NOT NULL DEFAULT 'INVESTOR_POOL',
     "category" TEXT NOT NULL DEFAULT 'OPERATIONS',
     "title" TEXT NOT NULL,
     "description" TEXT NOT NULL DEFAULT '',
     "vendor_payee" TEXT NOT NULL DEFAULT '',
     "quantity" INTEGER NOT NULL DEFAULT 1,
     "unit_cost_kobo" BIGINT NOT NULL DEFAULT 0,
     "total_amount_kobo" BIGINT NOT NULL,
     "spent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "receipt_url" TEXT,
     "receipt_public_id" TEXT,
     "asset_tag" TEXT NOT NULL DEFAULT '',
     "asset_status" TEXT NOT NULL DEFAULT 'N_A',
     "assigned_to" TEXT NOT NULL DEFAULT '',
     "notes" TEXT NOT NULL DEFAULT '',
     "recorded_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "capital_expenses_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "capital_expenses_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investor_funding_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
     CONSTRAINT "capital_expenses_bucket_id_fkey" FOREIGN KEY ("bucket_id") REFERENCES "budget_buckets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
     CONSTRAINT "capital_expenses_line_item_id_fkey" FOREIGN KEY ("line_item_id") REFERENCES "budget_line_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "capital_expenses_funding_source_spent_at_idx"
     ON "capital_expenses"("funding_source", "spent_at")`,
  `CREATE INDEX IF NOT EXISTS "capital_expenses_pool_id_bucket_id_idx"
     ON "capital_expenses"("pool_id", "bucket_id")`,
  `CREATE INDEX IF NOT EXISTS "capital_expenses_line_item_id_idx"
     ON "capital_expenses"("line_item_id")`,
  `CREATE INDEX IF NOT EXISTS "capital_expenses_category_spent_at_idx"
     ON "capital_expenses"("category", "spent_at")`,

  `CREATE TABLE IF NOT EXISTS "monthly_operating_bills" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "month_key" TEXT NOT NULL,
     "category" TEXT NOT NULL,
     "label" TEXT NOT NULL,
     "budgeted_cap_kobo" BIGINT NOT NULL DEFAULT 0,
     "actual_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "funding_source" TEXT NOT NULL DEFAULT 'OPERATING_REVENUE',
     "payment_status" TEXT NOT NULL DEFAULT 'PAID',
     "paid_at" TIMESTAMP(3),
     "receipt_url" TEXT,
     "notes" TEXT NOT NULL DEFAULT '',
     "recorded_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "monthly_operating_bills_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE INDEX IF NOT EXISTS "monthly_operating_bills_month_key_category_idx"
     ON "monthly_operating_bills"("month_key", "category")`,
  `CREATE INDEX IF NOT EXISTS "monthly_operating_bills_funding_source_month_key_idx"
     ON "monthly_operating_bills"("funding_source", "month_key")`,

  `CREATE TABLE IF NOT EXISTS "investor_payouts" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "pool_id" UUID NOT NULL,
     "month_key" TEXT NOT NULL,
     "operating_month_number" INTEGER NOT NULL DEFAULT 1,
     "net_order_revenue_kobo" BIGINT NOT NULL DEFAULT 0,
     "operating_bills_total_kobo" BIGINT NOT NULL DEFAULT 0,
     "monthly_net_profit_kobo" BIGINT NOT NULL DEFAULT 0,
     "profit_share_pct" DOUBLE PRECISION NOT NULL DEFAULT 25,
     "calculated_payout_kobo" BIGINT NOT NULL DEFAULT 0,
     "actual_paid_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     "status" TEXT NOT NULL DEFAULT 'PENDING_PAYOUT',
     "paid_at" TIMESTAMP(3),
     "payment_reference" TEXT NOT NULL DEFAULT '',
     "receipt_url" TEXT,
     "notes" TEXT NOT NULL DEFAULT '',
     "recorded_by_admin_id" UUID,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "investor_payouts_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "investor_payouts_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investor_funding_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "investor_payouts_pool_id_month_key_key"
     ON "investor_payouts"("pool_id", "month_key")`,
  `CREATE INDEX IF NOT EXISTS "investor_payouts_pool_id_operating_month_number_idx"
     ON "investor_payouts"("pool_id", "operating_month_number")`,

  `CREATE TABLE IF NOT EXISTS "finance_audit_logs" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "entity_type" TEXT NOT NULL,
     "entity_id" TEXT NOT NULL,
     "action" TEXT NOT NULL,
     "actor_admin_id" UUID,
     "actor_name" TEXT NOT NULL DEFAULT '',
     "actor_role" TEXT NOT NULL DEFAULT '',
     "reason" TEXT NOT NULL DEFAULT '',
     "before_snapshot" JSONB,
     "after_snapshot" JSONB NOT NULL,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "finance_audit_logs_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE INDEX IF NOT EXISTS "finance_audit_logs_entity_type_entity_id_created_at_idx"
     ON "finance_audit_logs"("entity_type", "entity_id", "created_at")`,
  `CREATE INDEX IF NOT EXISTS "finance_audit_logs_created_at_idx"
     ON "finance_audit_logs"("created_at")`,
];

let schemaReadyPromise = null;

export async function ensureTreasuryAndPromoSchemaReady() {
  if (typeof prisma?.$executeRawUnsafe !== "function") {
    return true;
  }
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      for (const sql of TREASURY_AND_PROMO_DDL_STATEMENTS) {
        await prisma.$executeRawUnsafe(sql);
      }
      logger.info("Treasury & promo budget schema verified/ensured in PostgreSQL");
      return true;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

export default { ensureTreasuryAndPromoSchemaReady };
