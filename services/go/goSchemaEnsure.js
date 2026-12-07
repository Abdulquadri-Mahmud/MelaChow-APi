import prisma from "../../config/prisma.js";

let variantsColumnReadyPromise = null;

/**
 * Ensures shopping_products.variants exists in PostgreSQL even if the server
 * booted via `node index.js` without running `prisma migrate deploy` first.
 */
export function ensureGoProductVariantsColumn() {
  if (!variantsColumnReadyPromise) {
    variantsColumnReadyPromise = prisma
      .$executeRawUnsafe(
        `ALTER TABLE "shopping_products" ADD COLUMN IF NOT EXISTS "variants" JSONB NOT NULL DEFAULT '[]'::jsonb;`
      )
      .catch((err) => {
        variantsColumnReadyPromise = null;
        console.warn("[GoSchema] Could not auto-ensure shopping_products.variants:", err?.message);
      });
  }
  return variantsColumnReadyPromise;
}
