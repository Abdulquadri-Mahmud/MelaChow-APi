-- CreateEnum
CREATE TYPE "GoAvailabilityStatus" AS ENUM ('available', 'limited', 'unavailable');

-- CreateEnum
CREATE TYPE "ShoppingItemType" AS ENUM ('CATALOGUE', 'CUSTOM_REQUEST');

-- CreateEnum
CREATE TYPE "ShoppingOrderStatus" AS ENUM ('pending_payment', 'manual_review', 'confirmed', 'assigned', 'shopping', 'awaiting_customer_approval', 'shopping_complete', 'rider_assigned', 'picked_up', 'in_transit', 'delivered', 'cancelled', 'refund_pending', 'refunded');

-- CreateEnum
CREATE TYPE "ShoppingAssignmentStatus" AS ENUM ('assigned', 'accepted', 'rejected', 'completed', 'reassigned');

-- CreateEnum
CREATE TYPE "ShoppingApprovalDecision" AS ENUM ('pending', 'approved', 'rejected', 'expired');

-- CreateEnum
CREATE TYPE "GoPaymentStatus" AS ENUM ('pending', 'paid', 'partially_refunded', 'refunded', 'failed');

-- CreateEnum
CREATE TYPE "ParcelOrderStatus" AS ENUM ('pending_payment', 'confirmed', 'rider_assigned', 'picked_up', 'in_transit', 'delivered', 'failed_pickup', 'failed_delivery', 'return_pending', 'returned', 'cancelled', 'refunded');

-- CreateEnum
CREATE TYPE "GoServiceType" AS ENUM ('SHOP', 'SEND');

-- AlterEnum
ALTER TYPE "AdminRole" ADD VALUE 'agent';

-- AlterTable
ALTER TABLE "payment_attempts" ADD COLUMN     "parcel_order_id" UUID,
ADD COLUMN     "shopping_order_id" UUID;

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "parcel_order_id" UUID,
ADD COLUMN     "shopping_order_id" UUID;

-- CreateTable
CREATE TABLE "shopping_categories" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "image" TEXT NOT NULL DEFAULT '',
    "parent_category_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_products" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "image" TEXT NOT NULL DEFAULT '',
    "category_id" UUID NOT NULL,
    "unit" TEXT NOT NULL,
    "brand" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_branches" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "coverage" JSONB NOT NULL DEFAULT '{}',
    "operational_status" TEXT NOT NULL DEFAULT 'active',
    "capacity" INTEGER NOT NULL DEFAULT 20,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_branches_pkey" PRIMARY KEY ("id")
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') THEN
    EXECUTE 'ALTER TABLE "shopping_branches" ADD COLUMN "location" geography(Point, 4326)';
    EXECUTE 'CREATE INDEX "shopping_branches_location_gist_idx" ON "shopping_branches" USING GIST ("location")';
  END IF;
END $$;

-- CreateTable
CREATE TABLE "branch_products" (
    "id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "price_kobo" BIGINT NOT NULL,
    "availability_status" "GoAvailabilityStatus" NOT NULL DEFAULT 'available',
    "availability_notes" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_profiles" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "branch_id" UUID,
    "phone" TEXT,
    "profile_image" TEXT,
    "account_status" TEXT NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_orders" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "branch_id" UUID,
    "order_reference" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "status" "ShoppingOrderStatus" NOT NULL DEFAULT 'pending_payment',
    "payment_status" "GoPaymentStatus" NOT NULL DEFAULT 'pending',
    "subtotal_estimate_kobo" BIGINT NOT NULL DEFAULT 0,
    "authorised_shopping_budget_kobo" BIGINT NOT NULL DEFAULT 0,
    "actual_purchase_amount_kobo" BIGINT NOT NULL DEFAULT 0,
    "service_fee_kobo" BIGINT NOT NULL DEFAULT 0,
    "delivery_fee_kobo" BIGINT NOT NULL DEFAULT 0,
    "total_paid_kobo" BIGINT NOT NULL DEFAULT 0,
    "amount_refunded_kobo" BIGINT NOT NULL DEFAULT 0,
    "delivery_address" JSONB NOT NULL,
    "customer_instructions" TEXT NOT NULL DEFAULT '',
    "assigned_agent_id" UUID,
    "logistics_delivery_id" UUID,
    "pickup_verified_at" TIMESTAMP(3),
    "delivery_verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_order_items" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "product_id" UUID,
    "item_name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "preferred_brand" TEXT,
    "requested_quantity" DECIMAL(10,3) NOT NULL,
    "approved_quantity" DECIMAL(10,3),
    "purchased_quantity" DECIMAL(10,3),
    "estimated_unit_price_kobo" BIGINT,
    "actual_unit_price_kobo" BIGINT,
    "actual_total_kobo" BIGINT,
    "availability_status" "GoAvailabilityStatus" NOT NULL DEFAULT 'available',
    "item_type" "ShoppingItemType" NOT NULL,
    "image" TEXT,
    "customer_instructions" TEXT NOT NULL DEFAULT '',
    "product_snapshot" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_assignments" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "assigned_by" UUID,
    "assignment_status" "ShoppingAssignmentStatus" NOT NULL DEFAULT 'assigned',
    "assigned_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "shopping_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_approvals" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "shopping_order_item_id" UUID,
    "approval_type" TEXT NOT NULL,
    "previous_value" JSONB NOT NULL,
    "proposed_value" JSONB NOT NULL,
    "customer_decision" "ShoppingApprovalDecision" NOT NULL DEFAULT 'pending',
    "customer_id" UUID NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responded_at" TIMESTAMP(3),
    "expiry_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_receipts" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "receipt_image" TEXT NOT NULL,
    "receipt_reference" TEXT,
    "purchase_amount_kobo" BIGINT NOT NULL,
    "uploaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shopping_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_transactions" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "agent_id" UUID,
    "transaction_type" TEXT NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "direction" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "payment_method" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shopping_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopping_floats" (
    "id" UUID NOT NULL,
    "shopping_order_id" UUID NOT NULL,
    "agent_profile_id" UUID NOT NULL,
    "amount_allocated_kobo" BIGINT NOT NULL,
    "amount_spent_kobo" BIGINT NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'allocated',
    "reference" TEXT NOT NULL,
    "allocated_by" UUID,
    "allocated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reconciled_at" TIMESTAMP(3),
    "notes" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "shopping_floats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "parcel_orders" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "order_reference" TEXT NOT NULL,
    "status" "ParcelOrderStatus" NOT NULL DEFAULT 'pending_payment',
    "payment_status" "GoPaymentStatus" NOT NULL DEFAULT 'pending',
    "sender_name" TEXT NOT NULL,
    "sender_phone" TEXT NOT NULL,
    "pickup_address" JSONB NOT NULL,
    "pickup_instructions" TEXT NOT NULL DEFAULT '',
    "recipient_name" TEXT NOT NULL,
    "recipient_phone" TEXT NOT NULL,
    "destination_address" JSONB NOT NULL,
    "delivery_instructions" TEXT NOT NULL DEFAULT '',
    "parcel_description" TEXT NOT NULL,
    "image" TEXT,
    "parcel_size" TEXT NOT NULL,
    "weight_grams" INTEGER NOT NULL,
    "dimensions" JSONB NOT NULL DEFAULT '{}',
    "special_handling" TEXT NOT NULL DEFAULT '',
    "restrictions_accepted_at" TIMESTAMP(3) NOT NULL,
    "restrictions_policy_version" TEXT NOT NULL,
    "quoted_distance_meters" INTEGER NOT NULL,
    "pricing_breakdown" JSONB NOT NULL,
    "quoted_total_kobo" BIGINT NOT NULL,
    "service_fee_kobo" BIGINT NOT NULL,
    "delivery_fee_kobo" BIGINT NOT NULL,
    "assigned_rider_id" UUID,
    "logistics_delivery_id" UUID,
    "pickup_verified_at" TIMESTAMP(3),
    "delivery_verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "parcel_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "go_logistics_deliveries" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'samka',
    "source" TEXT NOT NULL DEFAULT 'MelaChow',
    "source_order_id" TEXT NOT NULL,
    "source_order_reference" TEXT NOT NULL,
    "shopping_order_id" UUID,
    "parcel_order_id" UUID,
    "external_delivery_id" UUID,
    "external_status" INTEGER,
    "dispatch_status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_attempt_at" TIMESTAMP(3),
    "last_synced_at" TIMESTAMP(3),
    "last_error" TEXT,
    "request_payload" JSONB,
    "response_payload" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "go_logistics_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "go_audit_events" (
    "id" UUID NOT NULL,
    "actor_id" UUID,
    "actor_role" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "go_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "go_pricing_policies" (
    "id" UUID NOT NULL,
    "service" "GoServiceType" NOT NULL,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "base_fee_kobo" BIGINT,
    "included_distance_meters" INTEGER,
    "per_kilometer_fee_kobo" BIGINT,
    "minimum_fee_kobo" BIGINT,
    "maximum_fee_kobo" BIGINT,
    "service_fee_kobo" BIGINT,
    "maximum_weight_grams" INTEGER,
    "maximum_dimensions" JSONB,
    "prohibited_items" JSONB NOT NULL DEFAULT '[]',
    "restricted_items" JSONB NOT NULL DEFAULT '[]',
    "restrictions_policy_version" TEXT NOT NULL DEFAULT '1',
    "updated_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "go_pricing_policies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shopping_categories_slug_key" ON "shopping_categories"("slug");

-- CreateIndex
CREATE INDEX "shopping_categories_parent_category_id_sort_order_idx" ON "shopping_categories"("parent_category_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "shopping_products_slug_key" ON "shopping_products"("slug");

-- CreateIndex
CREATE INDEX "shopping_products_category_id_is_active_idx" ON "shopping_products"("category_id", "is_active");

-- CreateIndex
CREATE INDEX "shopping_products_name_idx" ON "shopping_products"("name");

-- CreateIndex
CREATE INDEX "shopping_branches_operational_status_idx" ON "shopping_branches"("operational_status");

-- CreateIndex
CREATE INDEX "branch_products_branch_id_availability_status_idx" ON "branch_products"("branch_id", "availability_status");

-- CreateIndex
CREATE UNIQUE INDEX "branch_products_branch_id_product_id_key" ON "branch_products"("branch_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_profiles_admin_id_key" ON "agent_profiles"("admin_id");

-- CreateIndex
CREATE INDEX "agent_profiles_branch_id_account_status_idx" ON "agent_profiles"("branch_id", "account_status");

-- CreateIndex
CREATE UNIQUE INDEX "shopping_orders_order_reference_key" ON "shopping_orders"("order_reference");

-- CreateIndex
CREATE UNIQUE INDEX "shopping_orders_idempotency_key_key" ON "shopping_orders"("idempotency_key");

-- CreateIndex
CREATE INDEX "shopping_orders_customer_id_created_at_idx" ON "shopping_orders"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "shopping_orders_branch_id_status_idx" ON "shopping_orders"("branch_id", "status");

-- CreateIndex
CREATE INDEX "shopping_orders_assigned_agent_id_status_idx" ON "shopping_orders"("assigned_agent_id", "status");

-- CreateIndex
CREATE INDEX "shopping_order_items_shopping_order_id_idx" ON "shopping_order_items"("shopping_order_id");

-- CreateIndex
CREATE INDEX "shopping_order_items_product_id_idx" ON "shopping_order_items"("product_id");

-- CreateIndex
CREATE INDEX "shopping_assignments_agent_id_assignment_status_idx" ON "shopping_assignments"("agent_id", "assignment_status");

-- CreateIndex
CREATE INDEX "shopping_assignments_shopping_order_id_assigned_at_idx" ON "shopping_assignments"("shopping_order_id", "assigned_at");

-- CreateIndex
CREATE INDEX "shopping_approvals_shopping_order_id_customer_decision_idx" ON "shopping_approvals"("shopping_order_id", "customer_decision");

-- CreateIndex
CREATE INDEX "shopping_approvals_customer_id_customer_decision_idx" ON "shopping_approvals"("customer_id", "customer_decision");

-- CreateIndex
CREATE INDEX "shopping_receipts_shopping_order_id_uploaded_at_idx" ON "shopping_receipts"("shopping_order_id", "uploaded_at");

-- CreateIndex
CREATE UNIQUE INDEX "shopping_transactions_reference_key" ON "shopping_transactions"("reference");

-- CreateIndex
CREATE INDEX "shopping_transactions_shopping_order_id_created_at_idx" ON "shopping_transactions"("shopping_order_id", "created_at");

-- CreateIndex
CREATE INDEX "shopping_transactions_agent_id_created_at_idx" ON "shopping_transactions"("agent_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shopping_floats_reference_key" ON "shopping_floats"("reference");

-- CreateIndex
CREATE INDEX "shopping_floats_agent_profile_id_status_allocated_at_idx" ON "shopping_floats"("agent_profile_id", "status", "allocated_at");

-- CreateIndex
CREATE INDEX "shopping_floats_shopping_order_id_allocated_at_idx" ON "shopping_floats"("shopping_order_id", "allocated_at");

-- CreateIndex
CREATE UNIQUE INDEX "parcel_orders_order_reference_key" ON "parcel_orders"("order_reference");

-- CreateIndex
CREATE INDEX "parcel_orders_customer_id_created_at_idx" ON "parcel_orders"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "parcel_orders_status_created_at_idx" ON "parcel_orders"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "go_logistics_deliveries_source_order_id_key" ON "go_logistics_deliveries"("source_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "go_logistics_deliveries_shopping_order_id_key" ON "go_logistics_deliveries"("shopping_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "go_logistics_deliveries_parcel_order_id_key" ON "go_logistics_deliveries"("parcel_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "go_logistics_deliveries_external_delivery_id_key" ON "go_logistics_deliveries"("external_delivery_id");

-- CreateIndex
CREATE INDEX "go_logistics_deliveries_dispatch_status_next_attempt_at_idx" ON "go_logistics_deliveries"("dispatch_status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "go_logistics_deliveries_provider_source_order_id_key" ON "go_logistics_deliveries"("provider", "source_order_id");

-- CreateIndex
CREATE INDEX "go_audit_events_entity_type_entity_id_created_at_idx" ON "go_audit_events"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE INDEX "go_audit_events_actor_id_created_at_idx" ON "go_audit_events"("actor_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "go_pricing_policies_service_key" ON "go_pricing_policies"("service");

-- CreateIndex
CREATE INDEX "payment_attempts_shopping_order_id_idx" ON "payment_attempts"("shopping_order_id");

-- CreateIndex
CREATE INDEX "payment_attempts_parcel_order_id_idx" ON "payment_attempts"("parcel_order_id");

-- CreateIndex
CREATE INDEX "transactions_shopping_order_id_idx" ON "transactions"("shopping_order_id");

-- CreateIndex
CREATE INDEX "transactions_parcel_order_id_idx" ON "transactions"("parcel_order_id");

-- AddForeignKey
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_parcel_order_id_fkey" FOREIGN KEY ("parcel_order_id") REFERENCES "parcel_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_parcel_order_id_fkey" FOREIGN KEY ("parcel_order_id") REFERENCES "parcel_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_categories" ADD CONSTRAINT "shopping_categories_parent_category_id_fkey" FOREIGN KEY ("parent_category_id") REFERENCES "shopping_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_products" ADD CONSTRAINT "shopping_products_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "shopping_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branch_products" ADD CONSTRAINT "branch_products_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "shopping_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branch_products" ADD CONSTRAINT "branch_products_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "shopping_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "shopping_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_orders" ADD CONSTRAINT "shopping_orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_orders" ADD CONSTRAINT "shopping_orders_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "shopping_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_orders" ADD CONSTRAINT "shopping_orders_assigned_agent_id_fkey" FOREIGN KEY ("assigned_agent_id") REFERENCES "admins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_order_items" ADD CONSTRAINT "shopping_order_items_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_assignments" ADD CONSTRAINT "shopping_assignments_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_assignments" ADD CONSTRAINT "shopping_assignments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "shopping_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_assignments" ADD CONSTRAINT "shopping_assignments_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_assignments" ADD CONSTRAINT "shopping_assignments_assigned_by_fkey" FOREIGN KEY ("assigned_by") REFERENCES "admins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_approvals" ADD CONSTRAINT "shopping_approvals_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_approvals" ADD CONSTRAINT "shopping_approvals_shopping_order_item_id_fkey" FOREIGN KEY ("shopping_order_item_id") REFERENCES "shopping_order_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_receipts" ADD CONSTRAINT "shopping_receipts_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_receipts" ADD CONSTRAINT "shopping_receipts_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "admins"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_transactions" ADD CONSTRAINT "shopping_transactions_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_transactions" ADD CONSTRAINT "shopping_transactions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "admins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_floats" ADD CONSTRAINT "shopping_floats_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_floats" ADD CONSTRAINT "shopping_floats_agent_profile_id_fkey" FOREIGN KEY ("agent_profile_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shopping_floats" ADD CONSTRAINT "shopping_floats_allocated_by_fkey" FOREIGN KEY ("allocated_by") REFERENCES "admins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "parcel_orders" ADD CONSTRAINT "parcel_orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "go_logistics_deliveries" ADD CONSTRAINT "go_logistics_deliveries_shopping_order_id_fkey" FOREIGN KEY ("shopping_order_id") REFERENCES "shopping_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "go_logistics_deliveries" ADD CONSTRAINT "go_logistics_deliveries_parcel_order_id_fkey" FOREIGN KEY ("parcel_order_id") REFERENCES "parcel_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;


