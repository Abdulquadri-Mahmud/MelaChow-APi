import prisma from "../../config/prisma.js";
import { applyGoLogisticsStatus } from "../go/verification.service.js";
import { processGoSamkaLogistics } from "../go/samkaGoDelivery.service.js";
import { deliveryContentsFrom } from "./deliveryContents.js";
import { sendOrderNotification, sendVendorNotification } from "../notification.service.js";
import { registerSamkaCallHooks, terminateActiveCallsForOrder } from "../call/callSession.service.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { calculateDeliveryRevenueSplitKobo } from "../postgres/riderPayout.js";
import { ensureGoLogisticsFinancialSchema } from "../go/goSchemaEnsure.js";

const SOURCE_MELACHOW = "MelaChow";
const TERMINAL_STATUSES = new Set([8, 9, 10]);
const STATUS_BY_NAME = Object.freeze({ Pending: 1, SearchingForRider: 2, Assigned: 3, Accepted: 4, ArrivedAtPickup: 5, PickedUp: 6, InTransit: 7, Delivered: 8, Cancelled: 9, Failed: 10 });

export const deliveryProvider = () => String(process.env.DELIVERY_PROVIDER || "melachow").trim().toLowerCase();
export const usesSamkaLogistics = () => deliveryProvider() === "samka";
export const usesSamkaNetFeeEndpoint = () =>
  String(process.env.SAMKA_NET_FEE_ENABLED ?? "true").trim().toLowerCase() !== "false";

const deliveryCreateEndpoint = () =>
  usesSamkaNetFeeEndpoint() ? "/api/source-deliveries/net-fee" : "/api/source-deliveries";

const numberFrom = (...values) => {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const moneyToKobo = (value) => {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > Number.MAX_SAFE_INTEGER / 100) return null;
  return BigInt(Math.round(parsed * 100));
};

const locationFrom = (value = {}, fallbackAddress = "") => ({
  latitude: numberFrom(value.latitude, value.lat, value.coordinates?.lat, value.location?.lat),
  longitude: numberFrom(value.longitude, value.lng, value.lon, value.coordinates?.lng, value.location?.lng),
  address: String(value.formattedAddress || value.addressLine || value.address || fallbackAddress || "").trim(),
  landmark: value.landmark ? String(value.landmark) : null,
  city: String(value.cityName || value.city || "").trim(),
});

const assertLocation = (location, label) => {
  if (!Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) || !location.address) {
    throw new Error(`${label} requires verified latitude, longitude, and a formatted address`);
  }
};

const config = () => {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  const sourceKey = String(process.env.SAMKA_LOGISTICS_SOURCE_KEY || "");
  if (!baseUrl || !sourceKey) throw new Error("SAMKA_LOGISTICS_BASE_URL and SAMKA_LOGISTICS_SOURCE_KEY are required");
  return { baseUrl, sourceKey };
};

const request = async (path, init = {}) => {
  const { baseUrl, sourceKey } = config();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.SAMKA_LOGISTICS_TIMEOUT_MS || 10000));
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "X-Logistics-Source-Key": sourceKey, ...init.headers },
    });
    const raw = await response.text();
    let body = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* retain diagnostic text */ }
    if (!response.ok) {
      const error = new Error(`Samka Logistics request failed with status ${response.status}`);
      error.statusCode = response.status;
      error.responseBody = body;
      throw error;
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
};

const deliveryIdFrom = (result) => {
  const response = result?.data && typeof result.data === "object" ? result.data : result;
  return typeof response === "string" ? response : response?.id || response?.deliveryId || null;
};

async function verifySamkaDeliveryIdentity(externalDeliveryId, delivery) {
  const remote = await request(`/api/source-deliveries/${externalDeliveryId}?source=${SOURCE_MELACHOW}`);
  // Samka's DeliveryJobDto names the source reference "orderNumber".
  const remoteReference = remote?.sourceOrderReference ?? remote?.orderNumber;
  if (String(remote?.sourceOrderId || "") !== String(delivery.sourceOrderId)
    || String(remoteReference || "") !== String(delivery.sourceOrderReference)) {
    throw new Error("Samka delivery identity does not match the MelaChow vendor order");
  }
  return remote;
}

const resolveGrossDeliveryFeeKobo = (vendorOrder, order) => {
  const vendorDeliveryFee = (order.vendorDeliveryFees || []).find(
    (entry) => String(entry.restaurantId) === String(vendorOrder.restaurantId),
  );
  const rawFeeKobo = Number(vendorDeliveryFee?.deliveryFee ?? order.deliveryFee ?? vendorOrder.deliveryShare ?? 0);
  const promoOriginalFeeNaira = Number(
    order.vendorDeliveryPromo?.originalDeliveryFee
      ?? order.freeDeliveryPromo?.originalDeliveryFee
      ?? 0,
  );
  const snapshotBaseFeeKobo = Number(
    vendorDeliveryFee?.pricingSnapshot?.fallbackFlatFeeKobo
      ?? vendorDeliveryFee?.pricingSnapshot?.baseFeeKobo
      ?? 0,
  );
  return rawFeeKobo > 0
    ? rawFeeKobo
    : promoOriginalFeeNaira > 0
      ? Math.round(promoOriginalFeeNaira * 100)
      : snapshotBaseFeeKobo;
};

/**
 * Computes MelaChow's retained delivery commission and the net rider fee sent to
 * SamkaTech Logistics. Always evaluates against the base/independent commission tier
 * ("own") because SamkaTech Logistics manages any separate fleet deduction itself.
 */
export const calculateSamkaNetFeeSplit = (grossFeeKobo, platformConfig = {}) => {
  const safeFeeKobo = Math.max(0, Math.round(Number(grossFeeKobo) || 0));
  const split = calculateDeliveryRevenueSplitKobo(safeFeeKobo, platformConfig || {}, "own");
  const melachowCommissionKobo = Math.max(0, Math.min(safeFeeKobo, Number(split.platformDeliveryTotalKobo || 0)));
  const riderFeeKobo = Math.max(0, safeFeeKobo - melachowCommissionKobo);
  return {
    grossFeeKobo: safeFeeKobo,
    melachowCommissionKobo,
    riderFeeKobo,
    riderFeeNaira: Number((riderFeeKobo / 100).toFixed(2)),
    melachowCommissionNaira: Number((melachowCommissionKobo / 100).toFixed(2)),
    commissionPct: split.riderCommissionPct,
  };
};

const loadSafePlatformConfig = async () => {
  try {
    return (await getPlatformConfig()) || {};
  } catch {
    return {};
  }
};

export const buildSamkaDeliveryPayload = async (delivery, platformConfigOverride = null) => {
  const vendorOrder = delivery.vendorOrder;
  const order = vendorOrder.userOrder;
  const vendor = vendorOrder.restaurant;
  const pickup = locationFrom({
    ...(vendor.address && typeof vendor.address === "object" ? vendor.address : {}),
    latitude: vendor.pickupLatitude,
    longitude: vendor.pickupLongitude,
    formattedAddress: vendor.pickupFormattedAddress,
  }, vendor.storeName);
  const dropoff = locationFrom(order.deliveryAddress || {});
  assertLocation(pickup, "Vendor pickup location");
  assertLocation(dropoff, "Customer delivery location");

  const feeKobo = resolveGrossDeliveryFeeKobo(vendorOrder, order);
  const platformConfig = platformConfigOverride ?? await loadSafePlatformConfig();
  const feeSplit = calculateSamkaNetFeeSplit(feeKobo, platformConfig);
  const distanceEntry = order.vendorDeliveryFees?.find((entry) => entry.restaurantId === vendorOrder.restaurantId);
  if (!Number.isFinite(feeSplit.riderFeeNaira) || feeSplit.riderFeeNaira < 0) {
    throw new Error("Samka delivery fee configuration is invalid");
  }

  const businessId = String(vendor.id || vendorOrder.restaurantId || "").trim();
  if (!businessId) {
    throw new Error("Stable restaurant businessId is required for Samka delivery dispatch");
  }

  const basePayload = {
    source: SOURCE_MELACHOW,
    sourceOrderId: delivery.sourceOrderId,
    sourceOrderReference: delivery.sourceOrderReference,
    businessId,
    pickup,
    dropoff,
    requiredVehicleType: String(process.env.SAMKA_REQUIRED_VEHICLE_TYPE || "Motorcycle"),
    estimatedDistance: Number(((distanceEntry?.distanceMeters || 0) / 1000).toFixed(3)),
    commercialPolicyVersion: Number(process.env.SAMKA_COMMERCIAL_POLICY_VERSION || 1),
    currency: "NGN",
    ...deliveryContentsFrom(vendorOrder),
    pickupContactPhone: vendor.phone || null,
    dropoffContactPhone: order.phone || null,
  };

  if (usesSamkaNetFeeEndpoint()) {
    return {
      payload: {
        ...basePayload,
        riderFee: feeSplit.riderFeeNaira,
      },
      feeSplit,
    };
  }

  return {
    payload: {
      ...basePayload,
      estimatedFee: Number(Math.max(0, feeKobo / 100).toFixed(2)),
      riderCommission: 0,
    },
    feeSplit,
  };
};

export async function queueSamkaDelivery(vendorOrderId) {
  const vendorOrder = await prisma.vendorOrder.findUnique({
    where: { id: vendorOrderId },
    select: { id: true, userOrder: { select: { orderCode: true } } },
  });
  if (!vendorOrder) throw new Error("Vendor order not found while queuing Samka delivery");
  return prisma.logisticsDelivery.upsert({
    where: { vendorOrderId },
    create: {
      vendorOrderId,
      sourceOrderId: vendorOrderId,
      sourceOrderReference: `${vendorOrder.userOrder.orderCode}:${vendorOrderId.slice(0, 8)}`,
    },
    update: {},
  });
}

const loadDelivery = (id) => prisma.logisticsDelivery.findUnique({
  where: { id },
  include: {
    vendorOrder: {
      include: {
        restaurant: true,
        userOrder: { include: { vendorDeliveryFees: true } },
      },
    },
  },
});

export async function dispatchSamkaDelivery(id) {
  const delivery = await loadDelivery(id);
  if (!delivery || delivery.externalDeliveryId || delivery.dispatchStatus === "dispatched") return delivery;
  const now = new Date();
  // A request can be triggered by both the ready-status handler and the retry
  // worker. Claim the row before making the external POST so those paths cannot
  // create two jobs for the same vendor order concurrently.
  const leaseExpiredBefore = new Date(Date.now() - 2 * 60_000);
  const claim = await prisma.logisticsDelivery.updateMany({
    where: {
      id,
      externalDeliveryId: null,
      OR: [
        { dispatchStatus: { in: ["pending", "retry"] } },
        { dispatchStatus: "dispatching", lastAttemptAt: { lt: leaseExpiredBefore } },
      ],
    },
    data: { dispatchStatus: "dispatching", lastAttemptAt: now, attempts: { increment: 1 } },
  });
  if (!claim.count) return loadDelivery(id);
  const attempt = delivery.attempts + 1;
  try {
    const { payload } = await buildSamkaDeliveryPayload(delivery);
    const result = await request(deliveryCreateEndpoint(), { method: "POST", body: JSON.stringify(payload) });
    const response = result?.data && typeof result.data === "object" ? result.data : result;
    const externalDeliveryId = deliveryIdFrom(result);
    if (!externalDeliveryId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(externalDeliveryId))) {
      throw new Error("Samka Logistics did not return a valid delivery ID");
    }
    if (response?.sourceOrderId && String(response.sourceOrderId) !== String(delivery.sourceOrderId)) {
      throw new Error("Samka Logistics returned a delivery for a different source order");
    }
    if (response?.sourceOrderReference && String(response.sourceOrderReference) !== String(delivery.sourceOrderReference)) {
      throw new Error("Samka Logistics returned a delivery with a different order reference");
    }
    const remote = await verifySamkaDeliveryIdentity(externalDeliveryId, delivery);
    const remoteStatus = STATUS_BY_NAME[remote?.status] || Number(remote?.status) || 1;
    const saved = await prisma.logisticsDelivery.updateMany({
      where: { id, externalDeliveryId: null, dispatchStatus: "dispatching", lastAttemptAt: now },
      data: { externalDeliveryId, externalStatus: remoteStatus, dispatchStatus: "dispatched", lastSyncedAt: now, lastError: null, requestPayload: payload, responsePayload: remote },
    });
    if (!saved.count) {
      const current = await loadDelivery(id);
      if (current?.externalDeliveryId === externalDeliveryId) return current;
      throw new Error("Samka delivery claim changed before its response could be saved; reconcile by source order before retrying");
    }
    return loadDelivery(id);
  } catch (error) {
    const errorPayload = error.responseBody && typeof error.responseBody === "object"
      ? error.responseBody
      : error.responseBody
        ? { raw: String(error.responseBody).slice(0, 1000) }
        : undefined;
    await prisma.logisticsDelivery.updateMany({
      where: { id, dispatchStatus: "dispatching", lastAttemptAt: now },
      data: {
        dispatchStatus: "retry",
        nextAttemptAt: new Date(Date.now() + Math.min(15 * 60_000, 30_000 * (2 ** Math.min(attempt - 1, 5)))),
        lastError: error.message.slice(0, 1000),
        ...(errorPayload !== undefined ? { responsePayload: errorPayload } : {}),
      },
    });
    throw error;
  }
}

const parentStatus = (statuses) => {
  if (statuses.length === 1) return statuses[0];
  if (statuses.every((s) => s === "completed")) return "completed";
  if (statuses.every((s) => s === "delivered" || s === "completed")) return "delivered";
  for (const status of ["out_for_delivery", "rider_assigned", "ready_for_pickup", "preparing", "accepted", "pending"]) {
    if (statuses.includes(status)) return status;
  }
  return statuses.every((s) => s === "cancelled") ? "cancelled" : "pending";
};

async function applyExternalStatus(delivery, externalStatus, responsePayload) {
  const mapped = externalStatus >= 6 ? "out_for_delivery" : externalStatus >= 4 ? "rider_assigned" : "ready_for_pickup";
  const platformConfig = externalStatus === 8 ? await loadSafePlatformConfig() : null;
  let samkaJobSnapshot = responsePayload?.data && typeof responsePayload.data === "object" ? responsePayload.data : responsePayload;
  const hasWebhookFleetData =
    samkaJobSnapshot?.fleetCommissionAmount != null ||
    samkaJobSnapshot?.fleetCommission != null ||
    samkaJobSnapshot?.riderEarning != null ||
    samkaJobSnapshot?.estimatedEarning != null;
  if (
    externalStatus === 8 &&
    delivery.externalDeliveryId &&
    !hasWebhookFleetData
  ) {
    try {
      const fetched = await request(`/api/source-deliveries/${delivery.externalDeliveryId}?source=${SOURCE_MELACHOW}`);
      if (fetched && typeof fetched === "object") samkaJobSnapshot = fetched;
    } catch {
      // Non-fatal: continue settlement with base MelaChow commission split if Samka lookup fails
    }
  }
  const transition = await prisma.$transaction(async (tx) => {
    const current = await tx.vendorOrder.findUnique({ where: { id: delivery.vendorOrderId }, include: { userOrder: { include: { vendorOrders: true, vendorDeliveryFees: true } }, restaurant: true } });
    if (!current) throw new Error("Vendor order no longer exists");
    const freshDelivery = await tx.logisticsDelivery.findUnique({ where: { id: delivery.id }, select: { externalStatus: true } });
    if (Number.isFinite(Number(freshDelivery?.externalStatus)) && Number(freshDelivery.externalStatus) > externalStatus) {
      return { stale: true, changed: false, externalChanged: false, status: current.orderStatus, customerMilestone: null };
    }
    let nextVendorStatus = mapped;
    let deliverySettlement = null;

    if (externalStatus === 8) {
      nextVendorStatus = "delivered";
      if (!current.escrowReleased) {
        const amount = Number(current.escrowAmount || 0);
        const adminWallet = await tx.wallet.findFirst({ where: { ownerModel: "Admin" }, orderBy: { createdAt: "asc" } });
        if (amount > 0 && (!adminWallet || adminWallet.balance < amount)) throw new Error("Cannot release vendor escrow: admin wallet balance is insufficient");
        const vendorWallet = await tx.wallet.upsert({ where: { ownerId_ownerModel: { ownerId: current.restaurantId, ownerModel: "Vendor" } }, create: { ownerId: current.restaurantId, ownerModel: "Vendor", balance: 0, totalEarned: 0 }, update: {} });
        if (amount > 0) {
          await tx.wallet.update({ where: { id: adminWallet.id }, data: { balance: { decrement: amount } } });
          await tx.wallet.update({ where: { id: vendorWallet.id }, data: { balance: { increment: amount }, totalEarned: { increment: amount } } });
          await tx.walletTransaction.createMany({ data: [
            { walletId: adminWallet.id, type: "debit", amount, description: `Escrow release to vendor for VendorOrder ${current.id}`, transactionType: "escrow_release", orderId: current.userOrderId, metadata: { logisticsProvider: "samka", externalDeliveryId: delivery.externalDeliveryId } },
            { walletId: vendorWallet.id, type: "credit", amount, description: `Food revenue released from escrow for VendorOrder ${current.id}`, transactionType: "escrow_release", orderId: current.userOrderId, metadata: { logisticsProvider: "samka", externalDeliveryId: delivery.externalDeliveryId } },
          ] });
        }

        // Record MelaChow's retained delivery commission and any Samka fleet usage share
        // upon successful delivery (never on acceptance). SamkaTech Logistics credits the
        // rider's wallet directly and returns fleetCommission / estimatedEarning on the job.
        const grossFeeKobo = resolveGrossDeliveryFeeKobo(current, current.userOrder);
        const feeSplit = calculateSamkaNetFeeSplit(grossFeeKobo, platformConfig || {});
        const rawFleetCommissionNaira = Number(
          samkaJobSnapshot?.fleetCommissionAmount ?? samkaJobSnapshot?.fleetCommission ?? 0
        );
        const fleetUsageShareKobo = Number.isFinite(rawFleetCommissionNaira) && rawFleetCommissionNaira > 0
          ? Math.min(feeSplit.riderFeeKobo, Math.round(rawFleetCommissionNaira * 100))
          : 0;
        const rawEstimatedEarningNaira =
          samkaJobSnapshot?.riderEarning ?? samkaJobSnapshot?.estimatedEarning;
        const riderEarningKobo =
          rawEstimatedEarningNaira !== undefined && rawEstimatedEarningNaira !== null && Number.isFinite(Number(rawEstimatedEarningNaira))
            ? Math.max(0, Math.round(Number(rawEstimatedEarningNaira) * 100))
            : Math.max(0, feeSplit.riderFeeKobo - fleetUsageShareKobo);
        const totalPlatformDeliveryRevenueKobo = feeSplit.melachowCommissionKobo + fleetUsageShareKobo;
        const ownershipType = fleetUsageShareKobo > 0 ? "platform" : "independent";

        if (adminWallet && totalPlatformDeliveryRevenueKobo > 0) {
          const existingSpread = tx.walletTransaction?.findFirst
            ? await tx.walletTransaction.findFirst({
                where: { orderId: current.userOrderId, transactionType: "delivery_spread" },
                select: { id: true },
              })
            : null;
          if (!existingSpread && tx.walletTransaction?.create) {
            await tx.walletTransaction.create({
              data: {
                walletId: adminWallet.id,
                type: "credit",
                amount: 0,
                reportingAmount: totalPlatformDeliveryRevenueKobo,
                description: `Delivery spread (Samka ${ownershipType === "platform" ? "Fleet" : "Independent"}): ₦${(feeSplit.melachowCommissionKobo / 100).toFixed(0)} commission${fleetUsageShareKobo > 0 ? ` + ₦${(fleetUsageShareKobo / 100).toFixed(0)} fleet usage` : ""} | Rider payout ₦${(riderEarningKobo / 100).toFixed(0)}`,
                transactionType: "delivery_spread",
                orderId: current.userOrderId,
                metadata: {
                  logisticsProvider: "samka",
                  externalDeliveryId: delivery.externalDeliveryId,
                  ownershipType,
                  grossDeliveryFeeKobo: feeSplit.grossFeeKobo,
                  samkaFundedRiderFeeKobo: feeSplit.riderFeeKobo,
                  riderPayoutKobo: riderEarningKobo,
                  riderCommissionKobo: feeSplit.melachowCommissionKobo,
                  fleetUsageShareKobo,
                },
              },
            });
          }
        }

        deliverySettlement = {
          settledAt: new Date().toISOString(),
          grossFeeKobo: feeSplit.grossFeeKobo,
          melachowCommissionKobo: feeSplit.melachowCommissionKobo,
          fleetUsageShareKobo,
          totalPlatformDeliveryRevenueKobo,
          riderFeeKobo: feeSplit.riderFeeKobo,
          riderEarningKobo,
          ownershipType,
          commissionPct: feeSplit.commissionPct,
          logisticsCreditsRiderWallet: true,
        };
      }
    }

    const siblingStatuses = current.userOrder.vendorOrders.map((row) => row.id === current.id ? nextVendorStatus : row.orderStatus);
    const changed = current.orderStatus !== nextVendorStatus;
    const statusLog = Array.isArray(current.userOrder.statusLog) ? current.userOrder.statusLog : [];
    await tx.vendorOrder.update({ where: { id: current.id }, data: { orderStatus: nextVendorStatus, ...(externalStatus === 8 ? { escrowReleased: true } : {}) } });
    const previousRiderId = String(delivery.assignedRider?.id || delivery.assignedRider?.riderId || current.userOrder.riderAssignment?.rider?.id || "").trim() || null;
    const assignedRider = responsePayload?.rider || responsePayload?.data?.rider || delivery.assignedRider || current.userOrder.riderAssignment?.rider || null;
    const nextRiderId = String(assignedRider?.id || assignedRider?.riderId || "").trim() || null;
    const riderReassigned = Boolean(previousRiderId && nextRiderId && previousRiderId.toLowerCase() !== nextRiderId.toLowerCase());
    const assignment = current.userOrder.riderAssignment && typeof current.userOrder.riderAssignment === "object"
      ? current.userOrder.riderAssignment : {};
    const notifiedMilestones = assignment.customerNotifiedMilestones && typeof assignment.customerNotifiedMilestones === "object"
      ? assignment.customerNotifiedMilestones : {};
    const previousCustomerMilestone = Number(notifiedMilestones[delivery.externalDeliveryId] || 0);
    const customerMilestone = [4, 5, 7, 8].includes(externalStatus) && externalStatus > previousCustomerMilestone
      ? externalStatus : null;
    await tx.order.update({ where: { id: current.userOrderId }, data: {
      orderStatus: parentStatus(siblingStatuses),
      ...(deliverySettlement ? { riderEarnings: deliverySettlement.riderEarningKobo } : {}),
      riderAssignment: {
        ...assignment,
        provider: "samka",
        externalDeliveryId: delivery.externalDeliveryId,
        status: nextVendorStatus,
        externalStatus,
        rider: assignedRider,
        ...(deliverySettlement ? { settlement: deliverySettlement } : {}),
        ...(customerMilestone ? { customerNotifiedMilestones: { ...notifiedMilestones, [delivery.externalDeliveryId]: customerMilestone } } : {}),
      },
      statusLog: changed ? [...statusLog, { status: nextVendorStatus, changedBy: "samka_logistics", timestamp: new Date().toISOString() }] : statusLog,
    } });
    await tx.logisticsDelivery.update({ where: { id: delivery.id }, data: { externalStatus, dispatchStatus: TERMINAL_STATUSES.has(externalStatus) ? "terminal" : "dispatched", lastSyncedAt: new Date(), lastError: null, responsePayload, assignedRider } });
    return {
      changed,
      externalChanged: freshDelivery?.externalStatus !== externalStatus,
      externalStatus,
      status: nextVendorStatus,
      customerMilestone,
      orderId: current.userOrder.orderCode,
      orderDatabaseId: current.userOrder.legacyMongoId || current.userOrder.id,
      userId: current.userOrder.user?.legacyMongoId || current.userOrder.userId,
      vendorId: current.restaurant?.legacyMongoId || current.restaurantId,
      vendorOrderId: current.legacyMongoId || current.id,
      restaurantName: current.restaurant?.storeName,
      riderName: assignedRider?.name || null,
      rider: assignedRider,
      riderReassigned,
      orderUuid: current.userOrderId,
      vendorOrderUuid: current.id,
    };
  }, { isolationLevel: "Serializable" });
  if (transition.stale) return transition;
  if (externalStatus === 8 || transition.riderReassigned) {
    await terminateActiveCallsForOrder({
      orderId: transition.orderUuid,
      vendorOrderId: transition.vendorOrderUuid,
      externalDeliveryId: delivery.externalDeliveryId,
      reason: externalStatus === 8 ? "order_delivered" : "rider_reassigned",
    });
  }
  if (transition.changed || transition.customerMilestone || (transition.externalChanged && [5, 7].includes(externalStatus))) await notifySamkaOrderTransition(transition);
  return transition;
}

async function notifySamkaOrderTransition(transition) {
  const { status, externalStatus, customerMilestone, orderId, orderDatabaseId, userId, vendorId, vendorOrderId, restaurantName, riderName } = transition;
  const milestoneStatus = ({ 4: "rider_assigned", 5: "rider_arrived", 7: "rider_on_the_way", 8: "delivered" })[customerMilestone];
  const shouldNotifyCustomer = Boolean(milestoneStatus) || ["cancelled", "failed"].includes(status);
  const notifications = shouldNotifyCustomer ? [sendOrderNotification(userId, orderId, milestoneStatus || status, {
    orderId, orderDatabaseId, restaurantName, riderName,
  })] : [];
  const vendorType = externalStatus === 5 || externalStatus === 7 ? "general"
    : status === "rider_assigned" ? "vendor_rider_assigned"
    : status === "delivered" ? "vendor_order_delivered" : "general";
  const vendorDetails = {
    orderId,
    orderDatabaseId: vendorOrderId,
    restaurantName,
    riderName,
    ...(status === "out_for_delivery" ? { title: "Order picked up", message: `Order #${orderId} was picked up and is on its way to the customer.` } : {}),
    ...(externalStatus === 5 ? { title: "Rider at restaurant", message: `The rider has arrived to collect Order #${orderId}.` } : {}),
    ...(externalStatus === 7 ? { title: "Rider on the way", message: `The rider is on the way to the customer with Order #${orderId}.` } : {}),
    ...(["cancelled", "failed"].includes(status) ? { title: "Delivery update", message: `Delivery for Order #${orderId} was ${status}. Check the order for details.` } : {}),
  };
  notifications.push(sendVendorNotification(vendorId, orderId, vendorType, vendorDetails));
  const results = await Promise.allSettled(notifications);
  results.forEach((result, index) => {
    if (result.status === "rejected") console.error(`Samka ${index === 0 && shouldNotifyCustomer ? "customer" : "vendor"} notification failed for ${orderId}:`, result.reason);
  });
}

async function applyTerminalStatus(delivery, status, responsePayload, reason) {
  const nextStatus = status === 9 ? "cancelled" : "failed";
  const transition = await prisma.$transaction(async (tx) => {
    const current = await tx.vendorOrder.findUnique({ where: { id: delivery.vendorOrderId }, include: { userOrder: { include: { vendorOrders: true } }, restaurant: true } });
    if (!current) throw new Error("Vendor order was not found");
    const previousStatus = current.orderStatus;
    const changed = previousStatus !== nextStatus;
    const siblingStatuses = current.userOrder.vendorOrders.map((row) => row.id === current.id ? nextStatus : row.orderStatus);
    const nextParentStatus = parentStatus(siblingStatuses);
    const statusLog = Array.isArray(current.userOrder.statusLog) ? current.userOrder.statusLog : [];
    await tx.vendorOrder.update({ where: { id: current.id }, data: { orderStatus: nextStatus } });

    let paymentStatus = current.userOrder.paymentStatus;
    let refundCreated = null;
    if (
      current.userOrder.paymentStatus === "paid"
      && !current.escrowReleased
      && ["cancelled", "failed"].includes(nextParentStatus)
    ) {
      const existingRefund = await tx.refund.findFirst({ where: { orderId: current.userOrderId } });
      if (existingRefund) {
        paymentStatus = existingRefund.status === "completed" ? "refunded" : current.userOrder.paymentStatus;
      } else {
        const refundAmount = BigInt(current.userOrder.total || 0);
        if (refundAmount > 0n) {
          const adminWallet = await tx.wallet.findFirst({ where: { ownerModel: "Admin" } });
          let credited = false;
          if (adminWallet) {
            const debited = await tx.wallet.updateMany({
              where: { id: adminWallet.id, balance: { gte: refundAmount } },
              data: { balance: { decrement: refundAmount } },
            });
            if (debited.count === 1) {
              const userWallet = await tx.wallet.upsert({
                where: { ownerId_ownerModel: { ownerId: current.userOrder.userId, ownerModel: "User" } },
                create: { ownerId: current.userOrder.userId, ownerModel: "User", balance: refundAmount },
                update: { balance: { increment: refundAmount } },
              });
              await tx.walletTransaction.createMany({
                data: [
                  {
                    walletId: adminWallet.id,
                    type: "debit",
                    amount: refundAmount,
                    transactionType: "refund",
                    orderId: current.userOrderId,
                    description: `Auto-refund for Samka ${nextStatus} Order ${current.userOrder.orderCode}`,
                    metadata: { source: "samka_terminal_auto_refund", externalDeliveryId: delivery.externalDeliveryId, reason },
                  },
                  {
                    walletId: userWallet.id,
                    type: "credit",
                    amount: refundAmount,
                    transactionType: "refund",
                    orderId: current.userOrderId,
                    description: `Refund for ${nextStatus} delivery on Order ${current.userOrder.orderCode}`,
                    metadata: { source: "samka_terminal_auto_refund", externalDeliveryId: delivery.externalDeliveryId, reason },
                  },
                ],
              });
              credited = true;
              paymentStatus = "refunded";
            }
          }
          refundCreated = await tx.refund.create({
            data: {
              orderId: current.userOrderId,
              userId: current.userOrder.userId,
              amount: refundAmount,
              reason: reason || `Samka delivery ${nextStatus}`,
              status: credited ? "completed" : "pending",
              metadata: {
                originalTotal: Number(refundAmount),
                commissionRetained: 0,
                orderStatusAtCancellation: previousStatus,
                walletCreditSucceeded: credited,
                externalDeliveryId: delivery.externalDeliveryId,
                notes: credited
                  ? "Automatic full refund credited to customer wallet after Samka terminal delivery status"
                  : "Admin wallet missing or insufficient; manual wallet credit required",
              },
            },
          });
        }
      }
    }

    await tx.order.update({
      where: { id: current.userOrderId },
      data: {
        orderStatus: nextParentStatus,
        paymentStatus,
        riderAssignment: { provider: "samka", externalDeliveryId: delivery.externalDeliveryId, status: nextStatus },
        statusLog: changed ? [...statusLog, { status: nextStatus, changedBy: "samka_logistics", timestamp: new Date().toISOString() }] : statusLog,
      },
    });
    await tx.logisticsDelivery.update({ where: { id: delivery.id }, data: { externalStatus: status, dispatchStatus: "terminal", lastSyncedAt: new Date(), lastError: reason, responsePayload } });
    return {
      changed,
      status: nextStatus,
      refundStatus: refundCreated?.status || null,
      orderId: current.userOrder.orderCode,
      orderDatabaseId: current.userOrder.legacyMongoId || current.userOrder.id,
      userId: current.userOrder.userId,
      vendorId: current.restaurant?.legacyMongoId || current.restaurantId,
      vendorOrderId: current.legacyMongoId || current.id,
      restaurantName: current.restaurant?.storeName,
      orderUuid: current.userOrderId,
      vendorOrderUuid: current.id,
    };
  }, { isolationLevel: "Serializable" });
  await terminateActiveCallsForOrder({
    orderId: transition.orderUuid,
    vendorOrderId: transition.vendorOrderUuid,
    externalDeliveryId: delivery.externalDeliveryId,
    reason: `order_${nextStatus}`,
  });
  if (transition.changed) await notifySamkaOrderTransition(transition);
  return transition;
}

export async function ensureSamkaDeliveryContents(delivery, remote) {
  // Older Samka deployments do not return items: wait until the new contract is available.
  if (!Array.isArray(remote?.items)) return;
  const full = await loadDelivery(delivery.id);
  if (!full) return;
  const contents = deliveryContentsFrom(full.vendorOrder);
  const needsStore = !remote.pickupBusinessName && contents.pickupBusinessName;
  const needsItems = remote.items.length === 0 && contents.items.length > 0;
  if (!needsStore && !needsItems) return;
  const { payload } = await buildSamkaDeliveryPayload(full);
  const result = await request(deliveryCreateEndpoint(), { method: "POST", body: JSON.stringify(payload) });
  const id = typeof result === "string" ? result : result?.id || result?.deliveryId;
  if (id !== delivery.externalDeliveryId) throw new Error("Samka contents update did not return the existing delivery");
  await prisma.logisticsDelivery.update({ where: { id: delivery.id }, data: { requestPayload: payload } });
}
export async function reconcileSamkaDelivery(delivery) {
  let result;
  try {
    result = await request(`/api/source-deliveries/${delivery.externalDeliveryId}?source=${SOURCE_MELACHOW}`);
  } catch (error) {
    // An idempotent POST by sourceOrderId recovers Samka's canonical ID if a
    // stale MelaChow mapping points elsewhere. Verify both order identifiers
    // before changing the stored external ID.
    if (error.statusCode !== 404) throw error;
    const fullDelivery = await loadDelivery(delivery.id);
    if (!fullDelivery) throw new Error("MelaChow source delivery no longer exists");
    const { payload } = await buildSamkaDeliveryPayload(fullDelivery);
    const createResult = await request(deliveryCreateEndpoint(), { method: "POST", body: JSON.stringify(payload) });
    const canonicalId = deliveryIdFrom(createResult);
    if (!canonicalId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(canonicalId))) {
      throw new Error("Samka could not return a canonical delivery ID for this source order");
    }
    result = await verifySamkaDeliveryIdentity(canonicalId, fullDelivery);
    await prisma.logisticsDelivery.update({
      where: { id: delivery.id },
      data: { externalDeliveryId: canonicalId, lastError: null, lastSyncedAt: new Date(), responsePayload: result },
    });
    delivery = { ...delivery, externalDeliveryId: canonicalId };
  }
  const status = typeof result?.status === "string" && STATUS_BY_NAME[result.status]
    ? STATUS_BY_NAME[result.status]
    : Number(result?.status);
  if (!Number.isInteger(status)) throw new Error("Samka Logistics status response is invalid");
  if (status === 9 || status === 10) {
    await applyTerminalStatus(delivery, status, result, result?.cancellationReason || result?.failureReason || `Samka terminal status ${status}`);
    return;
  }
  await applyExternalStatus(delivery, status, result);
  if (!TERMINAL_STATUSES.has(status)) await ensureSamkaDeliveryContents(delivery, result);
}

export async function cancelSamkaDelivery(externalDeliveryId, reason = "Cancelled by MelaChow") {
  return request(`/api/source-deliveries/${externalDeliveryId}/cancel?source=${SOURCE_MELACHOW}`, {
    method: "POST",
    body: JSON.stringify(String(reason || "Cancelled by MelaChow")),
  });
}

export async function cancelQueuedSamkaDeliveryForVendorOrder(vendorOrderId, reason) {
  const delivery = await prisma.logisticsDelivery.findUnique({ where: { vendorOrderId } });
  if (!delivery || delivery.dispatchStatus === "terminal") return delivery;
  if (delivery.externalDeliveryId) await cancelSamkaDelivery(delivery.externalDeliveryId, reason);
  await terminateActiveCallsForOrder({
    vendorOrderId,
    externalDeliveryId: delivery.externalDeliveryId,
    reason: "order_cancelled",
  });
  return prisma.logisticsDelivery.update({
    where: { id: delivery.id },
    data: { dispatchStatus: "terminal", externalStatus: 9, lastError: String(reason || "Cancelled by MelaChow"), lastSyncedAt: new Date() },
  });
}

export async function notifySamkaRiderCallEvent(externalDeliveryId, payload) {
  if (!externalDeliveryId) return null;
  return request(`/api/source-deliveries/${externalDeliveryId}/call-notification?source=${SOURCE_MELACHOW}`, {
    method: "POST",
    body: JSON.stringify(payload || {}),
  });
}

export async function refreshSamkaDeliveryRider(delivery) {
  if (!delivery?.externalDeliveryId) return null;
  const details = await request(`/api/source-deliveries/${delivery.externalDeliveryId}/details?source=${SOURCE_MELACHOW}`);
  const rawRider = details?.rider || details?.data?.rider || null;
  if (!rawRider) return null;
  const normalized = {
    id: rawRider.id || rawRider.riderId || null,
    name: rawRider.fullName || rawRider.name || "Delivery Rider",
    fullName: rawRider.fullName || rawRider.name || "Delivery Rider",
    avatar: rawRider.profileImageUrl || rawRider.avatar || null,
    profileImageUrl: rawRider.profileImageUrl || rawRider.avatar || null,
    vehicleType: rawRider.vehicleType || null,
  };
  await prisma.logisticsDelivery.update({
    where: { id: delivery.id },
    data: { assignedRider: normalized, lastSyncedAt: new Date() },
  });
  return normalized;
}

registerSamkaCallHooks({
  notifyRiderCallEvent: notifySamkaRiderCallEvent,
  refreshDeliveryRider: refreshSamkaDeliveryRider,
});

export async function backfillSamkaFleetSettlements() {
  const platformConfig = await loadSafePlatformConfig();
  const adminWallet = await prisma.wallet.findFirst({
    where: { ownerModel: "Admin" },
    orderBy: { createdAt: "asc" },
  });
  if (!adminWallet) throw new Error("Admin wallet not found");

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
                select: { id: true },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  let backfilled = 0;
  let skipped = 0;
  const details = [];

  for (const delivery of deliveries) {
    const vendorOrder = delivery.vendorOrder;
    const order = vendorOrder?.userOrder;
    if (!order || (order.walletTransactions || []).length > 0) {
      skipped += 1;
      continue;
    }

    let samkaJob = null;
    try {
      samkaJob = await request(`/api/source-deliveries/${delivery.externalDeliveryId}?source=${SOURCE_MELACHOW}`);
    } catch {
      // Non-fatal fallback
    }

    const grossFeeKobo = resolveGrossDeliveryFeeKobo(vendorOrder, order);
    const feeSplit = calculateSamkaNetFeeSplit(grossFeeKobo, platformConfig || {});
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

    await prisma.$transaction(async (tx) => {
      const existing = await tx.walletTransaction.findFirst({
        where: { orderId: order.id, transactionType: "delivery_spread" },
        select: { id: true },
      });
      if (existing) return;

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

    backfilled += 1;
    details.push({
      orderCode: order.orderCode,
      fleetUsageShareNaira: fleetUsageShareKobo / 100,
      riderCommissionNaira: feeSplit.melachowCommissionKobo / 100,
      riderPayoutNaira: riderEarningKobo / 100,
      ownershipType,
    });
  }

  return { scanned: deliveries.length, backfilled, skipped, details };
}

export async function processSamkaCallback({ eventType, externalDeliveryId, sourceOrderId, data = {}, payload = {} }) {
  const normalizedExternalId = String(externalDeliveryId || "").trim();
  const normalizedSourceId = String(sourceOrderId || "").trim();
  const goDelivery = await prisma.goLogisticsDelivery.findFirst({ where: normalizedExternalId ? { externalDeliveryId: normalizedExternalId } : { sourceOrderId: normalizedSourceId } });
  if (goDelivery) {
    await ensureGoLogisticsFinancialSchema();
    if (normalizedSourceId && normalizedSourceId !== goDelivery.sourceOrderId) throw new Error("Samka callback source order does not match the mapped Go delivery");
    if (normalizedExternalId && normalizedExternalId !== goDelivery.externalDeliveryId) throw new Error("Samka callback delivery does not match the mapped Go delivery");
    if (eventType === "delivery.rider.location.updated") {
      const latitude = numberFrom(data.latitude);
      const longitude = numberFrom(data.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error("Rider location callback is invalid");
      await prisma.goLogisticsDelivery.update({ where: { id: goDelivery.id }, data: { lastSyncedAt: new Date(), responsePayload: { ...payload, riderLocation: { latitude, longitude, heading: numberFrom(data.heading), speed: numberFrom(data.speed), updatedAt: new Date().toISOString() } } } });
      return { goDelivery, riderLocation: { latitude, longitude }, statusChanged: false };
    }
    const goStatusByEvent = { "delivery.rider.assigned": 4, "delivery.picked_up": 6, "delivery.in_transit": 7, "delivery.completed": 8, "delivery.cancelled": 9, "delivery.failed": 10 };
    const rawStatus = data.status;
    const statusFromName = typeof rawStatus === "string" ? STATUS_BY_NAME[rawStatus] : null;
    const status = goStatusByEvent[eventType] || (eventType === "delivery.status.changed" ? statusFromName || Number(rawStatus) : null);
    if (!Number.isInteger(status) || status < 1 || status > 10) return { goDelivery, ignored: true, statusChanged: false };
    const assignedRiderId = data.rider?.id || data.riderId || null;
    const issue = status === 9 || status === 10;
    const issueMessage = String(data.reason || data.failureReason || (status === 9 ? "Samka cancelled this delivery" : "Samka failed this delivery")).slice(0, 1000);
    const reopenIssue = issue && Number(goDelivery.externalStatus) !== status && ["refunded", "closed"].includes(goDelivery.resolutionStatus);
    const settlement = {};
    if (eventType === "delivery.completed" && data.finalFee != null) {
      const dispatchCostKobo = moneyToKobo(data.finalFee);
      if (dispatchCostKobo == null) throw new Error("Samka completion callback contains an invalid finalFee.");
      settlement.dispatchCostKobo = dispatchCostKobo;
      settlement.riderEarningKobo = moneyToKobo(data.riderEarning);
      settlement.riderCommissionKobo = moneyToKobo(data.riderCommission);
      settlement.fleetCommissionKobo = moneyToKobo(data.fleetCommissionAmount);
      settlement.costConfirmedAt = new Date();
    }
    const updatedOrder = await applyGoLogisticsStatus({ sourceOrderId: goDelivery.sourceOrderId, externalDeliveryId: goDelivery.externalDeliveryId, status, previousExternalStatus: Number(goDelivery.externalStatus || 0) });
    const updatedGoDelivery = await prisma.goLogisticsDelivery.update({ where: { id: goDelivery.id }, data: { externalStatus: status, ...(assignedRiderId ? { assignedRiderId: String(assignedRiderId) } : {}), dispatchStatus: [8, 9, 10].includes(status) ? "terminal" : "dispatched", lastSyncedAt: new Date(), responsePayload: payload, lastError: issue ? issueMessage : null, ...settlement, ...(reopenIssue ? { resolutionStatus: "open", resolutionNotes: null, resolvedAt: null, resolvedBy: null } : {}) } });
    return { goDelivery: updatedGoDelivery, goOrder: updatedOrder, status, statusChanged: Boolean(updatedOrder) };
  }
  const delivery = await prisma.logisticsDelivery.findFirst({
    where: normalizedExternalId ? { externalDeliveryId: normalizedExternalId } : { sourceOrderId: normalizedSourceId },
    include: { vendorOrder: { include: { userOrder: true } } },
  });
  if (!delivery) throw new Error("MelaChow logistics delivery was not found");
  if (normalizedSourceId && normalizedSourceId !== String(delivery.sourceOrderId)) {
    throw new Error("Samka callback source order does not match the mapped MelaChow delivery");
  }

  if (eventType === "delivery.rider.location.updated") {
    const latitude = numberFrom(data.latitude);
    const longitude = numberFrom(data.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error("Rider location callback is invalid");
    const riderLocation = { latitude, longitude, heading: numberFrom(data.heading), speed: numberFrom(data.speed), updatedAt: new Date().toISOString() };
    await prisma.logisticsDelivery.update({ where: { id: delivery.id }, data: { riderLocation, lastSyncedAt: new Date(), responsePayload: payload } });
    return { delivery, riderLocation, statusChanged: false };
  }

  const statusByEvent = {
    "delivery.rider.assigned": 4,
    "delivery.completed": 8,
    "delivery.cancelled": 9,
    "delivery.failed": 10,
  };
  const statusFromData = data.status;
  const statusFromName = typeof statusFromData === "string" ? STATUS_BY_NAME[statusFromData] : null;
  const status = statusByEvent[eventType] || (eventType === "delivery.status.changed" ? statusFromName || Number(statusFromData) : null);
  if (!Number.isInteger(status) || status < 1 || status > 10) return { delivery, ignored: true, statusChanged: false };
  if (status === 9 || status === 10) {
    const transition = await applyTerminalStatus(delivery, status, payload, data.reason || eventType);
    return { delivery, status: transition.status, statusChanged: transition.changed };
  }

  const normalizedRider = data.rider || (data.riderId ? { id: data.riderId, fullName: data.fullName || null, phoneNumber: data.phoneNumber || null, vehicleType: data.vehicleType || null, profileImageUrl: data.profileImageUrl || null } : null) || delivery.assignedRider || null;
  const transition = await applyExternalStatus(delivery, status, { ...payload, rider: normalizedRider });
  return { delivery, status: transition.status, statusChanged: transition.changed, rider: transition.rider };
}

export async function assertSamkaSchemaReady() {
  if (!usesSamkaLogistics()) return;
  // Validate the schema before the HTTP listener and retry workers start.
  await prisma.$queryRaw`SELECT assigned_rider, rider_location FROM logistics_deliveries LIMIT 0`;
  await prisma.$queryRaw`SELECT event_id FROM logistics_callback_events LIMIT 0`;
}

export async function recoverMissingSamkaHandoffs(limit = 20) {
  const readyOrders = await prisma.vendorOrder.findMany({
    where: {
      orderStatus: "ready_for_pickup",
      riderId: null,
      restaurant: { deliveryManagedBy: "admin" },
      userOrder: { paymentStatus: "paid", orderStatus: "ready_for_pickup", riderId: null },
      logisticsDelivery: { is: null },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  for (const order of readyOrders) await queueSamkaDelivery(order.id);
  return readyOrders.length;
}

export async function processSamkaLogistics() {
  if (!usesSamkaLogistics()) return { dispatched: 0, reconciled: 0, failed: 0 };
  const result = { dispatched: 0, reconciled: 0, failed: 0 };
  await recoverMissingSamkaHandoffs();
  const now = new Date();
  const staleDispatchBefore = new Date(now.getTime() - 2 * 60_000);
  const pending = await prisma.logisticsDelivery.findMany({
    where: {
      externalDeliveryId: null,
      OR: [
        { dispatchStatus: { in: ["pending", "retry"] }, nextAttemptAt: { lte: now } },
        { dispatchStatus: "dispatching", lastAttemptAt: { lt: staleDispatchBefore } },
      ],
    },
    take: 20,
    orderBy: { createdAt: "asc" },
  });
  for (const delivery of pending) {
    try { await dispatchSamkaDelivery(delivery.id); result.dispatched += 1; } catch { result.failed += 1; }
  }
  const active = await prisma.logisticsDelivery.findMany({ where: { externalDeliveryId: { not: null }, dispatchStatus: "dispatched" }, take: 50, orderBy: { lastSyncedAt: "asc" } });
  for (const delivery of active) {
    try {
      await reconcileSamkaDelivery(delivery);
      result.reconciled += 1;
    } catch (error) { result.failed += 1; await prisma.logisticsDelivery.update({ where: { id: delivery.id }, data: { lastError: error.message.slice(0, 1000), lastSyncedAt: new Date() } }); }
  }
  const goResult = await processGoSamkaLogistics();
  result.dispatched += goResult.dispatched;
  result.failed += goResult.failed;
  return result;
}
