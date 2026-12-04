import prisma from "../../config/prisma.js";
import logger from "../../config/logger.js";

/**
 * Idempotent DDL statements ensuring all payment reconciliation, durable webhook
 * idempotency, wallet ledger idempotency, refund reconciliation, and split-wallet
 * order columns/tables exist in PostgreSQL even when Render runs `node index.js`
 * without executing `prisma migrate deploy`.
 *
 * Each statement is executed individually (required for `ALTER TYPE ... ADD VALUE`
 * across PostgreSQL & connection poolers) and cached once per process boot.
 */
const PAYMENT_INTEGRITY_DDL_STATEMENTS = [
  // 0. Split-wallet column on orders (20261127103000_add_order_wallet_amount_kobo)
  `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "wallet_amount_kobo" INTEGER NOT NULL DEFAULT 0`,

  // 1. Expand PaymentAttemptStatus & PaymentRecoveryState enums cleanly
  `ALTER TYPE "PaymentAttemptStatus" ADD VALUE IF NOT EXISTS 'processing'`,
  `ALTER TYPE "PaymentAttemptStatus" ADD VALUE IF NOT EXISTS 'cancelled'`,
  `ALTER TYPE "PaymentAttemptStatus" ADD VALUE IF NOT EXISTS 'reversed'`,
  `ALTER TYPE "PaymentAttemptStatus" ADD VALUE IF NOT EXISTS 'refunded'`,
  `ALTER TYPE "PaymentAttemptStatus" ADD VALUE IF NOT EXISTS 'partially_refunded'`,
  `ALTER TYPE "PaymentRecoveryState" ADD VALUE IF NOT EXISTS 'refunded'`,

  // 2. wallet_transactions durable idempotency & reference traceability
  `ALTER TABLE "wallet_transactions"
     ADD COLUMN IF NOT EXISTS "reference" TEXT,
     ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "wallet_transactions_idempotency_key_key"
     ON "wallet_transactions"("idempotency_key")`,
  `CREATE INDEX IF NOT EXISTS "wallet_transactions_reference_idx"
     ON "wallet_transactions"("reference")`,

  // 3. payment_attempts lifecycle timestamps & reconciliation tracking
  `ALTER TABLE "payment_attempts"
     ADD COLUMN IF NOT EXISTS "provider_reference" TEXT,
     ADD COLUMN IF NOT EXISTS "transaction_type" TEXT NOT NULL DEFAULT 'order_payment',
     ADD COLUMN IF NOT EXISTS "payment_method" TEXT NOT NULL DEFAULT 'paystack',
     ADD COLUMN IF NOT EXISTS "verified_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "refunded_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "reconciliation_status" TEXT NOT NULL DEFAULT 'unreconciled',
     ADD COLUMN IF NOT EXISTS "reconciled_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "last_reconciliation_run_id" UUID,
     ADD COLUMN IF NOT EXISTS "discrepancy_type" TEXT,
     ADD COLUMN IF NOT EXISTS "discrepancy_notes" TEXT,
     ADD COLUMN IF NOT EXISTS "resolved_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "resolved_by_admin_id" UUID,
     ADD COLUMN IF NOT EXISTS "resolution_method" TEXT,
     ADD COLUMN IF NOT EXISTS "resolution_reason" TEXT`,
  `CREATE INDEX IF NOT EXISTS "payment_attempts_reconciliation_status_updated_at_idx"
     ON "payment_attempts"("reconciliation_status", "updated_at")`,
  `CREATE INDEX IF NOT EXISTS "payment_attempts_discrepancy_type_idx"
     ON "payment_attempts"("discrepancy_type")`,
  `CREATE INDEX IF NOT EXISTS "payment_attempts_transaction_type_created_at_idx"
     ON "payment_attempts"("transaction_type", "created_at")`,

  // 4. refunds idempotency, split-allocation & reconciliation tracking
  `ALTER TABLE "refunds"
     ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT,
     ADD COLUMN IF NOT EXISTS "payment_reference" TEXT,
     ADD COLUMN IF NOT EXISTS "external_refund_id" TEXT,
     ADD COLUMN IF NOT EXISTS "refund_channel" TEXT NOT NULL DEFAULT 'wallet',
     ADD COLUMN IF NOT EXISTS "wallet_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "external_amount_kobo" BIGINT NOT NULL DEFAULT 0,
     ADD COLUMN IF NOT EXISTS "reconciliation_status" TEXT NOT NULL DEFAULT 'unreconciled',
     ADD COLUMN IF NOT EXISTS "reconciled_at" TIMESTAMP(3),
     ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMP(3)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "refunds_idempotency_key_key"
     ON "refunds"("idempotency_key")`,
  `CREATE INDEX IF NOT EXISTS "refunds_payment_reference_idx"
     ON "refunds"("payment_reference")`,
  `CREATE INDEX IF NOT EXISTS "refunds_reconciliation_status_idx"
     ON "refunds"("reconciliation_status")`,

  // 5. Durable webhook idempotency & audit log table
  `CREATE TABLE IF NOT EXISTS "payment_webhook_events" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "event_key" TEXT NOT NULL,
     "provider" TEXT NOT NULL DEFAULT 'paystack',
     "event_type" TEXT NOT NULL,
     "provider_event_id" TEXT,
     "reference" TEXT,
     "signature_valid" BOOLEAN NOT NULL DEFAULT true,
     "processing_status" TEXT NOT NULL DEFAULT 'received',
     "attempt_count" INTEGER NOT NULL DEFAULT 1,
     "last_error" TEXT,
     "payload_sanitized" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "processed_at" TIMESTAMP(3),
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "payment_webhook_events_event_key_key"
     ON "payment_webhook_events"("event_key")`,
  `CREATE INDEX IF NOT EXISTS "payment_webhook_events_reference_created_at_idx"
     ON "payment_webhook_events"("reference", "created_at")`,
  `CREATE INDEX IF NOT EXISTS "payment_webhook_events_event_type_processing_status_idx"
     ON "payment_webhook_events"("event_type", "processing_status")`,
  `CREATE INDEX IF NOT EXISTS "payment_webhook_events_processing_status_created_at_idx"
     ON "payment_webhook_events"("processing_status", "created_at")`,

  // 6. Reconciliation run history table
  `CREATE TABLE IF NOT EXISTS "reconciliation_runs" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "run_code" TEXT NOT NULL,
     "run_type" TEXT NOT NULL DEFAULT 'scheduled',
     "status" TEXT NOT NULL DEFAULT 'running',
     "trigger_source" TEXT NOT NULL DEFAULT 'cron',
     "initiated_by_admin_id" UUID,
     "initiated_by_admin_name" TEXT NOT NULL DEFAULT 'System',
     "scope_params" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "completed_at" TIMESTAMP(3),
     "duration_ms" INTEGER,
     "examined_count" INTEGER NOT NULL DEFAULT 0,
     "reconciled_count" INTEGER NOT NULL DEFAULT 0,
     "unresolved_count" INTEGER NOT NULL DEFAULT 0,
     "discrepancies_detected_count" INTEGER NOT NULL DEFAULT 0,
     "auto_resolved_count" INTEGER NOT NULL DEFAULT 0,
     "manual_review_count" INTEGER NOT NULL DEFAULT 0,
     "error_message" TEXT,
     "summary" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "reconciliation_runs_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "reconciliation_runs_run_code_key"
     ON "reconciliation_runs"("run_code")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_runs_status_started_at_idx"
     ON "reconciliation_runs"("status", "started_at")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_runs_run_type_started_at_idx"
     ON "reconciliation_runs"("run_type", "started_at")`,

  // 7. Discrepancy tracking & controlled audit resolution table
  `CREATE TABLE IF NOT EXISTS "reconciliation_discrepancies" (
     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
     "run_id" UUID,
     "fingerprint" TEXT NOT NULL,
     "entity_type" TEXT NOT NULL,
     "entity_id" TEXT,
     "reference" TEXT,
     "order_id" UUID,
     "order_code" TEXT,
     "user_id" UUID,
     "discrepancy_type" TEXT NOT NULL,
     "severity" TEXT NOT NULL DEFAULT 'medium',
     "status" TEXT NOT NULL DEFAULT 'open',
     "internal_amount_kobo" BIGINT,
     "external_amount_kobo" BIGINT,
     "internal_status" TEXT,
     "external_status" TEXT,
     "currency" TEXT NOT NULL DEFAULT 'NGN',
     "summary" TEXT NOT NULL,
     "details" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "resolution_method" TEXT,
     "resolution_reason" TEXT,
     "resolved_by_admin_id" UUID,
     "resolved_by_admin_name" TEXT,
     "resolved_at" TIMESTAMP(3),
     "audit_trail" JSONB NOT NULL DEFAULT '[]'::jsonb,
     "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "reconciliation_discrepancies_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "reconciliation_discrepancies_fingerprint_key"
     ON "reconciliation_discrepancies"("fingerprint")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_discrepancies_status_severity_detected_at_idx"
     ON "reconciliation_discrepancies"("status", "severity", "detected_at")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_discrepancies_discrepancy_type_status_idx"
     ON "reconciliation_discrepancies"("discrepancy_type", "status")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_discrepancies_reference_idx"
     ON "reconciliation_discrepancies"("reference")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_discrepancies_order_id_idx"
     ON "reconciliation_discrepancies"("order_id")`,
  `CREATE INDEX IF NOT EXISTS "reconciliation_discrepancies_run_id_idx"
     ON "reconciliation_discrepancies"("run_id")`,
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'reconciliation_discrepancies_run_id_fkey'
     ) THEN
       ALTER TABLE "reconciliation_discrepancies"
         ADD CONSTRAINT "reconciliation_discrepancies_run_id_fkey"
         FOREIGN KEY ("run_id") REFERENCES "reconciliation_runs"("id")
         ON DELETE SET NULL ON UPDATE CASCADE;
     END IF;
   END $$`,
];

let schemaReadyPromise = null;

/**
 * Ensures payment integrity & reconciliation schema changes are applied in PostgreSQL.
 * Safe in unit tests (no-op if prisma.$executeRawUnsafe is not a function).
 */
export async function ensurePaymentIntegritySchemaReady() {
  if (typeof prisma?.$executeRawUnsafe !== "function") {
    return true;
  }
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      for (const sql of PAYMENT_INTEGRITY_DDL_STATEMENTS) {
        await prisma.$executeRawUnsafe(sql);
      }
      logger.info("Payment integrity & reconciliation schema verified/ensured in PostgreSQL");
      return true;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

export default { ensurePaymentIntegritySchemaReady };
