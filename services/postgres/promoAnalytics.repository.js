import prisma from "../../config/prisma.js";
import { aggregateCampaignMetrics } from "./promoBudget.js";
import { getReferralConfig } from "../referral.service.js";
import { computeReferralBudgetStatus } from "../../utils/referralConfig.js";

const legacy = (row) => row?.legacyMongoId || row?.id;

const isExcludedOrder = (order) => {
  if (!order) return false;
  return (
    order.orderStatus === "cancelled" ||
    order.paymentStatus === "failed" ||
    order.paymentStatus === "refunded"
  );
};

const initTypeBucket = (type, label, fundedBy) => ({
  type,
  label,
  fundedBy,
  campaignCount: 0,
  activeCount: 0,
  exhaustedCount: 0,
  totalBudget: 0,
  totalSpent: 0,
  totalRemaining: 0,
  totalUses: 0,
  uniqueCustomersCount: 0,
  newCustomersAcquiredCount: 0,
  returningCustomersCount: 0,
  costPerAcquiredCustomer: 0,
  attributedGmv: 0,
  _uniqueKeys: new Set(),
  _acquiredKeys: new Set(),
});

const finalizeBucket = (bucket) => {
  const uniqueCustomersCount = bucket._uniqueKeys.size;
  const newCustomersAcquiredCount = bucket._acquiredKeys.size;
  const returningCustomersCount = Math.max(0, uniqueCustomersCount - newCustomersAcquiredCount);
  const costPerAcquiredCustomer =
    newCustomersAcquiredCount > 0
      ? Number((bucket.totalSpent / newCustomersAcquiredCount).toFixed(2))
      : 0;
  const utilizationPercent =
    bucket.totalBudget > 0
      ? Math.min(100, Number(((bucket.totalSpent / bucket.totalBudget) * 100).toFixed(1)))
      : null;

  return {
    type: bucket.type,
    label: bucket.label,
    fundedBy: bucket.fundedBy,
    campaignCount: bucket.campaignCount,
    activeCount: bucket.activeCount,
    exhaustedCount: bucket.exhaustedCount,
    totalBudget: Number(bucket.totalBudget.toFixed(2)),
    totalSpent: Number(bucket.totalSpent.toFixed(2)),
    totalRemaining: Number(bucket.totalRemaining.toFixed(2)),
    utilizationPercent,
    totalUses: bucket.totalUses,
    uniqueCustomersCount,
    newCustomersAcquiredCount,
    returningCustomersCount,
    costPerAcquiredCustomer,
    attributedGmv: Number(bucket.attributedGmv.toFixed(2)),
  };
};

export const promoAnalyticsRepository = {
  async getUnifiedAnalytics({ type = "ALL", status = "ALL", fundedBy = "ALL", search = "" } = {}) {
    const [discounts, platformPromos, vendorPromos, referralConfig, peerAttributions, peerCredits] = await Promise.all([
      prisma.discount.findMany({
        include: {
          vendor: { select: { id: true, legacyMongoId: true, storeName: true } },
          usages: {
            include: {
              order: {
                select: {
                  id: true,
                  paymentStatus: true,
                  orderStatus: true,
                  total: true,
                  appliedDiscount: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.freeDeliveryPromo.findMany({
        include: {
          claims: {
            include: {
              order: {
                select: {
                  id: true,
                  paymentStatus: true,
                  orderStatus: true,
                  total: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.vendorDeliveryPromo.findMany({
        include: {
          vendor: { select: { id: true, legacyMongoId: true, storeName: true } },
          claims: {
            include: {
              order: {
                select: {
                  id: true,
                  paymentStatus: true,
                  orderStatus: true,
                  total: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      getReferralConfig().catch(() => null),
      prisma.referralAttribution
        .findMany({
          where: { status: "rewarded" },
          select: {
            id: true,
            referrerUserId: true,
            refereeUserId: true,
            qualifyingOrderId: true,
            qualifyingSubtotalKobo: true,
            referrerRewardKobo: true,
            refereeRewardKobo: true,
            rewardedAt: true,
            createdAt: true,
          },
        })
        .catch(() => []),
      prisma.rewardCreditLedger
        .findMany({
          where: {
            source: { in: ["referral_referrer", "referral_referee"] },
            status: { not: "revoked" },
          },
          select: { originalAmountKobo: true, remainingAmountKobo: true },
        })
        .catch(() => []),
    ]);

    const allCampaigns = [];
    const byTypeMap = {
      PEER_REFERRAL: initTypeBucket("PEER_REFERRAL", "Refer & Earn (User-to-User)", "PLATFORM"),
      REFERRAL: initTypeBucket("REFERRAL", "Acquisition / Influencer Codes", "PLATFORM"),
      COUPON: initTypeBucket("COUPON", "Coupons & Promo Codes", "MIXED"),
      PLATFORM_DELIVERY: initTypeBucket("PLATFORM_DELIVERY", "Platform Delivery Promos", "PLATFORM"),
      VENDOR_DELIVERY: initTypeBucket("VENDOR_DELIVERY", "Vendor Delivery Promos", "VENDOR"),
    };

    const globalUniqueKeys = new Set();
    const globalAcquiredKeys = new Set();
    let globalTotalBudget = 0;
    let globalTotalSpent = 0;
    let globalTotalRemaining = 0;
    let globalPlatformBudget = 0;
    let globalPlatformSpent = 0;
    let globalVendorBudget = 0;
    let globalVendorSpent = 0;
    let globalTotalUses = 0;
    let globalAttributedGmv = 0;
    let globalActiveCount = 0;
    let globalExhaustedCount = 0;

    const recordIntoAggregates = (campaign, redemptions) => {
      const bucket = byTypeMap[campaign.promoType];
      if (bucket) {
        bucket.campaignCount += 1;
        if (campaign.statusLabel === "ACTIVE") bucket.activeCount += 1;
        if (campaign.statusLabel === "EXHAUSTED") bucket.exhaustedCount += 1;
        if (campaign.totalBudget != null) bucket.totalBudget += campaign.totalBudget;
        bucket.totalSpent += campaign.spentAmount;
        if (campaign.remainingBudget != null) bucket.totalRemaining += campaign.remainingBudget;
        bucket.totalUses += campaign.totalUses;
        bucket.attributedGmv += campaign.attributedGmv;
      }

      if (campaign.statusLabel === "ACTIVE") globalActiveCount += 1;
      if (campaign.statusLabel === "EXHAUSTED") globalExhaustedCount += 1;
      if (campaign.totalBudget != null) {
        globalTotalBudget += campaign.totalBudget;
        if (campaign.fundedBy === "PLATFORM") globalPlatformBudget += campaign.totalBudget;
        else globalVendorBudget += campaign.totalBudget;
      }
      globalTotalSpent += campaign.spentAmount;
      if (campaign.fundedBy === "PLATFORM") globalPlatformSpent += campaign.spentAmount;
      else globalVendorSpent += campaign.spentAmount;

      if (campaign.remainingBudget != null) globalTotalRemaining += campaign.remainingBudget;
      globalTotalUses += campaign.totalUses;
      globalAttributedGmv += campaign.attributedGmv;

      for (const r of redemptions) {
        const key = r.userId || r.phoneHash || r.hashedDeviceId || r.orderId || null;
        if (!key) continue;
        const normalizedKey = String(key);
        globalUniqueKeys.add(normalizedKey);
        if (bucket) bucket._uniqueKeys.add(normalizedKey);
        if (r.isNewCustomer) {
          globalAcquiredKeys.add(normalizedKey);
          if (bucket) bucket._acquiredKeys.add(normalizedKey);
        }
      }
    };

    // 1. Discounts (REFERRAL & COUPON)
    for (const row of discounts) {
      const promoType = String(row.campaignType || "COUPON").toUpperCase() === "REFERRAL" ? "REFERRAL" : "COUPON";
      const validRedemptions = (row.usages || [])
        .filter((u) => !isExcludedOrder(u.order))
        .map((u) => ({
          userId: u.userId,
          phoneHash: u.phoneHash,
          hashedDeviceId: u.hashedDeviceId,
          orderId: u.orderId,
          amountKobo:
            Number(u.discountAmount || 0) > 0
              ? Number(u.discountAmount)
              : Math.round(Number(u.order?.appliedDiscount?.amount || 0) * 100),
          orderTotalKobo:
            Number(u.orderTotal || 0) > 0
              ? Number(u.orderTotal)
              : Number(u.order?.total || 0),
          isNewCustomer: Boolean(u.isNewCustomer),
        }));

      const perUseKobo =
        row.perUseAmount != null
          ? Number(row.perUseAmount)
          : row.type === "FIXED"
            ? Number(row.value || 0)
            : row.maxDiscountAmount != null
              ? Number(row.maxDiscountAmount)
              : null;

      const metrics = aggregateCampaignMetrics({
        totalBudgetKobo: row.totalBudget == null ? null : Number(row.totalBudget),
        spentAmountKobo: Number(row.spentAmount || 0),
        perUseKobo,
        usageLimit: row.usageLimit,
        isActive: row.isActive,
        exhaustedAt: row.exhaustedAt,
        redemptions: validRedemptions,
      });

      const campaign = {
        id: legacy(row),
        sourceModel: "Discount",
        promoType,
        code: row.code,
        name: row.description || row.code,
        fundedBy: row.fundedBy || (promoType === "REFERRAL" ? "PLATFORM" : "PLATFORM"),
        scope: row.scope,
        discountType: row.type,
        discountValue: row.type === "FIXED" ? Number(row.value || 0) / 100 : Number(row.value || 0),
        vendorName: row.vendor?.storeName || null,
        isActive: row.isActive,
        startsAt: row.startDate,
        endsAt: row.endDate,
        exhaustedAt: row.exhaustedAt,
        createdAt: row.createdAt,
        usageLimit: row.usageLimit,
        usageCount: row.usageCount,
        ...metrics,
      };

      allCampaigns.push(campaign);
      recordIntoAggregates(campaign, validRedemptions);
    }

    // 2. Platform Free Delivery Promos
    for (const row of platformPromos) {
      const validRedemptions = (row.claims || [])
        .filter((c) => !isExcludedOrder(c.order))
        .map((c) => ({
          userId: c.userId,
          phoneHash: c.phoneHash,
          hashedDeviceId: c.hashedDeviceId,
          orderId: c.orderId,
          amountKobo:
            Number(c.waivedAmount || 0) > 0
              ? Number(c.waivedAmount)
              : Math.round(Number(c.metadata?.deliveryFeeWaived || 0) * 100),
          orderTotalKobo:
            Number(c.orderTotal || 0) > 0
              ? Number(c.orderTotal)
              : Number(c.order?.total || 0),
          isNewCustomer: Boolean(c.isNewCustomer),
        }));

      const metrics = aggregateCampaignMetrics({
        totalBudgetKobo: row.totalBudget == null ? null : Number(row.totalBudget),
        spentAmountKobo: Number(row.spentAmount || 0),
        perUseKobo: row.estimatedFeePerOrder == null ? null : Number(row.estimatedFeePerOrder),
        usageLimit: row.maxOrders,
        isActive: row.isActive,
        exhaustedAt: row.exhaustedAt,
        redemptions: validRedemptions,
      });

      const campaign = {
        id: legacy(row),
        sourceModel: "FreeDeliveryPromo",
        promoType: "PLATFORM_DELIVERY",
        code: null,
        name: row.metadata?.name || "Platform Free Delivery",
        fundedBy: "PLATFORM",
        scope: "DELIVERY_FEE",
        discountType: "FREE_DELIVERY",
        discountValue: row.estimatedFeePerOrder != null ? Number(row.estimatedFeePerOrder) / 100 : null,
        vendorName: "All Vendors",
        isActive: row.isActive,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        exhaustedAt: row.exhaustedAt,
        createdAt: row.createdAt,
        usageLimit: row.maxOrders,
        usageCount: row.usedOrders,
        ...metrics,
      };

      allCampaigns.push(campaign);
      recordIntoAggregates(campaign, validRedemptions);
    }

    // 3. Vendor Delivery Promos
    for (const row of vendorPromos) {
      const validRedemptions = (row.claims || [])
        .filter((c) => !isExcludedOrder(c.order))
        .map((c) => ({
          userId: c.userId,
          phoneHash: c.phoneHash,
          hashedDeviceId: c.hashedDeviceId,
          orderId: c.orderId,
          amountKobo:
            Number(c.waivedAmount || 0) > 0
              ? Number(c.waivedAmount)
              : Math.round(Number(c.metadata?.deliveryFeeWaived || 0) * 100),
          orderTotalKobo:
            Number(c.orderTotal || 0) > 0
              ? Number(c.orderTotal)
              : Number(c.order?.total || 0),
          isNewCustomer: Boolean(c.isNewCustomer),
        }));

      const metrics = aggregateCampaignMetrics({
        totalBudgetKobo: row.totalBudget == null ? null : Number(row.totalBudget),
        spentAmountKobo: Number(row.spentAmount || 0),
        perUseKobo: row.estimatedFeePerOrder == null ? null : Number(row.estimatedFeePerOrder),
        usageLimit: row.maxOrders,
        isActive: row.isActive,
        exhaustedAt: row.exhaustedAt,
        redemptions: validRedemptions,
      });

      const campaign = {
        id: legacy(row),
        sourceModel: "VendorDeliveryPromo",
        promoType: "VENDOR_DELIVERY",
        code: null,
        name: row.vendor?.storeName ? `${row.vendor.storeName} Free Delivery` : "Vendor Delivery Promo",
        fundedBy: "VENDOR",
        scope: "DELIVERY_FEE",
        discountType: "FREE_DELIVERY",
        discountValue: row.estimatedFeePerOrder != null ? Number(row.estimatedFeePerOrder) / 100 : null,
        vendorName: row.vendor?.storeName || null,
        isActive: row.isActive,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        exhaustedAt: row.exhaustedAt,
        createdAt: row.createdAt,
        usageLimit: row.maxOrders,
        usageCount: row.usedOrders,
        ...metrics,
      };

      allCampaigns.push(campaign);
      recordIntoAggregates(campaign, validRedemptions);
    }

    // 4. Peer-to-Peer Refer & Earn Program (from /admin/referrals)
    if (referralConfig) {
      const committedKobo = peerCredits.reduce((s, c) => s + Number(c.originalAmountKobo || 0), 0);
      const budgetStatus = computeReferralBudgetStatus(referralConfig, committedKobo);
      const peerRedemptions = peerAttributions.map((a) => ({
        userId: a.refereeUserId,
        orderId: a.qualifyingOrderId || a.id,
        amountKobo: Number(a.referrerRewardKobo || 0) + Number(a.refereeRewardKobo || 0),
        orderTotalKobo: Number(a.qualifyingSubtotalKobo || 0),
        isNewCustomer: true,
      }));
      const peerMetrics = aggregateCampaignMetrics({
        totalBudgetKobo:
          budgetStatus.totalBudgetNaira != null ? Math.round(budgetStatus.totalBudgetNaira * 100) : null,
        spentAmountKobo: committedKobo,
        perUseKobo: Math.round(budgetStatus.perReferralRewardNaira * 100),
        usageLimit: budgetStatus.targetAcquisitions,
        isActive: Boolean(referralConfig.enabled) && !budgetStatus.isBudgetExhausted,
        exhaustedAt: budgetStatus.isBudgetExhausted ? new Date() : null,
        redemptions: peerRedemptions,
      });

      const peerCampaign = {
        id: "peer-refer-and-earn",
        sourceModel: "ReferralProgram",
        promoType: "PEER_REFERRAL",
        code: "REFER & EARN",
        name:
          referralConfig.rewardMode === "two_sided"
            ? `Refer & Earn (₦${referralConfig.referrerRewardNaira} referrer + ₦${referralConfig.refereeRewardNaira} friend)`
            : `Refer & Earn (₦${referralConfig.referrerRewardNaira} credit to referrer)`,
        fundedBy: "PLATFORM",
        scope: "GLOBAL_ORDER",
        discountType: "REWARD_CREDIT",
        discountValue: budgetStatus.perReferralRewardNaira,
        vendorName: "All Users (Peer Codes)",
        isActive: Boolean(referralConfig.enabled),
        startsAt: null,
        endsAt: null,
        exhaustedAt: budgetStatus.isBudgetExhausted ? new Date() : null,
        createdAt: new Date(),
        usageLimit: budgetStatus.targetAcquisitions,
        usageCount: peerRedemptions.length,
        ...peerMetrics,
      };

      allCampaigns.push(peerCampaign);
      recordIntoAggregates(peerCampaign, peerRedemptions);
    }

    // Apply optional filters to the returned campaign table (global summary & byType stay complete)
    const normalizedType = String(type || "ALL").toUpperCase();
    const normalizedStatus = String(status || "ALL").toUpperCase();
    const normalizedFundedBy = String(fundedBy || "ALL").toUpperCase();
    const q = String(search || "").trim().toLowerCase();

    const filteredCampaigns = allCampaigns
      .filter((c) => {
        if (normalizedType !== "ALL" && c.promoType !== normalizedType) return false;
        if (normalizedStatus !== "ALL" && c.statusLabel !== normalizedStatus) return false;
        if (normalizedFundedBy !== "ALL" && c.fundedBy !== normalizedFundedBy) return false;
        if (q) {
          const hay = `${c.code || ""} ${c.name || ""} ${c.vendorName || ""} ${c.promoType}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const uniqueCustomersCount = globalUniqueKeys.size;
    const newCustomersAcquiredCount = globalAcquiredKeys.size;
    const returningCustomersCount = Math.max(0, uniqueCustomersCount - newCustomersAcquiredCount);

    return {
      summary: {
        totalCampaigns: allCampaigns.length,
        activeCampaigns: globalActiveCount,
        exhaustedCampaigns: globalExhaustedCount,
        totalBudgetAllocated: Number(globalTotalBudget.toFixed(2)),
        totalSpent: Number(globalTotalSpent.toFixed(2)),
        totalRemaining: Number(globalTotalRemaining.toFixed(2)),
        utilizationPercent:
          globalTotalBudget > 0
            ? Math.min(100, Number(((globalTotalSpent / globalTotalBudget) * 100).toFixed(1)))
            : null,
        platformFundedBudget: Number(globalPlatformBudget.toFixed(2)),
        platformFundedSpent: Number(globalPlatformSpent.toFixed(2)),
        vendorFundedBudget: Number(globalVendorBudget.toFixed(2)),
        vendorFundedSpent: Number(globalVendorSpent.toFixed(2)),
        totalUses: globalTotalUses,
        uniqueCustomersCount,
        newCustomersAcquiredCount,
        returningCustomersCount,
        overallCostPerAcquiredCustomer:
          newCustomersAcquiredCount > 0
            ? Number((globalTotalSpent / newCustomersAcquiredCount).toFixed(2))
            : 0,
        totalAttributedGmv: Number(globalAttributedGmv.toFixed(2)),
      },
      byType: Object.values(byTypeMap).map(finalizeBucket),
      campaigns: filteredCampaigns,
    };
  },
};
