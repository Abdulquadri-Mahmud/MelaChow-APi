import prisma from "../../config/prisma.js";
import Vendor from "../../model/vendor/vendor.model.js";
import { calculateRiderPayoutKobo, describeRiderPayout } from "./riderPayout.js";
import { calculatePaystackTransferFee } from "../../utils/paystackFees.js";
import { moneyResponseToNaira } from "../../utils/moneyContract.js";

const defaultPlatformConfig = {
  riderSplitMode: "ownership_tiers",
  companyFleetUsageSharePct: 20,
  companyFleetRiderCommissionPct: 10,
  independentRiderCommissionPct: 10,
  riderFixedPayout: 600,
  riderAssignmentMode: "manual",
  riderPayoutHour: 10,
  commissionEnabled: false,
  commissionRate: 5,
  serviceFeeEnabled: true,
  serviceFeeType: "fixed",
  serviceFeeValue: 150,
  serviceFeeCap: 500,
  paystackFeeBearer: "customer",
  vendorTransferFeeBearer: "vendor",
  riderTransferFeeBearer: "rider",
  monthlyFixedOpExBudget: 265000,
  targetContributionPerOrder: 530,
};

const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

const parseFinanceBoundaryDate = (value, isEnd = false) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (dateOnlyPattern.test(raw)) {
    return new Date(`${raw}T${isEnd ? "23:59:59.999" : "00:00:00.000"}+01:00`);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const getLagosDayBounds = (daysOffset = 0) => {
  const ref = new Date();
  ref.setDate(ref.getDate() + daysOffset);
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(ref);
  const start = new Date(`${ymd}T00:00:00.000+01:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { ymd, start, end };
};

const getLagosMonthBounds = () => {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());
  const [yearStr, monthStr, dayStr] = ymd.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const elapsedDays = Math.max(1, Number(dayStr));
  const daysInMonth = new Date(year, month, 0).getDate();
  const start = new Date(`${yearStr}-${monthStr}-01T00:00:00.000+01:00`);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextStart = new Date(`${nextYear}-${String(nextMonth).padStart(2, "0")}-01T00:00:00.000+01:00`);
  return { start, nextStart, elapsedDays, daysInMonth };
};

const calcOrderPromoBreakdownKobo = (order) => {
  const discount = order?.appliedDiscount && typeof order.appliedDiscount === "object" ? order.appliedDiscount : null;
  const discountKobo = discount && Number(discount.amount) > 0 ? Math.round(Number(discount.amount) * 100) : 0;
  const isVendorCoupon = String(discount?.fundedBy || "PLATFORM").toUpperCase() === "VENDOR";
  const platformCouponKobo = isVendorCoupon ? 0 : discountKobo;
  const vendorCouponKobo = isVendorCoupon ? discountKobo : 0;

  const freeDelivery = order?.freeDeliveryPromo && typeof order.freeDeliveryPromo === "object" ? order.freeDeliveryPromo : null;
  const platformFreeDeliveryKobo =
    freeDelivery && (freeDelivery.claimed || freeDelivery.eligible) && Number(freeDelivery.originalDeliveryFee) > 0
      ? Math.round(Number(freeDelivery.originalDeliveryFee) * 100)
      : 0;

  const vendorDelivery = order?.vendorDeliveryPromo && typeof order.vendorDeliveryPromo === "object" ? order.vendorDeliveryPromo : null;
  const vendorFreeDeliveryKobo =
    vendorDelivery && (vendorDelivery.applied || vendorDelivery.claimed) && Number(vendorDelivery.originalDeliveryFee) > 0
      ? Math.round(Number(vendorDelivery.originalDeliveryFee) * 100)
      : 0;

  const referralCreditKobo = Math.max(0, numberValue(order?.rewardCreditKobo));

  return {
    platformCouponKobo,
    platformFreeDeliveryKobo,
    referralCreditKobo,
    platformTotalKobo: platformCouponKobo + platformFreeDeliveryKobo + referralCreditKobo,
    vendorTotalKobo: vendorCouponKobo + vendorFreeDeliveryKobo,
  };
};

const calcPlatformPromoSubsidyKobo = (order) => calcOrderPromoBreakdownKobo(order).platformTotalKobo;

const calcPlatformAbsorbedTransferFeeKobo = (withdrawal) => {
  // When transferFee > 0, the vendor or rider absorbed their own Paystack fee (₦0 platform cost).
  // When transferFee === 0, platform silently absorbed the Paystack transfer fee.
  if (numberValue(withdrawal?.transferFee) > 0) return 0;
  const grossNaira = numberValue(withdrawal?.requestedAmount) / 100;
  if (grossNaira <= 0) return 0;
  return Math.round(calculatePaystackTransferFee(grossNaira) * 100);
};

const extractDeliverySplitTotals = (adminTransactions = []) => {
  let totalDeliverySpread = 0;
  let totalFleetUsageShare = 0;
  let totalRiderCommission = 0;

  for (const tx of adminTransactions) {
    if (tx.transactionType !== "delivery_spread") continue;
    const spread = numberValue(tx.reportingAmount);
    totalDeliverySpread += spread;
    const meta = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : null;
    if (meta && (meta.fleetUsageShareKobo != null || meta.riderCommissionKobo != null)) {
      totalFleetUsageShare += numberValue(meta.fleetUsageShareKobo);
      totalRiderCommission += numberValue(meta.riderCommissionKobo);
    } else {
      // Legacy deliveries recorded before ownership-tier breakdown
      totalRiderCommission += spread;
    }
  }

  return { totalDeliverySpread, totalFleetUsageShare, totalRiderCommission };
};

const calcRefundedPlatformRevenueReversalKobo = (adminTransactions = [], refundedOrderIds = new Set()) => {
  if (!refundedOrderIds.size) return 0;
  let reversedKobo = 0;
  for (const tx of adminTransactions) {
    const orderKey = tx.order?.id || tx.orderId;
    if (!orderKey || !refundedOrderIds.has(String(orderKey))) continue;
    if (tx.type === "credit" && (tx.transactionType === "commission" || tx.transactionType === "service_fee")) {
      reversedKobo += numberValue(tx.amount);
    } else if (tx.transactionType === "delivery_spread") {
      reversedKobo += numberValue(tx.reportingAmount);
    }
  }
  return reversedKobo;
};

const buildBreakEvenMetrics = async (platformConfig) => {
  const { start: startOfToday, end: endOfToday } = getLagosDayBounds(0);
  const { start: startOfMonth, nextStart: startOfNextMonth, elapsedDays, daysInMonth } = getLagosMonthBounds();

  const [todayOrders, monthOrders, monthAdminTx, monthVendorWithdrawals, monthRiderWithdrawals] = await Promise.all([
    prisma.order.count({
      where: {
        paymentStatus: "paid",
        orderStatus: { in: ["delivered", "completed"] },
        createdAt: { gte: startOfToday, lt: endOfToday },
      },
    }),
    prisma.order.findMany({
      where: {
        paymentStatus: { in: ["paid", "refunded"] },
        createdAt: { gte: startOfMonth, lt: startOfNextMonth },
      },
      select: {
        id: true,
        paymentStatus: true,
        orderStatus: true,
        appliedDiscount: true,
        freeDeliveryPromo: true,
        vendorDeliveryPromo: true,
        rewardCreditKobo: true,
      },
    }),
    prisma.walletTransaction.findMany({
      where: { wallet: { ownerModel: "Admin" }, date: { gte: startOfMonth, lt: startOfNextMonth } },
      select: { type: true, amount: true, reportingAmount: true, transactionType: true, orderId: true, metadata: true },
    }),
    prisma.withdrawal.findMany({
      where: { status: "completed", settledAt: { gte: startOfMonth, lt: startOfNextMonth } },
      select: { requestedAmount: true, transferFee: true },
    }),
    prisma.riderWithdrawal.findMany({
      where: { status: "completed", settledAt: { gte: startOfMonth, lt: startOfNextMonth } },
      select: { requestedAmount: true, transferFee: true },
    }),
  ]);

  const monthCompletedOrders = monthOrders.filter(
    (o) => o.paymentStatus === "paid" && ["delivered", "completed"].includes(o.orderStatus)
  ).length;
  const paidMonthOrders = monthOrders.filter((o) => o.paymentStatus === "paid");
  const refundedMonthIds = new Set(
    monthOrders
      .filter((o) => o.paymentStatus === "refunded" || o.orderStatus === "refunded")
      .map((o) => String(o.id))
  );

  const monthCommission = monthAdminTx
    .filter((tx) => tx.type === "credit" && tx.transactionType === "commission")
    .reduce((sum, tx) => sum + numberValue(tx.amount), 0);
  const monthServiceFees = monthAdminTx
    .filter((tx) => tx.type === "credit" && tx.transactionType === "service_fee")
    .reduce((sum, tx) => sum + numberValue(tx.amount), 0);
  const monthDelivery = extractDeliverySplitTotals(monthAdminTx).totalDeliverySpread;
  const monthGrossRevenue = monthCommission + monthServiceFees + monthDelivery;
  const monthPromoSubsidies = paidMonthOrders.reduce((sum, order) => sum + calcPlatformPromoSubsidyKobo(order), 0);
  const monthAbsorbedFees =
    monthVendorWithdrawals.reduce((sum, w) => sum + calcPlatformAbsorbedTransferFeeKobo(w), 0) +
    monthRiderWithdrawals.reduce((sum, w) => sum + calcPlatformAbsorbedTransferFeeKobo(w), 0);
  const monthRefundReversals = calcRefundedPlatformRevenueReversalKobo(monthAdminTx, refundedMonthIds);
  const monthNetRevenue = monthGrossRevenue - monthPromoSubsidies - monthAbsorbedFees - monthRefundReversals;

  const monthlyFixedOpExKobo = Math.round(numberValue(platformConfig.monthlyFixedOpExBudget ?? 265000) * 100);
  const targetContributionKobo = Math.max(100, Math.round(numberValue(platformConfig.targetContributionPerOrder ?? 530) * 100));
  const usingLiveContribution = monthCompletedOrders >= 5 && monthNetRevenue > 0;
  const liveContributionKobo = usingLiveContribution
    ? Math.round(monthNetRevenue / monthCompletedOrders)
    : targetContributionKobo;
  const effectiveContributionKobo = Math.max(100, liveContributionKobo);

  const monthlyBreakEvenOrders = monthlyFixedOpExKobo > 0
    ? Math.ceil(monthlyFixedOpExKobo / effectiveContributionKobo)
    : 0;
  const dailyBreakEvenOrders = monthlyBreakEvenOrders > 0 ? Math.ceil(monthlyBreakEvenOrders / daysInMonth) : 0;
  const currentOrdersPerDay = Number((monthCompletedOrders / elapsedDays).toFixed(1));
  const projectedMonthlyOrders = Math.round(currentOrdersPerDay * daysInMonth);
  const projectedMonthlyNetRevenue = projectedMonthlyOrders * effectiveContributionKobo;
  const monthRevenueCoveragePercent =
    monthlyFixedOpExKobo > 0
      ? Math.max(0, Math.min(100, Math.round((monthNetRevenue / monthlyFixedOpExKobo) * 100)))
      : 100;

  return {
    monthlyFixedOpExAmount: monthlyFixedOpExKobo,
    targetContributionPerOrderAmount: targetContributionKobo,
    effectiveContributionPerOrderAmount: effectiveContributionKobo,
    usingLiveContribution,
    monthlyBreakEvenOrders,
    dailyBreakEvenOrders,
    currentOrdersPerDay,
    elapsedDaysInMonth: elapsedDays,
    daysInMonth,
    projectedMonthlyOrders,
    projectedMonthlyNetRevenue,
    todayCompletedOrders: todayOrders,
    todayProgressPercent: dailyBreakEvenOrders > 0 ? Math.min(100, Math.round((todayOrders / dailyBreakEvenOrders) * 100)) : 100,
    monthCompletedOrders,
    monthOrdersProgressPercent: monthlyBreakEvenOrders > 0 ? Math.min(100, Math.round((monthCompletedOrders / monthlyBreakEvenOrders) * 100)) : 100,
    monthNetRevenueAmount: monthNetRevenue,
    monthRevenueCoveragePercent,
    isProfitable: monthlyFixedOpExKobo > 0 ? monthNetRevenue >= monthlyFixedOpExKobo : monthNetRevenue > 0,
    remainingMonthlyGapAmount: Math.max(0, monthlyFixedOpExKobo - monthNetRevenue),
  };
};

const legacyId = (record) => record?.legacyMongoId || record?.id || null;
const numberValue = (value) => Number(value || 0);
const parsePage = (value, fallback) => parseInt(value || fallback, 10);
const dateInRange = (date, startDate, endDate) => {
  const value = date ? new Date(date) : null;
  if (!value) return false;
  const start = parseFinanceBoundaryDate(startDate, false);
  const end = parseFinanceBoundaryDate(endDate, true);
  if (start && value < start) return false;
  if (end && value > end) return false;
  return true;
};

const getPlatformConfig = async () => {
  const config = await prisma.platformConfig.findUnique({ where: { type: "singleton" } });
  return {
    ...defaultPlatformConfig,
    ...(config?.value && typeof config.value === "object" ? config.value : {}),
  };
};

const getAdminWallet = async () =>
  prisma.wallet.findFirst({
    where: { ownerModel: "Admin" },
    include: {
      transactions: {
        orderBy: { date: "asc" },
        include: {
          order: {
            select: {
              id: true,
              legacyMongoId: true,
              orderCode: true,
              orderStatus: true,
              total: true,
            },
          },
        },
      },
    },
  });

const transactionShape = (transaction) => ({
  _id: legacyId(transaction),
  type: transaction.type,
  amount: transaction.amount,
  transactionType: transaction.transactionType,
  description: transaction.description,
  reportingAmount: transaction.reportingAmount,
  orderId: transaction.order?.legacyMongoId || transaction.metadata?.legacyOrderId || transaction.orderId,
  orderUuid: transaction.order?.id || transaction.orderId || null,
  metadata: transaction.metadata || null,
  date: transaction.date,
});

const orderMiniShape = (order) =>
  order
    ? {
        _id: legacyId(order),
        orderId: order.orderCode,
        orderStatus: order.orderStatus,
        total: order.total,
      }
    : null;

const userMiniShape = (user) =>
  user
    ? {
        _id: legacyId(user),
        firstname: user.firstname,
        lastname: user.lastname,
        email: user.email,
        phone: user.phone,
      }
    : null;

const vendorOrderWithParentWhere = (startDate, endDate) => {
  const gte = parseFinanceBoundaryDate(startDate, false);
  const lte = parseFinanceBoundaryDate(endDate, true);
  return {
    userOrder: {
      paymentStatus: "paid",
      ...(gte || lte
        ? {
            createdAt: {
              ...(gte ? { gte } : {}),
              ...(lte ? { lte } : {}),
            },
          }
        : {}),
    },
  };
};

const orderWhere = ({ startDate, endDate, paymentStatus, search } = {}) => {
  const where = {};
  if (paymentStatus) where.paymentStatus = paymentStatus;
  const gte = parseFinanceBoundaryDate(startDate, false);
  const lte = parseFinanceBoundaryDate(endDate, true);
  if (gte || lte) {
    where.createdAt = {
      ...(gte ? { gte } : {}),
      ...(lte ? { lte } : {}),
    };
  }
  if (search) {
    where.OR = [
      { orderCode: { contains: search, mode: "insensitive" } },
      { paymentReference: { contains: search, mode: "insensitive" } },
      { phone: { contains: search, mode: "insensitive" } },
    ];
  }
  return where;
};

const getPaymentRecoveryState = (order, vendorOrderCount = 0) => {
  if (!order) return "missing_order";
  if (order.paymentStatus === "paid" && vendorOrderCount > 0) return "fulfilled";
  if (order.paymentStatus === "paid" && vendorOrderCount === 0) return "fulfillment_missing";
  if (order.paymentStatus === "pending" && order.paymentReference) return "awaiting_verification";
  if (order.paymentStatus === "failed") return "failed";
  if (order.paymentStatus === "refunded") return "refunded";
  return "review";
};

const paymentAttemptShape = (attempt) =>
  attempt
    ? (() => {
        const { legacyRecoveryState, legacyOrderId, legacyUserId, ...providerPayload } = attempt.providerPayload || {};
        return {
        _id: legacyId(attempt),
        reference: attempt.reference,
        provider: attempt.provider,
        orderId: attempt.order?.legacyMongoId || attempt.providerPayload?.legacyOrderId || null,
        orderCode: attempt.orderCode,
        userId: attempt.user?.legacyMongoId || attempt.providerPayload?.legacyUserId || null,
        status: attempt.status,
        expectedAmount: Number(attempt.expectedAmount || 0),
        expectedAmountKobo: Number(attempt.expectedAmountKobo || 0),
        paidAmount: Number(attempt.paidAmount || 0),
        paidAmountKobo: Number(attempt.paidAmountKobo || 0),
        currency: attempt.currency,
        providerStatus: attempt.providerStatus,
        gatewayResponse: attempt.gatewayResponse,
        authorizationUrl: attempt.authorizationUrl,
        accessCode: attempt.accessCode,
        failureReason: attempt.failureReason,
        recoveryState: attempt.providerPayload?.legacyRecoveryState || attempt.recoveryState,
        orderSnapshot: attempt.orderSnapshot,
        cartSnapshot: attempt.cartSnapshot,
        providerPayload,
        events: attempt.events,
        createdAt: attempt.createdAt,
        updatedAt: attempt.updatedAt,
        __v: 0,
      };
    })()
    : null;

const orderPaymentShape = (order, vendorOrderCount, paymentAttempt) => ({
  _id: legacyId(order),
  orderId: order.orderCode,
  paymentReference: order.paymentReference,
  paymentStatus: order.paymentStatus,
  orderStatus: order.orderStatus,
  subtotal: order.subtotal,
  deliveryFee: order.deliveryFee,
  serviceFee: order.serviceFee,
  appliedDiscount: order.appliedDiscount,
  freeDeliveryPromo: order.freeDeliveryPromo,
  vendorDeliveryPromo: order.vendorDeliveryPromo,
  total: order.total,
  createdAt: order.createdAt,
  updatedAt: order.updatedAt,
  userId: userMiniShape(order.user),
  phone: order.phone,
  deliveryAddress: order.deliveryAddress,
  items: (order.items || []).map((item) => ({
    _id: legacyId(item),
    type: item.type,
    foodId: item.metadata?.legacyFoodId || item.foodId,
    portionId: item.metadata?.legacyPortionId || item.portionId,
    variantId: item.metadata?.legacyVariantId || item.variantId,
    restaurantId: item.metadata?.legacyRestaurantId || item.restaurantId,
    storeName: item.storeName,
    variant: item.variant,
    name: item.name,
    image_url: item.imageUrl,
    portion_label: item.portionLabel,
    quantity: item.quantity,
    portion_quantity: item.portionQuantity,
    price: item.price,
    note: item.note,
    dietary_type: item.dietaryType,
    item_type: item.itemType,
    selected_options: item.selectedOptions,
    metadata: item.metadata,
  })),
  vendorDeliveryFees: (order.vendorDeliveryFees || []).map((fee) => ({
    restaurantId: fee.restaurant?.legacyMongoId || fee.restaurantId,
    deliveryFee: fee.deliveryFee,
  })),
  riderId: order.rider?.legacyMongoId || order.riderId,
  riderAssignment: order.riderAssignment,
  riderEarnings: order.riderEarnings,
  statusLog: order.statusLog,
  idempotencyKey: order.idempotencyKey,
  vendorOrderCount,
  paymentAttempt: paymentAttemptShape(paymentAttempt),
  recoveryState: paymentAttempt?.recoveryState === "review" ? "review" : getPaymentRecoveryState(order, vendorOrderCount),
  __v: 0,
});

const adminFinanceRepositoryKobo = {
  async getRevenueSummary({ startDate, endDate } = {}) {
    const platformConfig = await getPlatformConfig();
    const settledGte = parseFinanceBoundaryDate(startDate, false);
    const settledLte = parseFinanceBoundaryDate(endDate, true);
    const settledWindow = settledGte || settledLte
      ? {
          ...(settledGte ? { gte: settledGte } : {}),
          ...(settledLte ? { lte: settledLte } : {}),
        }
      : undefined;

    const [vendorOrders, paidOrders, refundedOrders, adminWallet, completedVendorWithdrawals, completedRiderWithdrawals, breakEven] = await Promise.all([
      prisma.vendorOrder.findMany({
        where: vendorOrderWithParentWhere(startDate, endDate),
        include: { userOrder: true },
      }),
      prisma.order.findMany({
        where: orderWhere({ startDate, endDate, paymentStatus: "paid" }),
      }),
      prisma.order.findMany({
        where: orderWhere({ startDate, endDate, paymentStatus: "refunded" }),
        select: { id: true, total: true },
      }),
      getAdminWallet(),
      prisma.withdrawal.findMany({
        where: { status: "completed", ...(settledWindow ? { settledAt: settledWindow } : {}) },
        select: { requestedAmount: true, transferFee: true },
      }),
      prisma.riderWithdrawal.findMany({
        where: { status: "completed", ...(settledWindow ? { settledAt: settledWindow } : {}) },
        select: { requestedAmount: true, transferFee: true },
      }),
      buildBreakEvenMetrics(platformConfig),
    ]);

    const adminTransactions = (adminWallet?.transactions || []).map(transactionShape).filter((tx) => dateInRange(tx.date, startDate, endDate));
    const totalEscrowHeld = vendorOrders.filter((order) => !order.escrowReleased).reduce((sum, order) => sum + numberValue(order.escrowAmount), 0);
    // Financial history must come from the immutable ledger. Recalculating old
    // orders with today's commission/rider rules silently rewrites past revenue.
    const totalCommissionEarned = adminTransactions.filter((tx) => tx.type === "credit" && tx.transactionType === "commission").reduce((sum, tx) => sum + numberValue(tx.amount), 0);
    const {
      totalDeliverySpread: totalPlatformDeliveryRevenue,
      totalFleetUsageShare: totalFleetUsageShareRevenue,
      totalRiderCommission: totalRiderCommissionRevenue,
    } = extractDeliverySplitTotals(adminTransactions);
    const totalServiceFeeRevenue = adminTransactions.filter((tx) => tx.type === "credit" && tx.transactionType === "service_fee").reduce((sum, tx) => sum + numberValue(tx.amount), 0);

    const grossPlatformRevenue = totalCommissionEarned + totalPlatformDeliveryRevenue + totalServiceFeeRevenue;
    const promoTotals = paidOrders.reduce(
      (acc, order) => {
        const b = calcOrderPromoBreakdownKobo(order);
        acc.platformCouponsAmount += b.platformCouponKobo;
        acc.platformFreeDeliveryAmount += b.platformFreeDeliveryKobo;
        acc.referralCreditsAmount += b.referralCreditKobo;
        acc.platformTotal += b.platformTotalKobo;
        acc.vendorFundedPromosAmount += b.vendorTotalKobo;
        return acc;
      },
      {
        platformCouponsAmount: 0,
        platformFreeDeliveryAmount: 0,
        referralCreditsAmount: 0,
        platformTotal: 0,
        vendorFundedPromosAmount: 0,
      }
    );
    const totalPlatformPromoSubsidiesAmount = promoTotals.platformTotal;
    const vendorTransferFeesAbsorbed = completedVendorWithdrawals.reduce((sum, w) => sum + calcPlatformAbsorbedTransferFeeKobo(w), 0);
    const riderTransferFeesAbsorbed = completedRiderWithdrawals.reduce((sum, w) => sum + calcPlatformAbsorbedTransferFeeKobo(w), 0);
    const totalPlatformAbsorbedTransferFeesAmount = vendorTransferFeesAbsorbed + riderTransferFeesAbsorbed;

    const refundedOrderIds = new Set(refundedOrders.map((o) => String(o.id)));
    const totalRefundReversalsAmount = calcRefundedPlatformRevenueReversalKobo(
      adminTransactions.map((tx) => ({ ...tx, orderId: tx.orderUuid || tx.orderId })),
      refundedOrderIds
    );
    const totalCustomerRefundsAmount = refundedOrders.reduce((sum, order) => sum + numberValue(order.total), 0);

    // Exact Net Platform Order Revenue Formula:
    // Gross Platform Revenue - Platform-Funded Promos/Referrals - Platform-Absorbed Transfer Fees - Refund Reversals
    const netPlatformOrderRevenue =
      grossPlatformRevenue -
      totalPlatformPromoSubsidiesAmount -
      totalPlatformAbsorbedTransferFeesAmount -
      totalRefundReversalsAmount;

    const totalCredits = adminTransactions.filter((tx) => tx.type === "credit").reduce((sum, tx) => sum + numberValue(tx.amount), 0);
    const totalDebits = adminTransactions.filter((tx) => tx.type === "debit").reduce((sum, tx) => sum + numberValue(tx.amount), 0);
    const currentPlatformBalance = adminWallet?.balance || 0;
    const paidOrderCount = paidOrders.length;
    const totalOrderRevenue = paidOrders.reduce((sum, order) => sum + numberValue(order.total), 0);
    const totalFoodSubtotalKobo = paidOrders.reduce((sum, order) => sum + numberValue(order.subtotal), 0);
    const totalDeliveryFeesCollected = paidOrders.reduce((sum, order) => sum + numberValue(order.deliveryFee), 0);
    const totalServiceFeesCollected = paidOrders.reduce((sum, order) => sum + numberValue(order.serviceFee), 0);
    const coreTakeRatePct = totalOrderRevenue > 0 ? Number(((grossPlatformRevenue / totalOrderRevenue) * 100).toFixed(1)) : 0;
    const netMarginPct = totalOrderRevenue > 0 ? Number(((netPlatformOrderRevenue / totalOrderRevenue) * 100).toFixed(1)) : 0;

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        currentPlatformBalance,
        totalEscrowHeld,
        availableBalance: Math.max(0, currentPlatformBalance - totalEscrowHeld),
        totalCommissionEarned,
        totalDeliverySpreadEarned: totalPlatformDeliveryRevenue,
        totalFleetUsageShareRevenue,
        totalRiderCommissionRevenue,
        totalServiceFeeRevenue,
        grossPlatformRevenue,
        platformCouponsAmount: promoTotals.platformCouponsAmount,
        platformFreeDeliveryAmount: promoTotals.platformFreeDeliveryAmount,
        referralCreditsAmount: promoTotals.referralCreditsAmount,
        vendorFundedPromosAmount: promoTotals.vendorFundedPromosAmount,
        totalPlatformPromoSubsidiesAmount,
        totalPlatformAbsorbedTransferFeesAmount,
        vendorTransferFeesAbsorbedAmount: vendorTransferFeesAbsorbed,
        riderTransferFeesAbsorbedAmount: riderTransferFeesAbsorbed,
        totalRefundReversalsAmount,
        totalCustomerRefundsAmount,
        netPlatformOrderRevenue,
        combinedPlatformRevenue: netPlatformOrderRevenue,
        coreTakeRatePct,
        netMarginPct,
        totalOrderRevenue,
        totalDeliveryFeesCollected,
        totalServiceFeesCollected,
        paidOrderCount,
        orderAverages: {
          paidOrderCount,
          avgFoodSubtotalNaira: paidOrderCount > 0 ? Math.round(totalFoodSubtotalKobo / paidOrderCount / 100) : 0,
          avgDeliveryFeeNaira: paidOrderCount > 0 ? Math.round(totalDeliveryFeesCollected / paidOrderCount / 100) : 0,
          avgServiceFeeNaira: paidOrderCount > 0 ? Math.round(totalServiceFeesCollected / paidOrderCount / 100) : 0,
          avgOrderTotalNaira: paidOrderCount > 0 ? Math.round(totalOrderRevenue / paidOrderCount / 100) : 0,
        },
        totalCredits,
        totalDebits,
        breakEven,
        period: { startDate, endDate },
        revenueModel: {
          commissionRate: platformConfig.commissionEnabled ? `${platformConfig.commissionRate}% (enabled)` : `0% (paused, configured ${platformConfig.commissionRate}%)`,
          spreadPerOrder: "Ownership-tier split (Company Fleet 30% vs Independent 10%)",
          riderPayout: describeRiderPayout(platformConfig),
          serviceFee: platformConfig.serviceFeeEnabled
            ? `${platformConfig.serviceFeeType === "fixed" ? "₦" + platformConfig.serviceFeeValue : platformConfig.serviceFeeValue + "%"} (max ₦${platformConfig.serviceFeeCap})`
            : "Disabled",
          vendorTransferFeeBearer: platformConfig.vendorTransferFeeBearer || "vendor",
          riderTransferFeeBearer: platformConfig.riderTransferFeeBearer || "rider",
          paystackFeeBearer: platformConfig.paystackFeeBearer || "customer",
        },
      },
    };
  },

  async getRevenueChart({ period = "7days" } = {}) {
    const platformConfig = await getPlatformConfig();
    const daysToLookBack = period === "30days" ? 30 : period === "90days" || period === "3months" ? 90 : period === "12months" ? 365 : 7;
    const groupType = period === "90days" || period === "3months" ? "week" : period === "12months" ? "month" : "day";
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - daysToLookBack);
    const orders = await prisma.order.findMany({
      where: { createdAt: { gte: startDate }, paymentStatus: "paid" },
      include: { vendorOrders: { select: { commission: true } }, walletTransactions: true },
    });

    const bucket = (date) => {
      const d = new Date(date);
      if (groupType === "month") return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      if (groupType === "week") return `${d.getUTCFullYear()}-W${Math.ceil((((d - new Date(Date.UTC(d.getUTCFullYear(), 0, 1))) / 86400000) + 1) / 7)}`;
      return d.toISOString().slice(0, 10);
    };

    const rows = new Map();
    for (const order of orders) {
      const label = bucket(order.createdAt);
      const current = rows.get(label) || { label, commission: 0, deliveryRevenue: 0, serviceFeeRevenue: 0, globalGMV: 0, totalRevenue: 0, orderCount: new Set() };
      const commission = order.walletTransactions.filter(tx => tx.type === "credit" && tx.transactionType === "commission").reduce((sum, tx) => sum + tx.amount, 0);
      const deliveryRevenue = order.walletTransactions.filter(tx => tx.transactionType === "delivery_spread").reduce((sum, tx) => sum + numberValue(tx.reportingAmount), 0);
      const serviceFee = order.walletTransactions.filter(tx => tx.type === "credit" && tx.transactionType === "service_fee").reduce((sum, tx) => sum + tx.amount, 0);
      current.commission += commission;
      current.deliveryRevenue += deliveryRevenue;
      current.serviceFeeRevenue += serviceFee;
      current.globalGMV += numberValue(order.total);
      current.totalRevenue += commission + deliveryRevenue + serviceFee;
      current.orderCount.add(order.id);
      rows.set(label, current);
    }

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        period,
        chart: [...rows.values()]
          .map((row) => ({ ...row, orderCount: row.orderCount.size }))
          .sort((left, right) => left.label.localeCompare(right.label)),
      },
    };
  },

  async getTransactionLedger({ type, transactionType, startDate, endDate, search, page = 1, limit = 25 } = {}) {
    const pageNumber = parsePage(page, 1);
    const limitNumber = parsePage(limit, 25);
    const wallet = await getAdminWallet();
    if (!wallet) {
      return { success: true, data: { transactions: [], pagination: { total: 0, page, limit, totalPages: 0 } } };
    }

    let running = 0;
    let transactions = wallet.transactions
      .map(transactionShape)
      .filter((tx) => tx.amount > 0)
      .sort((left, right) => new Date(left.date) - new Date(right.date))
      .map((tx) => {
        running += tx.type === "credit" ? tx.amount : -tx.amount;
        return { ...tx, runningBalance: Number(running.toFixed(2)) };
      });

    if (type && type !== "all") transactions = transactions.filter((tx) => tx.type === type);
    if (transactionType && transactionType !== "all") transactions = transactions.filter((tx) => tx.transactionType === transactionType);
    if (startDate || endDate) transactions = transactions.filter((tx) => dateInRange(tx.date, startDate, endDate));
    if (search) {
      const orderMatches = await prisma.order.findMany({
        where: { orderCode: { contains: search, mode: "insensitive" } },
        select: { legacyMongoId: true },
      });
      const orderIds = new Set(orderMatches.map((order) => order.legacyMongoId));
      const s = search.toLowerCase();
      transactions = transactions.filter((tx) => tx.description?.toLowerCase().includes(s) || orderIds.has(String(tx.orderId)));
    }

    transactions.sort((left, right) => new Date(right.date) - new Date(left.date));
    const total = transactions.length;
    const pageSlice = transactions.slice((pageNumber - 1) * limitNumber, pageNumber * limitNumber);
    const orders = await prisma.order.findMany({
      where: { legacyMongoId: { in: pageSlice.map((tx) => String(tx.orderId)).filter(Boolean) } },
      select: { id: true, legacyMongoId: true, orderCode: true, orderStatus: true, total: true },
    });
    const orderMap = Object.fromEntries(orders.map((order) => [order.legacyMongoId, orderMiniShape(order)]));

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        transactions: pageSlice.map((tx) => ({ ...tx, order: tx.orderId ? orderMap[String(tx.orderId)] || null : null })),
        pagination: { total, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(total / limitNumber) },
        walletSummary: {
          currentBalance: wallet.balance,
          totalCredited: wallet.transactions.filter((tx) => tx.type === "credit" && tx.amount > 0).reduce((sum, tx) => sum + tx.amount, 0),
          totalDebited: wallet.transactions.filter((tx) => tx.type === "debit" && tx.amount > 0).reduce((sum, tx) => sum + tx.amount, 0),
        },
      },
    };
  },

  async getVendorBreakdown({ startDate, endDate, page = 1, limit = 20 } = {}) {
    const pageNumber = parsePage(page, 1);
    const limitNumber = parsePage(limit, 20);
    const platformConfig = await getPlatformConfig();
    const vendorOrders = await prisma.vendorOrder.findMany({
      where: vendorOrderWithParentWhere(startDate, endDate),
      include: { userOrder: true, restaurant: { select: { id: true, legacyMongoId: true, storeName: true } } },
    });
    const rows = new Map();
    for (const vendorOrder of vendorOrders) {
      const vendorId = legacyId(vendorOrder.restaurant);
      const current = rows.get(vendorId) || {
        _id: vendorId,
        vendorId,
        storeName: vendorOrder.restaurant.storeName,
        orderCount: 0,
        totalSubtotal: 0,
        commissionPaid: 0,
        vendorEarnings: 0,
        deliveryShareGenerated: 0,
      };
      current.orderCount += 1;
      current.commissionPaid += numberValue(vendorOrder.commission);
      current.vendorEarnings += numberValue(vendorOrder.vendorTotal);
      current.deliveryShareGenerated += Math.max(0, numberValue(vendorOrder.userOrder.deliveryFee) - numberValue(vendorOrder.userOrder.riderEarnings ?? calculateRiderPayoutKobo(vendorOrder.userOrder.deliveryFee, platformConfig)));
      current.totalSubtotal += numberValue(vendorOrder.commission) + numberValue(vendorOrder.vendorTotal);
      rows.set(vendorId, current);
    }
    const vendors = [...rows.values()].sort((left, right) => right.orderCount - left.orderCount);
    const total = vendors.length;
    const pageSlice = vendors.slice((pageNumber - 1) * limitNumber, pageNumber * limitNumber);

    const vendorIds = pageSlice.map(v => v.vendorId).filter(Boolean);
    if (vendorIds.length > 0) {
      try {
        const mongoVendors = await Vendor.find({ _id: { $in: vendorIds } }).select("_id payoutFeeOverride").lean();
        const overrideMap = Object.fromEntries(mongoVendors.map(v => [String(v._id), v.payoutFeeOverride]));
        pageSlice.forEach(v => {
          v.payoutFeeOverride = overrideMap[String(v.vendorId)] || null;
        });
      } catch (err) {
        console.error("Failed to populate vendor payoutFeeOverride:", err.message);
      }
    }

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        vendors: pageSlice,
        pagination: { total, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(total / limitNumber) },
        totals: {
          _id: null,
          totalCommission: vendors.reduce((sum, row) => sum + row.commissionPaid, 0),
          totalVendorEarnings: vendors.reduce((sum, row) => sum + row.vendorEarnings, 0),
          totalDeliveryShare: vendors.reduce((sum, row) => sum + row.deliveryShareGenerated, 0),
        },
      },
    };
  },

  async getUnreleasedEscrowList({ page = 1, limit = 20, search, startDate, endDate } = {}) {
    const pageNumber = parsePage(page, 1);
    const limitNumber = parsePage(limit, 20);
    const where = {
      escrowReleased: false,
      userOrder: {
        paymentStatus: "paid",
        ...(search ? { orderCode: { contains: search, mode: "insensitive" } } : {}),
        ...(startDate || endDate
          ? { createdAt: { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) } }
          : {}),
      },
    };
    const [total, rows] = await Promise.all([
      prisma.vendorOrder.count({ where }),
      prisma.vendorOrder.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (pageNumber - 1) * limitNumber,
        take: limitNumber,
        include: {
          userOrder: { select: { legacyMongoId: true, orderCode: true, total: true, paymentStatus: true } },
          restaurant: { select: { legacyMongoId: true, storeName: true } },
        },
      }),
    ]);
    const all = await prisma.vendorOrder.findMany({ where, select: { escrowAmount: true } });

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        escrowOrders: rows.map((row) => ({
          _id: legacyId(row),
          escrowAmount: row.escrowAmount,
          orderStatus: row.orderStatus,
          createdAt: row.createdAt,
          parentOrder: {
            orderId: row.userOrder.orderCode,
            total: row.userOrder.total,
            paymentStatus: row.userOrder.paymentStatus,
          },
          vendorInfo: {
            _id: row.restaurant.legacyMongoId,
            storeName: row.restaurant.storeName,
          },
        })),
        totalEscrowHeld: all.reduce((sum, row) => sum + numberValue(row.escrowAmount), 0),
        pagination: { total, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(total / limitNumber) },
      },
    };
  },

  async getRefundsList({ page = 1, limit = 20, search, startDate, endDate } = {}) {
    const pageNumber = parsePage(page, 1);
    const limitNumber = parsePage(limit, 20);
    const where = {
      ...(startDate || endDate
        ? { createdAt: { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) } }
        : {}),
      ...(search
        ? {
            OR: [
              { reason: { contains: search, mode: "insensitive" } },
              { order: { orderCode: { contains: search, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const [total, refunds] = await Promise.all([
      prisma.refund.count({ where }),
      prisma.refund.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (pageNumber - 1) * limitNumber,
        take: limitNumber,
        include: {
          order: { select: { id: true, legacyMongoId: true, orderCode: true, total: true, paymentStatus: true } },
          user: { select: { id: true, legacyMongoId: true, email: true, firstname: true, lastname: true } },
        },
      }),
    ]);

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        refunds: refunds.map((refund) => ({
          _id: legacyId(refund),
          orderId: refund.order ? { _id: legacyId(refund.order), orderId: refund.order.orderCode, total: refund.order.total, paymentStatus: refund.order.paymentStatus } : refund.metadata?.legacyOrderId || null,
          userId: refund.user ? { _id: legacyId(refund.user), email: refund.user.email, firstname: refund.user.firstname, lastname: refund.user.lastname } : refund.metadata?.legacyUserId || null,
          amount: Number(refund.amount || 0),
          walletAmount: Number(refund.walletAmountKobo || 0),
          externalAmount: Number(refund.externalAmountKobo || 0),
          refundChannel: refund.refundChannel || "wallet",
          externalRefundId: refund.externalRefundId || null,
          reconciliationStatus: refund.reconciliationStatus || "unreconciled",
          externalSettlement: refund.metadata?.externalSettlement || null,
          reason: refund.reason,
          status: refund.metadata?.legacyStatus || refund.status,
          originalTotal: refund.metadata?.originalTotal,
          commissionRetained: refund.metadata?.commissionRetained,
          orderStatusAtCancellation: refund.metadata?.orderStatusAtCancellation,
          notes: refund.metadata?.notes,
          createdAt: refund.createdAt,
          updatedAt: refund.updatedAt,
          __v: 0,
        })),
        pagination: { total, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(total / limitNumber) },
      },
    };
  },

  async updateRefundReimbursementStatus({ refundId, reimbursementStatus = "reimbursed", note = "", adminId = null, adminName = "" }) {
    const cleanId = String(refundId || "").trim();
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const refund = await prisma.refund.findFirst({
      where: {
        OR: [
          ...(uuidRe.test(cleanId) ? [{ id: cleanId }] : []),
          { legacyMongoId: cleanId },
        ],
      },
    });
    if (!refund) return { success: false, status: 404, message: "Refund record not found" };

    const normalized = ["reimbursed", "pending", "company_bank"].includes(String(reimbursementStatus))
      ? String(reimbursementStatus)
      : "reimbursed";
    const meta = refund.metadata && typeof refund.metadata === "object" && !Array.isArray(refund.metadata)
      ? refund.metadata
      : {};
    const existingSettlement =
      meta.externalSettlement && typeof meta.externalSettlement === "object" ? meta.externalSettlement : {};
    const nowIso = new Date().toISOString();

    const updated = await prisma.refund.update({
      where: { id: refund.id },
      data: {
        reconciliationStatus: "reconciled",
        reconciledAt: new Date(),
        metadata: {
          ...meta,
          externalSettlement: {
            ...existingSettlement,
            reimbursementStatus: normalized,
            reimbursedAt: normalized === "reimbursed" ? nowIso : existingSettlement.reimbursedAt || null,
            reimbursementNote: String(note || "").trim() || existingSettlement.reimbursementNote || null,
            updatedBy: adminName || String(adminId || "Admin"),
            updatedAt: nowIso,
          },
        },
      },
    });

    return {
      success: true,
      message: `Reimbursement status updated to ${normalized}`,
      data: {
        _id: legacyId(updated),
        refundChannel: updated.refundChannel,
        externalSettlement: updated.metadata?.externalSettlement || null,
      },
    };
  },

  async getPaymentRecoveryList({ search, status = "all", page = 1, limit = 25, startDate, endDate } = {}) {
    const pageNumber = parsePage(page, 1);
    const limitNumber = parsePage(limit, 25);
    const paymentStatus = ["pending", "paid", "failed", "refunded"].includes(status) ? status : null;
    const where = orderWhere({ startDate, endDate, search, paymentStatus });
    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (pageNumber - 1) * limitNumber,
        take: limitNumber,
        include: {
          user: { select: { id: true, legacyMongoId: true, firstname: true, lastname: true, email: true, phone: true } },
          vendorOrders: { select: { id: true } },
          items: true,
          vendorDeliveryFees: { include: { restaurant: { select: { legacyMongoId: true } } } },
          rider: { select: { legacyMongoId: true } },
        },
      }),
    ]);
    const attempts = await prisma.paymentAttempt.findMany({
      where: {
        OR: [
          { orderId: { in: orders.map((order) => order.id) } },
          { reference: { in: orders.map((order) => order.paymentReference).filter(Boolean) } },
        ],
      },
      include: { order: { select: { legacyMongoId: true } }, user: { select: { legacyMongoId: true } } },
    });
    const attemptMap = attempts.reduce((acc, attempt) => {
      if (attempt.orderId) acc[attempt.orderId] = attempt;
      if (attempt.reference) acc[attempt.reference] = attempt;
      return acc;
    }, {});

    let payments = orders.map((order) => orderPaymentShape(order, order.vendorOrders.length, attemptMap[order.id] || attemptMap[order.paymentReference] || null));
    if (["awaiting_verification", "fulfillment_missing", "fulfilled", "review", "missing_order"].includes(status)) {
      payments = payments.filter((order) => order.recoveryState === status);
    }

    const [allOrders, vendorOrderParents, attemptStatusRows] = await Promise.all([
      prisma.order.findMany({ where: orderWhere({ startDate, endDate }), select: { id: true, paymentStatus: true, total: true } }),
      prisma.vendorOrder.findMany({ select: { userOrderId: true } }),
      prisma.paymentAttempt.groupBy({ by: ["status"], _count: { _all: true } }),
    ]);
    const byPaymentStatus = allOrders.reduce((acc, order) => {
      const key = order.paymentStatus || "unknown";
      acc[key] ||= { count: 0, amount: 0 };
      acc[key].count += 1;
      acc[key].amount += numberValue(order.total);
      return acc;
    }, {});
    const parentIds = new Set(vendorOrderParents.map((entry) => entry.userOrderId));

    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        payments,
        summary: {
          byPaymentStatus,
          paidMissingFulfillment: allOrders.filter((order) => order.paymentStatus === "paid" && !parentIds.has(order.id)).length,
          byAttemptStatus: attemptStatusRows.reduce((acc, row) => {
            acc[row.status || "unknown"] = row._count._all;
            return acc;
          }, {}),
        },
        pagination: { total, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(total / limitNumber) },
      },
    };
  },

  async getDailyFinancialSnapshot() {
    const platformConfig = await getPlatformConfig();
    const { start: startOfToday, end: endOfToday } = getLagosDayBounds(0);
    const { start: startOfYesterday } = getLagosDayBounds(-1);

    const buildDayStats = async (dayStart, dayEnd) => {
      const date = { gte: dayStart, lt: dayEnd };
      const [orders, refundedOrders, released, adminTransactions, vendorWithdrawals, riderWithdrawals] = await Promise.all([
        prisma.order.findMany({
          where: { paymentStatus: "paid", createdAt: date },
          select: { id: true, total: true, appliedDiscount: true, freeDeliveryPromo: true, vendorDeliveryPromo: true, rewardCreditKobo: true },
        }),
        prisma.order.findMany({ where: { paymentStatus: "refunded", updatedAt: date }, select: { id: true, total: true } }),
        prisma.vendorOrder.findMany({ where: { escrowReleased: true, updatedAt: date }, select: { escrowAmount: true, userOrder: { select: { paymentStatus: true } } } }),
        prisma.walletTransaction.findMany({ where: { wallet: { ownerModel: "Admin" }, date }, select: { type: true, amount: true, reportingAmount: true, transactionType: true, orderId: true, metadata: true } }),
        prisma.withdrawal.findMany({ where: { status: "completed", settledAt: date }, select: { requestedAmount: true, netAmount: true, transferFee: true } }),
        prisma.riderWithdrawal.findMany({ where: { status: "completed", settledAt: date }, select: { requestedAmount: true, netAmount: true, transferFee: true } }),
      ]);
      const credits = (type) => adminTransactions.filter((tx) => tx.type === "credit" && tx.transactionType === type).reduce((sum, tx) => sum + numberValue(tx.amount), 0);
      const grossDeliveryFeesCollected = credits("delivery_fee");
      const serviceFees = credits("service_fee");
      const commission = credits("commission");
      const {
        totalDeliverySpread: netDeliveryMargin,
        totalFleetUsageShare: fleetUsageShareRevenue,
        totalRiderCommission: riderCommissionRevenue,
      } = extractDeliverySplitTotals(adminTransactions);
      const vendorPayoutsTotal = vendorWithdrawals.reduce((sum, row) => sum + numberValue(row.netAmount), 0);
      const vendorTransferFees = vendorWithdrawals.reduce((sum, row) => sum + numberValue(row.transferFee), 0);
      const vendorTransferFeesAbsorbed = vendorWithdrawals.reduce((sum, row) => sum + calcPlatformAbsorbedTransferFeeKobo(row), 0);
      const riderPayoutsTotal = riderWithdrawals.reduce((sum, row) => sum + numberValue(row.netAmount || row.requestedAmount), 0);
      const riderTransferFeesDeducted = riderWithdrawals.reduce((sum, row) => sum + numberValue(row.transferFee), 0);
      const riderTransferFeeCost = riderWithdrawals.reduce((sum, row) => sum + calcPlatformAbsorbedTransferFeeKobo(row), 0);
      const totalPlatformAbsorbedTransferFees = vendorTransferFeesAbsorbed + riderTransferFeeCost;

      const grossPlatformRevenue = netDeliveryMargin + serviceFees + commission;
      const dayPromoTotals = orders.reduce(
        (acc, row) => {
          const b = calcOrderPromoBreakdownKobo(row);
          acc.platformCouponsAmount += b.platformCouponKobo;
          acc.platformFreeDeliveryAmount += b.platformFreeDeliveryKobo;
          acc.referralCreditsAmount += b.referralCreditKobo;
          acc.platformTotal += b.platformTotalKobo;
          acc.vendorFundedPromosAmount += b.vendorTotalKobo;
          return acc;
        },
        {
          platformCouponsAmount: 0,
          platformFreeDeliveryAmount: 0,
          referralCreditsAmount: 0,
          platformTotal: 0,
          vendorFundedPromosAmount: 0,
        }
      );
      const platformPromoSubsidiesAmount = dayPromoTotals.platformTotal;
      const refundedOrderIds = new Set(refundedOrders.map((row) => String(row.id)));
      const refundReversalsAmount = calcRefundedPlatformRevenueReversalKobo(adminTransactions, refundedOrderIds);
      const netPlatformOrderRevenue =
        grossPlatformRevenue - platformPromoSubsidiesAmount - totalPlatformAbsorbedTransferFees - refundReversalsAmount;
      const invalidReleased = released.filter((row) => row.userOrder.paymentStatus !== "paid");
      return {
        moneyIn: orders.reduce((sum, row) => sum + row.total, 0), moneyInOrderCount: orders.length,
        escrowReleased: released.reduce((sum, row) => sum + row.escrowAmount, 0), escrowReleasedCount: released.length,
        releasedWithoutPaidParentCount: invalidReleased.length, releasedWithoutPaidParentTotal: invalidReleased.reduce((sum, row) => sum + row.escrowAmount, 0),
        grossDeliveryFeesCollected, netDeliveryMargin, fleetUsageShareRevenue, riderCommissionRevenue, serviceFees, commission,
        grossPlatformRevenue,
        platformCouponsAmount: dayPromoTotals.platformCouponsAmount,
        platformFreeDeliveryAmount: dayPromoTotals.platformFreeDeliveryAmount,
        referralCreditsAmount: dayPromoTotals.referralCreditsAmount,
        vendorFundedPromosAmount: dayPromoTotals.vendorFundedPromosAmount,
        platformPromoSubsidiesAmount, refundReversalsAmount,
        vendorPayoutsTotal, vendorPayoutTransferFees: vendorTransferFees, vendorPayoutTransferFeesAbsorbed: vendorTransferFeesAbsorbed, vendorPayoutCount: vendorWithdrawals.length,
        riderPayoutsTotal, riderPayoutTransferFees: riderTransferFeesDeducted, riderPayoutTransferFeesAbsorbed: riderTransferFeeCost, riderPayoutCount: riderWithdrawals.length,
        totalPlatformAbsorbedTransferFeesAmount: totalPlatformAbsorbedTransferFees,
        totalMoneyOut: vendorPayoutsTotal + riderPayoutsTotal,
        platformKept: netPlatformOrderRevenue,
        netPlatformOrderRevenue,
      };
    };
    const [today, yesterday, escrow, breakEven] = await Promise.all([
      buildDayStats(startOfToday, endOfToday), buildDayStats(startOfYesterday, startOfToday),
      prisma.vendorOrder.aggregate({ where: { escrowReleased: false, userOrder: { paymentStatus: "paid" } }, _sum: { escrowAmount: true }, _count: { _all: true } }),
      buildBreakEvenMetrics(platformConfig),
    ]);
    return { success: true, data: { moneyUnit: "kobo", today, yesterday, breakEven, currentEscrowHeld: escrow._sum.escrowAmount || 0, currentEscrowOrderCount: escrow._count._all, generatedAt: new Date() } };
  },

  async getReconciliationSnapshot() {
    const [admin, escrow, vendor, rider, customerWallets, pendingVendor, pendingRider, pendingRefunds] = await Promise.all([
      prisma.wallet.aggregate({ where: { ownerModel: "Admin" }, _sum: { balance: true } }),
      prisma.vendorOrder.aggregate({
        where: {
          escrowReleased: false,
          orderStatus: { notIn: ["cancelled", "failed", "refunded"] },
          userOrder: { paymentStatus: "paid" },
        },
        _sum: { escrowAmount: true },
      }),
      prisma.wallet.aggregate({ where: { ownerModel: "Vendor" }, _sum: { balance: true } }),
      prisma.wallet.aggregate({ where: { ownerModel: "Rider" }, _sum: { balance: true } }),
      prisma.wallet.aggregate({ where: { ownerModel: "User" }, _sum: { balance: true } }),
      prisma.withdrawal.aggregate({ where: { status: { in: ["pending", "processing"] } }, _sum: { requestedAmount: true } }),
      prisma.riderWithdrawal.aggregate({ where: { status: { in: ["pending", "processing"] } }, _sum: { requestedAmount: true } }),
      prisma.refund.aggregate({ where: { status: { in: ["pending", "processing"] } }, _sum: { amount: true } }),
    ]);
    const internalLedgerBalance = admin._sum.balance || 0;
    const escrowHeld = escrow._sum.escrowAmount || 0;
    const vendorPayables = vendor._sum.balance || 0;
    const riderPayables = rider._sum.balance || 0;
    const customerWalletLiabilities = customerWallets._sum.balance || 0;
    const pendingRefundLiabilities = Number(pendingRefunds._sum.amount || 0n);
    const pendingVendorPayouts = pendingVendor._sum.requestedAmount || 0;
    const pendingRiderPayouts = pendingRider._sum.requestedAmount || 0;
    const totalOwed = vendorPayables + riderPayables + customerWalletLiabilities + pendingRefundLiabilities;
    const availableAfterObligations = internalLedgerBalance - escrowHeld - totalOwed;
    return {
      success: true,
      data: {
        moneyUnit: "kobo",
        internalLedgerBalance,
        escrowHeld,
        vendorPayables,
        riderPayables,
        customerWalletLiabilities,
        pendingRefundLiabilities,
        totalOwed,
        pendingVendorPayouts,
        pendingRiderPayouts,
        totalPendingPayouts: pendingVendorPayouts + pendingRiderPayouts,
        availableAfterObligations,
        flagged: availableAfterObligations < 0,
        generatedAt: new Date(),
      },
    };
  },

  async getOrderProfitBreakdown({ startDate, endDate, page = 1, limit = 25 } = {}) {
    const pageNumber = parsePage(page, 1), limitNumber = parsePage(limit, 25);
    const date = { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) };
    const transactions = await prisma.walletTransaction.findMany({
      where: { wallet: { ownerModel: "Admin" }, orderId: { not: null }, ...(startDate || endDate ? { date } : {}) },
      include: { order: { select: { orderCode: true } } }, orderBy: { date: "desc" },
    });
    const grouped = new Map();
    for (const tx of transactions) {
      const row = grouped.get(tx.orderId) || { orderId: tx.orderId, orderCode: tx.order?.orderCode, date: tx.date, commission: 0, serviceFee: 0, grossDeliveryFee: 0, netDeliveryMargin: 0, deliveryCompleted: false };
      if (tx.type === "credit" && tx.transactionType === "commission") row.commission += tx.amount;
      if (tx.type === "credit" && tx.transactionType === "service_fee") row.serviceFee += tx.amount;
      if (tx.transactionType === "delivery_fee") row.grossDeliveryFee += tx.amount;
      if (tx.transactionType === "delivery_spread") { row.netDeliveryMargin += numberValue(tx.reportingAmount); row.deliveryCompleted = true; }
      if (tx.date < row.date) row.date = tx.date;
      grouped.set(tx.orderId, row);
    }
    const rows = [...grouped.values()].map((row) => ({ ...row, platformGain: row.commission + row.serviceFee + row.netDeliveryMargin })).sort((a, b) => b.date - a.date);
    const totals = rows.reduce((out, row) => ({ totalCommission: out.totalCommission + row.commission, totalServiceFee: out.totalServiceFee + row.serviceFee, totalNetDeliveryMargin: out.totalNetDeliveryMargin + row.netDeliveryMargin, totalPlatformGain: out.totalPlatformGain + row.platformGain, orderCount: out.orderCount + 1 }), { totalCommission: 0, totalServiceFee: 0, totalNetDeliveryMargin: 0, totalPlatformGain: 0, orderCount: 0 });
    return { success: true, data: { moneyUnit: "kobo", orders: rows.slice((pageNumber - 1) * limitNumber, pageNumber * limitNumber), totals, pagination: { total: rows.length, page: pageNumber, limit: limitNumber, totalPages: Math.ceil(rows.length / limitNumber) } } };
  },

  async getDailyFinanceReport({ start, end, reportDate }) {
    const orders = await prisma.order.findMany({
      where: { paymentStatus: "paid", orderStatus: { in: ["delivered", "completed"] }, updatedAt: { gte: start, lt: end } },
      include: { items: true, vendorOrders: { include: { restaurant: { select: { id: true, storeName: true } } } }, walletTransactions: true },
      orderBy: { updatedAt: "desc" },
    });
    const restaurants = new Map();
    const rows = orders.map((order) => {
      const commissionLedger = order.walletTransactions.filter(tx => tx.type === "credit" && tx.transactionType === "commission").reduce((s, tx) => s + tx.amount, 0);
      const serviceLedger = order.walletTransactions.filter(tx => tx.type === "credit" && tx.transactionType === "service_fee").reduce((s, tx) => s + tx.amount, 0);
      const deliverySpread = order.walletTransactions.filter(tx => tx.transactionType === "delivery_spread").reduce((s, tx) => s + numberValue(tx.reportingAmount), 0);
      const commission = commissionLedger || order.vendorOrders.reduce((s, vo) => s + numberValue(vo.commission), 0);
      const vendorEarnings = order.vendorOrders.reduce((s, vo) => s + numberValue(vo.vendorTotal ?? vo.escrowAmount), 0);
      for (const vo of order.vendorOrders) {
        const current = restaurants.get(vo.restaurantId) || { restaurant: vo.restaurant.storeName, completedOrders: 0, foodSales: 0, commission: 0, vendorEarnings: 0 };
        current.completedOrders += 1; current.foodSales += numberValue(vo.vendorTotal) + numberValue(vo.commission);
        current.commission += numberValue(vo.commission); current.vendorEarnings += numberValue(vo.vendorTotal ?? vo.escrowAmount);
        restaurants.set(vo.restaurantId, current);
      }
      const serviceFee = serviceLedger || order.serviceFee;
      return { orderNumber: order.orderCode, completedAt: order.updatedAt, restaurants: order.vendorOrders.map(vo => vo.restaurant.storeName).join(", "), items: order.items.map(item => `${item.quantity} x ${item.name}`).join("; "), foodSubtotal: order.subtotal, deliveryFee: order.deliveryFee, serviceFee, totalPaid: order.total, commission, vendorEarnings, deliverySpread, platformRevenue: commission + serviceFee + deliverySpread };
    });
    const summary = rows.reduce((s, row) => ({ completedOrders: s.completedOrders + 1, grossMerchandiseValue: s.grossMerchandiseValue + row.foodSubtotal, grossDeliveryFees: s.grossDeliveryFees + row.deliveryFee, serviceFees: s.serviceFees + row.serviceFee, commission: s.commission + row.commission, vendorEarnings: s.vendorEarnings + row.vendorEarnings, deliverySpread: s.deliverySpread + row.deliverySpread, platformRevenue: s.platformRevenue + row.platformRevenue, customerPayments: s.customerPayments + row.totalPaid }), { completedOrders: 0, grossMerchandiseValue: 0, grossDeliveryFees: 0, serviceFees: 0, commission: 0, vendorEarnings: 0, deliverySpread: 0, platformRevenue: 0, customerPayments: 0 });
    return { moneyUnit: "kobo", reportDate, summary, restaurants: [...restaurants.values()], orders: rows };
  },
};

export const adminFinanceRepository = Object.fromEntries(
  Object.entries(adminFinanceRepositoryKobo).map(([name, operation]) => [
    name,
    async (...args) => moneyResponseToNaira(await operation(...args)),
  ])
);
