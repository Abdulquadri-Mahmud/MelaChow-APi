ALTER TABLE "go_logistics_deliveries"
ADD COLUMN "melachow_commission_kobo" BIGINT;

UPDATE "go_logistics_deliveries"
SET "melachow_commission_kobo" = 0
WHERE "melachow_commission_kobo" IS NULL
  AND "external_delivery_id" IS NOT NULL
  AND "request_payload" IS NOT NULL;
