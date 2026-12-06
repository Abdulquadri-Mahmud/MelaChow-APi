import { verifySourcePickupCode } from "../../services/logistics/pickupCode.service.js";
import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { processSamkaCallback } from "../../services/logistics/samkaLogistics.service.js";
import { sendDeliveryOTP, verifyDeliveryOTP } from "../../services/otp.service.js";
import { emitDeliveryLocationUpdate, emitOrderStatusUpdate } from "../../socket/events/orderEvents.js";
import { trackOrderStatusTransition } from "../../services/analytics/posthog.service.js";
import { verifyGoCode } from "../../services/go/verification.service.js";

const rawBody = (req) => Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body || {});

const validSignature = (req, raw) => {
  const timestamp = String(req.get("X-Logistics-Timestamp") || "");
  const signature = String(req.get("X-Logistics-Signature") || "").toLowerCase();
  const secret = String(process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET || "");
  const seconds = Number(timestamp);
  if (!secret || !signature || !Number.isFinite(seconds) || Math.abs(Date.now() - seconds * 1000) > 5 * 60_000) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(signature, "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

const parseSignedBody = (req, res) => {
  const raw = rawBody(req);
  if (!validSignature(req, raw)) {
    res.status(401).json({ success: false, message: "Invalid logistics signature" });
    return null;
  }
  try { return { raw, body: JSON.parse(raw) }; }
  catch { res.status(400).json({ success: false, message: "Invalid JSON payload" }); return null; }
};

export const receiveSamkaCallback = async (req, res) => {
  const signed = parseSignedBody(req, res);
  if (!signed) return;
  const callback = signed.body;
  const eventId = String(callback.eventId || "");
  const eventType = String(callback.eventType || "");
  if (!eventId || !eventType) return res.status(400).json({ success: false, message: "eventId and eventType are required" });

  try {
    await prisma.logisticsCallbackEvent.create({ data: {
      eventId,
      eventType,
      externalDeliveryId: callback.deliveryId || null,
      sourceOrderId: callback.sourceOrderId ? String(callback.sourceOrderId) : null,
      payload: callback,
    } });
  } catch (error) {
    if (error?.code === "P2002") return res.status(204).end();
    throw error;
  }

  try {
    const result = await processSamkaCallback({ eventType, externalDeliveryId: callback.deliveryId, sourceOrderId: callback.sourceOrderId, data: callback.data || {}, payload: callback });
    const order = result.delivery?.vendorOrder?.userOrder;
    if (order && result.riderLocation) emitDeliveryLocationUpdate(order.orderCode, order.userId, result.riderLocation);
    if (order && result.statusChanged) {
      emitOrderStatusUpdate({ orderId: order.orderCode, userId: order.userId, orderStatus: result.status, rider: ["delivered", "completed"].includes(result.status) ? null : result.rider || null }, order.orderStatus);
      trackOrderStatusTransition({
        userId: order.user?.legacyMongoId || order.userId,
        order,
        newStatus: result.status,
        previousStatus: order.orderStatus,
        actor: "logistics",
        restaurantId: result.delivery?.vendorOrder?.restaurantId,
        vendorOrderId: result.delivery?.vendorOrderId,
        cancellationReasonCategory: result.status === "cancelled" ? "logistics_cancel" : undefined,
        inKobo: true,
      });
      if (["delivered", "completed"].includes(result.status)) {
        import("../../services/referral.service.js")
          .then(({ evaluateAndIssueReferralRewardForOrder }) =>
            evaluateAndIssueReferralRewardForOrder({
              orderToken: order.id || order.orderCode,
              trigger: result.status === "completed" ? "on_completed" : "on_delivered",
            })
          )
          .catch(() => {});
      }
    }
    return res.status(204).end();
  } catch (error) {
    await prisma.logisticsCallbackEvent.delete({ where: { eventId } }).catch(() => null);
    return res.status(422).json({ success: false, message: error.message });
  }
};

const loadSourceOrder = async (sourceOrderId) => {
  const delivery = await prisma.logisticsDelivery.findFirst({
    where: { sourceOrderId: String(sourceOrderId || "") },
    include: { vendorOrder: { include: { userOrder: { include: { user: true, vendorOrders: true } } } } },
  });
  return delivery?.vendorOrder?.userOrder ? { delivery, vendorOrder: delivery.vendorOrder, order: delivery.vendorOrder.userOrder } : null;
};

const orderOtpId = (order) => String(order.legacyMongoId || order.id);

export const requestSamkaDeliveryCode = async (req, res) => {
  const signed = parseSignedBody(req, res);
  if (!signed) return;
  const sourceOrderId = String(signed.body.sourceOrderId || "").trim();
  if (!sourceOrderId) return res.status(400).json({ success: false, message: "sourceOrderId is required" });
  const goDelivery = await prisma.goLogisticsDelivery.findFirst({ where: { sourceOrderId }, select: { id: true, shoppingOrderId: true, parcelOrderId: true } });
  if (goDelivery) return res.status(204).end();
  const context = await loadSourceOrder(sourceOrderId);
  if (!context) return res.status(404).json({ success: false, message: "Source delivery was not found" });
  const { order } = context;
  const phone = order.deliveryAddress?.phone || order.phone || order.user?.phone || null;
  const email = order.user?.email || null;
  if (!email) return res.status(422).json({ success: false, message: "Customer email is required to send the delivery code" });
  try {
    await sendDeliveryOTP(orderOtpId(order), phone, order.userId, { customerEmail: email, readableOrderId: order.orderCode || order.id });
    return res.status(204).end();
  } catch (error) {
    return res.status(503).json({ success: false, message: error.message || "Unable to send delivery code" });
  }
};

export const validateSamkaDeliveryCode = async (req, res) => {
  const signed = parseSignedBody(req, res);
  if (!signed) return;
  const sourceOrderId = String(signed.body.sourceOrderId || "").trim();
  const deliveryCode = String(signed.body.deliveryCode || "").trim();
  if (!sourceOrderId || !(deliveryCode.length === 6 && /^[0-9]+$/.test(deliveryCode))) return res.status(400).json({ success: false, message: "sourceOrderId and a 6-digit deliveryCode are required" });
  const goDelivery = await prisma.goLogisticsDelivery.findFirst({ where: { sourceOrderId }, select: { id: true, externalDeliveryId: true, shoppingOrderId: true, parcelOrderId: true } });
  if (goDelivery) {
    try {
      await verifyGoCode({ sourceOrderId: goDelivery.shoppingOrderId || goDelivery.parcelOrderId, codeType: "delivery", code: deliveryCode, assignedRiderId: signed.body.riderId || null, externalDeliveryId: signed.body.externalDeliveryId || goDelivery.externalDeliveryId, validationOnly: true });
      return res.status(204).end();
    } catch (error) { return res.status(error.statusCode || 422).json({ success: false, message: error.message }); }
  }
  const context = await loadSourceOrder(sourceOrderId);
  if (!context) return res.status(404).json({ success: false, message: "Source delivery was not found" });
  const { order, vendorOrder } = context;
  if (order.paymentStatus !== "paid") return res.status(409).json({ success: false, message: "Only a paid order can be completed." });
  if (["delivered", "completed", "cancelled", "failed"].includes(String(vendorOrder.orderStatus || "").toLowerCase()))
    return res.status(409).json({ success: false, message: "This delivery is already closed." });
  try {
    // Keep verification retryable until Samka commits Delivered and publishes its
    // completion callback. Cross-service pre-commit verification cannot consume the code.
    const result = await verifyDeliveryOTP(orderOtpId(order), deliveryCode, { consume: false });
    if (!result.verified) return res.status(422).json({ success: false, message: "Incorrect delivery code" });
    return res.status(204).end();
  } catch (error) {
    const status = error.statusCode === 429 ? 429 : 422;
    return res.status(status).json({ success: false, message: error.message || "Delivery code is invalid or expired" });
  }
};


export const validateSamkaPickupCode = async (req, res, next) => {
  const signed = parseSignedBody(req, res);
  if (!signed) return;
  try {
    const sourceOrderId = String(signed.body.sourceOrderId || "").trim();
    const goDelivery = await prisma.goLogisticsDelivery.findFirst({ where: { sourceOrderId }, select: { externalDeliveryId: true, shoppingOrderId: true, parcelOrderId: true } });
    if (goDelivery) {
      await verifyGoCode({ sourceOrderId: goDelivery.shoppingOrderId || goDelivery.parcelOrderId, codeType: "pickup", code: String(signed.body.pickupCode || "").trim(), assignedRiderId: signed.body.riderId || null, externalDeliveryId: signed.body.externalDeliveryId, validationOnly: true });
      return res.status(204).end();
    }
    await verifySourcePickupCode(
      String(signed.body.sourceOrderId || "").trim(),
      String(signed.body.pickupCode || "").trim(),
      String(signed.body.externalDeliveryId || "").trim(),
      String(signed.body.sourceOrderReference || "").trim(),
    );
    return res.status(204).end();
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    return next(error);
  }
};
