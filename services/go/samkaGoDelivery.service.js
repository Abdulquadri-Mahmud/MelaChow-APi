import prisma from "../../config/prisma.js";
import { applyGoLogisticsStatus } from "./verification.service.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { calculateSamkaNetFeeSplit } from "../logistics/samkaFeeSplit.js";
import { ensureGoLogisticsFinancialSchema } from "./goSchemaEnsure.js";

const SOURCE = "MelaChow";
const retryAt = (attempt) => new Date(Date.now() + Math.min(60, 2 ** Math.min(attempt, 6)) * 60_000);
const config = () => {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  const sourceKey = String(process.env.SAMKA_LOGISTICS_SOURCE_KEY || "");
  if (!baseUrl || !sourceKey) throw new Error("Samka Logistics source configuration is incomplete.");
  return { baseUrl, sourceKey };
};

async function request(path, init = {}) {
  const { baseUrl, sourceKey } = config();
  const response = await fetch(`${baseUrl}${path}`, { ...init, headers: { "Content-Type": "application/json", "X-Logistics-Source-Key": sourceKey, ...init.headers }, signal: AbortSignal.timeout(Number(process.env.SAMKA_LOGISTICS_TIMEOUT_MS || 10000)) });
  const raw = await response.text();
  let body = raw;
  try { body = raw ? JSON.parse(raw) : null; } catch {}
  if (!response.ok) throw Object.assign(new Error(`Samka dispatch returned HTTP ${response.status}.`), { statusCode: response.status, responseBody: body });
  return body;
}

const location = (value, fallback = "") => ({
  latitude: Number(value?.latitude ?? value?.lat),
  longitude: Number(value?.longitude ?? value?.lng ?? value?.lon),
  address: String(value?.formattedAddress || value?.addressLine || value?.address || fallback).trim(),
  landmark: value?.landmark || null,
  city: value?.city || value?.cityName || "",
});

function validLocation(value, label) {
  if (!Number.isFinite(value.latitude) || value.latitude < -90 || value.latitude > 90 || !Number.isFinite(value.longitude) || value.longitude < -180 || value.longitude > 180 || !value.address) throw new Error(`${label} must include a valid address and coordinates.`);
  return value;
}

const distanceKm = (a, b) => {
  const rad = (n) => n * Math.PI / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)) * 1000) / 1000;
};

async function loadDispatchContext(delivery) {
  if (delivery.shoppingOrderId) {
    const order = await prisma.shoppingOrder.findUnique({ where: { id: delivery.shoppingOrderId }, include: { branch: true, pickupSource: true, items: true } });
    if (!order || order.status !== "shopping_complete" || order.paymentStatus !== "paid") throw new Error("Shop order is not ready for dispatch.");
    const useSourcePickup =
      order.pickupPointMode !== "branch" &&
      order.pickupSource &&
      Number.isFinite(Number(order.pickupSource.latitude)) &&
      Number.isFinite(Number(order.pickupSource.longitude)) &&
      String(order.pickupSource.address || "").trim().length > 0;
    const pickupRaw = useSourcePickup
      ? { latitude: order.pickupSource.latitude, longitude: order.pickupSource.longitude, address: order.pickupSource.address }
      : { latitude: order.branch?.latitude, longitude: order.branch?.longitude, address: order.branch?.address };
    const pickup = validLocation(location(pickupRaw), "Shop pickup");
    const dropoff = validLocation(location(order.deliveryAddress), "Shop delivery address");
    const buyableItems = order.items.filter((item) => {
      const snap = item.productSnapshot && typeof item.productSnapshot === "object" ? item.productSnapshot : {};
      if (snap.customerRejected === true) return false;
      if (item.availabilityStatus === "unavailable" && Number(item.purchasedQuantity ?? 0) === 0) return false;
      return true;
    });
    return {
      order,
      pickup,
      dropoff,
      pickupPhone: useSourcePickup ? (order.pickupSource.phone || order.pickupSource.whatsappPhone || null) : null,
      pickupBusinessName: useSourcePickup ? `${order.pickupSource.name} (MelaChow Go)` : "MelaChow Go",
      dropoffPhone: order.deliveryAddress?.phone || null,
      items: (buyableItems.length ? buyableItems : order.items).map((item) => ({ name: item.itemName, quantity: Math.max(1, Math.ceil(Number(item.purchasedQuantity || item.requestedQuantity))), description: item.description || null })),
    };
  }
  const order = await prisma.parcelOrder.findUnique({ where: { id: delivery.parcelOrderId } });
  if (!order || order.paymentStatus !== "paid" || order.status !== "confirmed") throw new Error("Send order is not ready for dispatch.");
  return { order, pickup: validLocation(location(order.pickupAddress), "Send pickup"), dropoff: validLocation(location(order.destinationAddress), "Send destination"), pickupPhone: order.senderPhone, pickupBusinessName: "MelaChow Go", dropoffPhone: order.recipientPhone, items: [{ name: order.parcelDescription, quantity: 1, description: `${order.parcelSize}; ${order.weightGrams}g` }] };
}

export async function queueGoSamkaDelivery(service, orderId) {
  const id = String(orderId);
  const order = service === "SHOP" ? await prisma.shoppingOrder.findUnique({ where: { id } }) : await prisma.parcelOrder.findUnique({ where: { id } });
  if (!order || order.paymentStatus !== "paid") throw new Error("A paid Go order is required for logistics dispatch.");
  const ready = service === "SHOP" ? order.status === "shopping_complete" : order.status === "confirmed";
  if (!ready) return null;
  return prisma.goLogisticsDelivery.upsert({
    where: { sourceOrderId: order.id },
    create: { sourceOrderId: order.id, sourceOrderReference: order.orderReference, ...(service === "SHOP" ? { shoppingOrderId: order.id } : { parcelOrderId: order.id }) },
    update: {},
  });
}

export async function dispatchGoSamkaDelivery(id) {
  const delivery = await prisma.goLogisticsDelivery.findUnique({ where: { id } });
  if (!delivery || delivery.externalDeliveryId || delivery.dispatchStatus === "terminal") return delivery;
  await ensureGoLogisticsFinancialSchema();
  const now = new Date();
  const staleBefore = new Date(now.getTime() - 2 * 60_000);
  const claim = await prisma.goLogisticsDelivery.updateMany({ where: { id, externalDeliveryId: null, OR: [{ dispatchStatus: { in: ["pending", "retry"] }, nextAttemptAt: { lte: now } }, { dispatchStatus: "dispatching", lastAttemptAt: { lt: staleBefore } }] }, data: { dispatchStatus: "dispatching", attempts: { increment: 1 }, lastAttemptAt: now, lastError: null } });
  if (!claim.count) return delivery;
  const attempt = await prisma.goLogisticsDelivery.findUnique({ where: { id } });
  try {
    const context = await loadDispatchContext(attempt);
    const grossDeliveryFeeKobo = Math.max(0, Math.round(Number(context.order.deliveryFee) || 0));
    const platformConfig = await getPlatformConfig();
    const feeSplit = calculateSamkaNetFeeSplit(grossDeliveryFeeKobo, platformConfig);
    const basePayload = { source: SOURCE, sourceOrderId: attempt.sourceOrderId, sourceOrderReference: attempt.sourceOrderReference, pickup: context.pickup, dropoff: context.dropoff, requiredVehicleType: String(process.env.SAMKA_REQUIRED_VEHICLE_TYPE || "Motorcycle"), estimatedDistance: distanceKm(context.pickup, context.dropoff), commercialPolicyVersion: Number(process.env.SAMKA_COMMERCIAL_POLICY_VERSION || 1), currency: "NGN", pickupContactPhone: context.pickupPhone, dropoffContactPhone: context.dropoffPhone, pickupBusinessName: context.pickupBusinessName || "MelaChow Go", items: context.items };
    const netFee = String(process.env.SAMKA_NET_FEE_ENABLED ?? "true").toLowerCase() !== "false";
    const payload = netFee
      ? { ...basePayload, riderFee: feeSplit.riderFeeNaira }
      : { ...basePayload, estimatedFee: feeSplit.riderFeeNaira, riderCommission: 0 };
    const result = await request(netFee ? "/api/source-deliveries/net-fee" : "/api/source-deliveries", { method: "POST", body: JSON.stringify(payload) });
    const data = result?.data && typeof result.data === "object" ? result.data : result;
    const externalDeliveryId = String(typeof data === "string" ? data : data?.id || data?.deliveryId || "");
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(externalDeliveryId)) throw new Error("Samka did not return a valid delivery identifier.");
    const remote = await request(`/api/source-deliveries/${externalDeliveryId}?source=${SOURCE}`);
    if (String(remote?.sourceOrderId || "") !== attempt.sourceOrderId || String(remote?.sourceOrderReference ?? remote?.orderNumber ?? "") !== attempt.sourceOrderReference) throw new Error("Samka delivery identity does not match this Go order.");
    return await prisma.$transaction(async (tx) => {
      const updated = await tx.goLogisticsDelivery.update({ where: { id }, data: { externalDeliveryId, dispatchStatus: "dispatched", externalStatus: 1, lastSyncedAt: new Date(), nextAttemptAt: new Date(), requestPayload: payload, responsePayload: result, melachowCommissionKobo: BigInt(feeSplit.melachowCommissionKobo), lastError: null } });
      if (attempt.shoppingOrderId) await tx.shoppingOrder.update({ where: { id: attempt.shoppingOrderId }, data: { logisticsDeliveryId: externalDeliveryId } });
      if (attempt.parcelOrderId) await tx.parcelOrder.update({ where: { id: attempt.parcelOrderId }, data: { logisticsDeliveryId: externalDeliveryId } });
      return updated;
    });
  } catch (error) {
    const isFinal = error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408 && error.statusCode !== 429;
    await prisma.goLogisticsDelivery.update({ where: { id }, data: { dispatchStatus: isFinal ? "failed" : "retry", lastError: String(error.message || "Samka dispatch failed").slice(0, 1000), nextAttemptAt: isFinal ? new Date("9999-12-31T23:59:59.999Z") : retryAt(attempt.attempts) } });
    throw error;
  }
}

export async function pushGoSamkaPickupCode({ externalDeliveryId, pickupCode, orderReference, pickupName, expiresAt }) {
  if (!externalDeliveryId) return { delivered: 0 };
  return request(`/api/source-deliveries/${externalDeliveryId}/pickup-code-notification?source=${SOURCE}`, {
    method: "POST",
    body: JSON.stringify({
      pickupCode: String(pickupCode || ""),
      orderReference: orderReference || null,
      pickupName: pickupName || null,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    }),
  });
}

export async function processGoSamkaLogistics(limit = 20) {
  if (String(process.env.DELIVERY_PROVIDER || "").toLowerCase() !== "samka") return { dispatched: 0, failed: 0 };
  const [shops, sends] = await Promise.all([
    prisma.shoppingOrder.findMany({ where: { paymentStatus: "paid", status: "shopping_complete", logistics: { is: null } }, select: { id: true }, take: limit }),
    prisma.parcelOrder.findMany({ where: { paymentStatus: "paid", status: "confirmed", logistics: { is: null } }, select: { id: true }, take: limit }),
  ]);
  for (const order of shops) await queueGoSamkaDelivery("SHOP", order.id).catch(() => null);
  for (const order of sends) await queueGoSamkaDelivery("SEND", order.id).catch(() => null);
  const now = new Date();
  const pending = await prisma.goLogisticsDelivery.findMany({ where: { externalDeliveryId: null, OR: [{ dispatchStatus: { in: ["pending", "retry"] }, nextAttemptAt: { lte: now } }, { dispatchStatus: "dispatching", lastAttemptAt: { lt: new Date(now.getTime() - 2 * 60_000) } }], AND: [{ OR: [{ shoppingOrder: { is: { status: "shopping_complete", paymentStatus: "paid" } } }, { parcelOrder: { is: { status: "confirmed", paymentStatus: "paid" } } }] }] }, orderBy: { createdAt: "asc" }, take: limit });
  let dispatched = 0; let failed = 0;
  for (const delivery of pending) { try { await dispatchGoSamkaDelivery(delivery.id); dispatched++; } catch { failed++; } }
  const active = await prisma.goLogisticsDelivery.findMany({ where: { externalDeliveryId: { not: null }, dispatchStatus: "dispatched" }, orderBy: { lastSyncedAt: "asc" }, take: limit });
  for (const delivery of active) {
    try {
      const remote = await request(`/api/source-deliveries/${delivery.externalDeliveryId}?source=${SOURCE}`);
      if (String(remote?.sourceOrderId || "") !== delivery.sourceOrderId || String(remote?.sourceOrderReference ?? remote?.orderNumber ?? "") !== delivery.sourceOrderReference) throw new Error("Samka delivery identity changed during reconciliation.");
      const status = Number(remote?.status) || ({ Pending: 1, SearchingForRider: 2, Assigned: 3, Accepted: 4, ArrivedAtPickup: 5, PickedUp: 6, InTransit: 7, Delivered: 8, Cancelled: 9, Failed: 10 })[remote?.status];
      if (Number.isInteger(status) && status >= 1 && status <= 10) {
        const riderId = remote?.assignedRiderId || remote?.rider?.id || null;
        const previousExternalStatus = Number(delivery.externalStatus || 0);
        await prisma.goLogisticsDelivery.update({ where: { id: delivery.id }, data: { externalStatus: status, ...(riderId ? { assignedRiderId: String(riderId) } : {}), lastSyncedAt: new Date(), responsePayload: remote, dispatchStatus: [8, 9, 10].includes(status) ? "terminal" : "dispatched", lastError: null } });
        await applyGoLogisticsStatus({ sourceOrderId: delivery.sourceOrderId, externalDeliveryId: delivery.externalDeliveryId, status, previousExternalStatus });
      }
    } catch (error) {
      failed++;
      await prisma.goLogisticsDelivery.update({ where: { id: delivery.id }, data: { lastError: String(error.message || "Samka reconciliation failed").slice(0, 1000), lastSyncedAt: new Date() } });
    }
  }
  return { dispatched, failed };
}
