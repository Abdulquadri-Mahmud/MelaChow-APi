import prisma from "../../config/prisma.js";

const SOURCE_MELACHOW = "MelaChow";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_BATCH_SIZE = 100;

const isSamkaEnabled = () =>
  String(process.env.DELIVERY_PROVIDER || "melachow").trim().toLowerCase() === "samka";

const getSamkaSyncConfig = () => {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  const sourceKey = String(process.env.SAMKA_LOGISTICS_SOURCE_KEY || "");
  if (!baseUrl || !sourceKey) {
    throw new Error("SAMKA_LOGISTICS_BASE_URL and SAMKA_LOGISTICS_SOURCE_KEY are required");
  }
  return { baseUrl, sourceKey };
};

export const toSamkaBusinessRecord = (vendor) => {
  if (!vendor?.id) {
    throw new Error("Stable PostgreSQL vendor UUID is required for Samka business sync");
  }
  return {
    businessId: String(vendor.id),
    name: String(vendor.storeName || "").trim() || "MelaChow Restaurant",
    isActive: Boolean(vendor.active && vendor.isApproved && !vendor.suspended && !vendor.deletedAt),
  };
};

export async function syncSamkaBusinesses(records = []) {
  const normalized = (Array.isArray(records) ? records : [])
    .filter((entry) => entry && entry.businessId)
    .map((entry) => ({
      businessId: String(entry.businessId),
      name: String(entry.name || "").trim() || "MelaChow Restaurant",
      isActive: Boolean(entry.isActive),
    }));

  if (normalized.length === 0) {
    return { synced: 0, batches: 0, results: [] };
  }

  const { baseUrl, sourceKey } = getSamkaSyncConfig();
  const timeoutMs = Number(process.env.SAMKA_LOGISTICS_TIMEOUT_MS || 10000);
  const results = [];

  for (let i = 0; i < normalized.length; i += DEFAULT_BATCH_SIZE) {
    const batch = normalized.slice(i, i + DEFAULT_BATCH_SIZE);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(
        `${baseUrl}/api/source-deliveries/businesses?source=${SOURCE_MELACHOW}`,
        {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            "X-Logistics-Source-Key": sourceKey,
          },
          body: JSON.stringify(batch),
        }
      );
      const raw = await response.text();
      let body = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        // retain diagnostic text
      }
      if (!response.ok) {
        const error = new Error(`Samka business sync failed with status ${response.status}`);
        error.statusCode = response.status;
        error.responseBody = body;
        throw error;
      }
      results.push(body);
    } finally {
      clearTimeout(timeout);
    }
  }

  return { synced: normalized.length, batches: results.length, results };
}

export async function syncAllVendorsToSamka() {
  const vendors = await prisma.vendor.findMany({
    select: {
      id: true,
      storeName: true,
      active: true,
      isApproved: true,
      suspended: true,
      deletedAt: true,
    },
    orderBy: { createdAt: "asc" },
  });

  const records = vendors.map(toSamkaBusinessRecord);
  return syncSamkaBusinesses(records);
}

export async function syncVendorToSamkaById(vendorToken, { force = false } = {}) {
  if (!vendorToken) return { skipped: true, reason: "missing_vendor_id" };
  if (!force && !isSamkaEnabled()) return { skipped: true, reason: "samka_disabled" };
  if (!process.env.SAMKA_LOGISTICS_BASE_URL || !process.env.SAMKA_LOGISTICS_SOURCE_KEY) {
    return { skipped: true, reason: "samka_not_configured" };
  }

  const token = String(vendorToken).trim();
  const vendor = await prisma.vendor.findFirst({
    where: UUID_PATTERN.test(token)
      ? { id: token }
      : { legacyMongoId: token },
    select: {
      id: true,
      storeName: true,
      active: true,
      isApproved: true,
      suspended: true,
      deletedAt: true,
    },
  });

  if (!vendor) return { skipped: true, reason: "vendor_not_found" };
  return syncSamkaBusinesses([toSamkaBusinessRecord(vendor)]);
}

export function triggerSamkaVendorSync(vendorToken) {
  if (!vendorToken || !isSamkaEnabled()) return;
  syncVendorToSamkaById(vendorToken).catch((error) => {
    console.warn("[samka-business-sync] Failed to sync vendor to Samka:", vendorToken, error.message);
  });
}
