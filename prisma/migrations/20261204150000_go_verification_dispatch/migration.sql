ALTER TABLE "go_logistics_deliveries"
ADD COLUMN "assigned_rider_id" TEXT;

CREATE TABLE "go_verification_codes" (
    "id" UUID NOT NULL,
    "source_order_id" UUID NOT NULL,
    "service" "GoServiceType" NOT NULL,
    "code_type" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "assigned_rider_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "issued_by" UUID,
    "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validation_at" TIMESTAMP(3),
    "verified_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    CONSTRAINT "go_verification_codes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "go_verification_order_code_issued_idx"
ON "go_verification_codes"("source_order_id", "code_type", "issued_at");

CREATE INDEX "go_verification_expiry_verify_idx"
ON "go_verification_codes"("expires_at", "verified_at");
