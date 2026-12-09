import prisma from "../../config/prisma.js";

let variantsColumnReadyPromise = null;
let fulfillmentSchemaReadyPromise = null;
let pricingSchemaReadyPromise = null;
let logisticsFinancialSchemaReadyPromise = null;

/**
 * Ensures go_pricing_policies operating hours columns exist in PostgreSQL
 * even before running `prisma migrate deploy`.
 */
export function ensureGoPricingSchema() {
  if (!pricingSchemaReadyPromise) {
    pricingSchemaReadyPromise = (async () => {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "go_pricing_policies"
        ADD COLUMN IF NOT EXISTS "enforce_operating_hours" BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS "open_time" TEXT NOT NULL DEFAULT '08:00',
        ADD COLUMN IF NOT EXISTS "close_time" TEXT NOT NULL DEFAULT '19:00',
        ADD COLUMN IF NOT EXISTS "schedule_type" TEXT NOT NULL DEFAULT 'daily',
        ADD COLUMN IF NOT EXISTS "open_days" JSONB NOT NULL DEFAULT '[0,1,2,3,4,5,6]'::jsonb,
        ADD COLUMN IF NOT EXISTS "is_manually_closed" BOOLEAN NOT NULL DEFAULT false;
      `);
    })().catch((err) => {
      pricingSchemaReadyPromise = null;
      console.warn("[GoSchema] Could not auto-ensure go_pricing_policies columns:", err?.message);
    });
  }
  return pricingSchemaReadyPromise;
}

export function ensureGoLogisticsFinancialSchema() {
  if (!logisticsFinancialSchemaReadyPromise) {
    logisticsFinancialSchemaReadyPromise = (async () => {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "go_logistics_deliveries"
        ADD COLUMN IF NOT EXISTS "dispatch_cost_kobo" BIGINT,
        ADD COLUMN IF NOT EXISTS "melachow_commission_kobo" BIGINT,
        ADD COLUMN IF NOT EXISTS "rider_earning_kobo" BIGINT,
        ADD COLUMN IF NOT EXISTS "rider_commission_kobo" BIGINT,
        ADD COLUMN IF NOT EXISTS "fleet_commission_kobo" BIGINT,
        ADD COLUMN IF NOT EXISTS "cost_confirmed_at" TIMESTAMP(3);
      `);
      await prisma.$executeRawUnsafe(`
        UPDATE "go_logistics_deliveries"
        SET "melachow_commission_kobo" = 0
        WHERE "melachow_commission_kobo" IS NULL
          AND "external_delivery_id" IS NOT NULL
          AND "request_payload" IS NOT NULL;
      `);
    })().catch((err) => {
      logisticsFinancialSchemaReadyPromise = null;
      console.warn("[GoSchema] Could not auto-ensure Go dispatch financial columns:", err?.message);
    });
  }
  return logisticsFinancialSchemaReadyPromise;
}

/**
 * Ensures shopping_products.variants exists in PostgreSQL even if the server
 * booted via `node index.js` without running `prisma migrate deploy` first.
 */
export function ensureGoProductVariantsColumn() {
  if (!variantsColumnReadyPromise) {
    variantsColumnReadyPromise = (async () => {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "shopping_products" ADD COLUMN IF NOT EXISTS "variants" JSONB NOT NULL DEFAULT '[]'::jsonb;`
      );
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "shopping_products" ADD COLUMN IF NOT EXISTS "images" JSONB NOT NULL DEFAULT '[]'::jsonb;`
      );
    })().catch((err) => {
      variantsColumnReadyPromise = null;
      console.warn("[GoSchema] Could not auto-ensure shopping_products columns:", err?.message);
    });
  }
  return variantsColumnReadyPromise;
}

/**
 * Ensures Go Fulfillment Sources (Marketers / Warehouses / Supermarkets)
 * and Source Ledger tables + columns exist safely in PostgreSQL.
 */
export function ensureGoFulfillmentSchema() {
  if (!fulfillmentSchemaReadyPromise) {
    fulfillmentSchemaReadyPromise = (async () => {
      await ensureGoProductVariantsColumn();
      await ensureGoPricingSchema();
      await ensureGoLogisticsFinancialSchema();
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "go_fulfillment_sources" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "branch_id" UUID NOT NULL,
          "name" TEXT NOT NULL,
          "source_type" TEXT NOT NULL DEFAULT 'marketer',
          "contact_name" TEXT NOT NULL DEFAULT '',
          "phone" TEXT NOT NULL DEFAULT '',
          "whatsapp_phone" TEXT NOT NULL DEFAULT '',
          "address" TEXT NOT NULL DEFAULT '',
          "latitude" DOUBLE PRECISION,
          "longitude" DOUBLE PRECISION,
          "bank_name" TEXT NOT NULL DEFAULT '',
          "bank_account_number" TEXT NOT NULL DEFAULT '',
          "bank_account_name" TEXT NOT NULL DEFAULT '',
          "bank_code" TEXT NOT NULL DEFAULT '',
          "pending_balance_kobo" BIGINT NOT NULL DEFAULT 0,
          "available_balance_kobo" BIGINT NOT NULL DEFAULT 0,
          "total_paid_out_kobo" BIGINT NOT NULL DEFAULT 0,
          "default_fulfillment_mode" TEXT NOT NULL DEFAULT 'ops_marketer',
          "is_active" BOOLEAN NOT NULL DEFAULT true,
          "notes" TEXT NOT NULL DEFAULT '',
          "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "go_fulfillment_sources_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "go_fulfillment_sources_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "shopping_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "go_fulfillment_sources"
        ADD COLUMN IF NOT EXISTS "store_category" TEXT NOT NULL DEFAULT 'local_market',
        ADD COLUMN IF NOT EXISTS "cover_image" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "logo_image" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "open_time" TEXT NOT NULL DEFAULT '08:00',
        ADD COLUMN IF NOT EXISTS "close_time" TEXT NOT NULL DEFAULT '19:00',
        ADD COLUMN IF NOT EXISTS "prep_time_label" TEXT NOT NULL DEFAULT '25 - 35 min',
        ADD COLUMN IF NOT EXISTS "is_manually_closed" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "paystack_recipient_code" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "auto_payout_enabled" BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS "last_auto_payout_at" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "last_auto_payout_status" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "parent_source_id" UUID,
        ADD COLUMN IF NOT EXISTS "schedule_type" TEXT NOT NULL DEFAULT 'daily',
        ADD COLUMN IF NOT EXISTS "open_days" JSONB NOT NULL DEFAULT '[0,1,2,3,4,5,6]'::jsonb,
        ADD COLUMN IF NOT EXISTS "interval_days" INTEGER NOT NULL DEFAULT 2,
        ADD COLUMN IF NOT EXISTS "schedule_anchor_date" TEXT NOT NULL DEFAULT '';
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "go_fulfillment_sources_parent_source_id_idx"
        ON "go_fulfillment_sources"("parent_source_id");
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "go_fulfillment_sources_branch_id_source_type_is_active_idx"
        ON "go_fulfillment_sources"("branch_id", "source_type", "is_active");
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "go_source_ledger_entries" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "source_id" UUID NOT NULL,
          "shopping_order_id" UUID,
          "entry_type" TEXT NOT NULL,
          "amount_kobo" BIGINT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'pending',
          "reference" TEXT NOT NULL,
          "notes" TEXT NOT NULL DEFAULT '',
          "created_by" UUID,
          "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "go_source_ledger_entries_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "go_source_ledger_entries_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "go_fulfillment_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
          CONSTRAINT "go_source_ledger_entries_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE
        );
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "go_source_ledger_entries"
        ADD COLUMN IF NOT EXISTS "transfer_code" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "provider_status" TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS "failure_reason" TEXT NOT NULL DEFAULT '';
      `);
      await prisma.$executeRawUnsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS "go_source_ledger_entries_reference_key"
        ON "go_source_ledger_entries"("reference");
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "go_source_ledger_entries_source_id_status_created_at_idx"
        ON "go_source_ledger_entries"("source_id", "status", "created_at");
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "go_source_ledger_entries_shopping_order_id_status_idx"
        ON "go_source_ledger_entries"("shopping_order_id", "status");
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "shopping_categories"
        ADD COLUMN IF NOT EXISTS "store_category" TEXT NOT NULL DEFAULT 'local_market';
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "shopping_categories_store_category_sort_order_idx"
        ON "shopping_categories"("store_category", "sort_order");
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "branch_products"
        ADD COLUMN IF NOT EXISTS "fulfillment_source_id" UUID;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "branch_products_fulfillment_source_id_idx"
        ON "branch_products"("fulfillment_source_id");
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "shopping_orders"
        ADD COLUMN IF NOT EXISTS "pickup_source_id" UUID,
        ADD COLUMN IF NOT EXISTS "pickup_point_mode" TEXT NOT NULL DEFAULT 'source',
        ADD COLUMN IF NOT EXISTS "fulfillment_mode" TEXT NOT NULL DEFAULT 'ops_marketer';
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "shopping_orders_pickup_source_id_status_idx"
        ON "shopping_orders"("pickup_source_id", "status");
      `);
    })().catch((err) => {
      fulfillmentSchemaReadyPromise = null;
      console.warn("[GoSchema] Could not auto-ensure Go fulfillment schema:", err?.message);
    });
  }
  return fulfillmentSchemaReadyPromise;
}
