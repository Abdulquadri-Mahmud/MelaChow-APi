import "../config/env.js";
import prisma from "../config/prisma.js";

const DRY_RUN = process.argv.includes("--dry-run");
const SOURCE_MELACHOW = "MelaChow";

function calcBaseSplit(grossFeeKobo, commissionPct = 10) {
  const gross = Math.max(0, Math.round(Number(grossFeeKobo || 0)));
  const pct = Math.max(0, Math.min(100, Number(commissionPct ?? 10)));
  const melachowCommissionKobo = Math.min(gross, Math.round((gross * pct) / 100));
  return {
    grossFeeKobo: gross,
    melachowCommissionKobo,
    riderFeeKobo: Math.max(0, gross - melachowCommissionKobo),
    commissionPct: pct,
  };
}

async function fetchSamkaDelivery(externalDeliveryId) {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  const sourceKey = String(process.env.SAMKA_LOGISTICS_SOURCE_KEY || "");
  if (!baseUrl || !sourceKey || !externalDeliveryId) return null;
  try {
    const res = await fetch(`${baseUrl}/api/source-deliveries/${externalDeliveryId}?source=${SOURCE_MELACHOW}`, {
      headers: { "X-Logistics-Source-Key": sourceKey },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function run() {
  const configRow = await prisma.platformConfig.findFirst({ orderBy: { updatedAt: "desc" } }).catch(() => null);
  const commissionPct = Number(configRow?.independentRiderCommissionPct ?? 10);
  const adminWallet = await prisma.wallet.findFirst({
    where: { ownerModel: "Admin" },
    orderBy: { createdAt: "asc" },
  });
  if (!adminWallet) {
    throw new Error("Admin wallet not found in PostgreSQL.");
  }

  const deliveries = await prisma.logisticsDelivery.findMany({
    where: { externalStatus: 8 },
    include: {
      vendorOrder: {
        include: {
          userOrder: {
            include: {
              vendorDeliveryFees: true,
              walletTransactions: {
                where: { transactionType: "delivery_spread" },
                select: { id: true, reportingAmount: true, metadata: true },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  console.log(`Found ${deliveries.length} delivered Samka deliveries (dryRun=${DRY_RUN}).`);

  let updatedCount = 0;
  let skippedCount = 0;

  for (const delivery of deliveries) {
    const vendorOrder = delivery.vendorOrder;
    const order = vendorOrder?.userOrder;
    if (!order) {
      skippedCount += 1;
      continue;
    }

    if ((order.walletTransactions || []).length > 0) {
      console.log(`SKIP ${order.orderCode} — already has delivery_spread transaction.`);
      skippedCount += 1;
      continue;
    }

    const samkaJob = await fetchSamkaDelivery(delivery.externalDeliveryId);
    const grossFeeKobo = Number(
      vendorOrder.userOrder.vendorDeliveryFees?.find((f) => f.restaurantId === vendorOrder.restaurantId)?.deliveryFee ||
        order.deliveryFee ||
        0
    );
    const feeSplit = calcBaseSplit(grossFeeKobo, commissionPct);
    const rawFleetCommissionNaira = Number(samkaJob?.fleetCommission ?? 0);
    const fleetUsageShareKobo =
      Number.isFinite(rawFleetCommissionNaira) && rawFleetCommissionNaira > 0
        ? Math.min(feeSplit.riderFeeKobo, Math.round(rawFleetCommissionNaira * 100))
        : 0;
    const rawEstimatedEarningNaira = samkaJob?.estimatedEarning;
    const riderEarningKobo =
      rawEstimatedEarningNaira !== undefined &&
      rawEstimatedEarningNaira !== null &&
      Number.isFinite(Number(rawEstimatedEarningNaira))
        ? Math.max(0, Math.round(Number(rawEstimatedEarningNaira) * 100))
        : Math.max(0, feeSplit.riderFeeKobo - fleetUsageShareKobo);
    const totalPlatformDeliveryRevenueKobo = feeSplit.melachowCommissionKobo + fleetUsageShareKobo;
    const ownershipType = fleetUsageShareKobo > 0 ? "platform" : "independent";
    const resolvedRider = samkaJob?.rider || delivery.assignedRider || order.riderAssignment?.rider || null;

    console.log(
      `${DRY_RUN ? "DRY-RUN" : "BACKFILL"} ${order.orderCode} (${delivery.externalDeliveryId}): ` +
        `gross=₦${grossFeeKobo / 100}, commission=₦${feeSplit.melachowCommissionKobo / 100}, ` +
        `fleetUsage=₦${fleetUsageShareKobo / 100}, riderPayout=₦${riderEarningKobo / 100}, ` +
        `ownership=${ownershipType}, rider=${resolvedRider?.name || "N/A"}`
    );

    if (!DRY_RUN) {
      await prisma.$transaction(async (tx) => {
        if (totalPlatformDeliveryRevenueKobo > 0) {
          await tx.walletTransaction.create({
            data: {
              walletId: adminWallet.id,
              type: "credit",
              amount: 0,
              reportingAmount: totalPlatformDeliveryRevenueKobo,
              date: delivery.lastSyncedAt || order.updatedAt || order.createdAt,
              description: `Delivery spread (Samka ${ownershipType === "platform" ? "Fleet" : "Independent"}): ₦${(feeSplit.melachowCommissionKobo / 100).toFixed(0)} commission${fleetUsageShareKobo > 0 ? ` + ₦${(fleetUsageShareKobo / 100).toFixed(0)} fleet usage` : ""} | Rider payout ₦${(riderEarningKobo / 100).toFixed(0)}`,
              transactionType: "delivery_spread",
              orderId: order.id,
              metadata: {
                logisticsProvider: "samka",
                externalDeliveryId: delivery.externalDeliveryId,
                ownershipType,
                grossDeliveryFeeKobo: feeSplit.grossFeeKobo,
                samkaFundedRiderFeeKobo: feeSplit.riderFeeKobo,
                riderPayoutKobo: riderEarningKobo,
                riderCommissionKobo: feeSplit.melachowCommissionKobo,
                fleetUsageShareKobo,
                backfilled: true,
              },
            },
          });
        }

        const existingAssignment =
          order.riderAssignment && typeof order.riderAssignment === "object" ? order.riderAssignment : {};
        await tx.order.update({
          where: { id: order.id },
          data: {
            riderEarnings: riderEarningKobo,
            riderAssignment: {
              ...existingAssignment,
              ...(resolvedRider ? { rider: resolvedRider } : {}),
              settlement: {
                ...(existingAssignment.settlement || {}),
                settledAt: existingAssignment.settlement?.settledAt || (delivery.lastSyncedAt || new Date()).toISOString(),
                grossFeeKobo: feeSplit.grossFeeKobo,
                melachowCommissionKobo: feeSplit.melachowCommissionKobo,
                fleetUsageShareKobo,
                totalPlatformDeliveryRevenueKobo,
                riderFeeKobo: feeSplit.riderFeeKobo,
                riderEarningKobo,
                ownershipType,
                commissionPct: feeSplit.commissionPct,
                logisticsCreditsRiderWallet: true,
              },
            },
          },
        });
      });
    }

    updatedCount += 1;
  }

  console.log(`Done. ${DRY_RUN ? "Would backfill" : "Backfilled"}: ${updatedCount}, skipped: ${skippedCount}.`);
}

run()
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
