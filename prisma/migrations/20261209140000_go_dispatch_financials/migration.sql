ALTER TABLE "go_logistics_deliveries"
ADD COLUMN "dispatch_cost_kobo" BIGINT,
ADD COLUMN "rider_earning_kobo" BIGINT,
ADD COLUMN "rider_commission_kobo" BIGINT,
ADD COLUMN "fleet_commission_kobo" BIGINT,
ADD COLUMN "cost_confirmed_at" TIMESTAMP(3);

WITH completed_costs AS (
  SELECT DISTINCT ON ("external_delivery_id")
    "external_delivery_id",
    "created_at",
    "payload" #>> '{data,finalFee}' AS "final_fee",
    "payload" #>> '{data,riderEarning}' AS "rider_earning",
    "payload" #>> '{data,riderCommission}' AS "rider_commission",
    "payload" #>> '{data,fleetCommissionAmount}' AS "fleet_commission"
  FROM "logistics_callback_events"
  WHERE "event_type" = 'delivery.completed'
    AND "external_delivery_id" IS NOT NULL
    AND COALESCE("payload" #>> '{data,finalFee}', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
  ORDER BY "external_delivery_id", "created_at" DESC
)
UPDATE "go_logistics_deliveries" AS delivery
SET
  "dispatch_cost_kobo" = ROUND(completed_costs."final_fee"::numeric * 100)::bigint,
  "rider_earning_kobo" = CASE
    WHEN completed_costs."rider_earning" ~ '^[0-9]+([.][0-9]{1,2})?$'
      THEN ROUND(completed_costs."rider_earning"::numeric * 100)::bigint
    ELSE NULL
  END,
  "rider_commission_kobo" = CASE
    WHEN completed_costs."rider_commission" ~ '^[0-9]+([.][0-9]{1,2})?$'
      THEN ROUND(completed_costs."rider_commission"::numeric * 100)::bigint
    ELSE NULL
  END,
  "fleet_commission_kobo" = CASE
    WHEN completed_costs."fleet_commission" ~ '^[0-9]+([.][0-9]{1,2})?$'
      THEN ROUND(completed_costs."fleet_commission"::numeric * 100)::bigint
    ELSE NULL
  END,
  "cost_confirmed_at" = completed_costs."created_at"
FROM completed_costs
WHERE delivery."external_delivery_id" = completed_costs."external_delivery_id";
