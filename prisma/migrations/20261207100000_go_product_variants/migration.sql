-- Add optional variants JSONB array to shopping_products for multi-size/multi-price Go Shop items
ALTER TABLE "shopping_products"
  ADD COLUMN IF NOT EXISTS "variants" JSONB NOT NULL DEFAULT '[]'::jsonb;
