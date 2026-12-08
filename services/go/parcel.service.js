import axios from "axios";
import crypto from "crypto";
import { v2 as cloudinary } from "cloudinary";
import prisma from "../../config/prisma.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { quoteGoDelivery, getGoPricingPolicy, evaluateGoSendOpenStatus } from "./pricing.service.js";
import { ensureGoPricingSchema } from "./goSchemaEnsure.js";
import { toGoJson, resolveGoCallbackUrl } from "./shopping.service.js";
import { queueGoSamkaDelivery } from "./samkaGoDelivery.service.js";
import { idOrLegacyWhere } from "./identity.util.js";
import { notifyCustomerGoOrderStatus } from "./verification.service.js";

const coordinate = (value, min, max, label) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw Object.assign(new Error(`${label} is invalid.`), { statusCode: 400 });
  return parsed;
};

const location = (value, label) => {
  const address = String(value?.address || "").trim();
  if (address.length < 5 || address.length > 500) throw Object.assign(new Error(`${label} address must be between 5 and 500 characters.`), { statusCode: 400 });
  return { address, latitude: coordinate(value?.latitude, -90, 90, `${label} latitude`), longitude: coordinate(value?.longitude, -180, 180, `${label} longitude`), landmark: String(value?.landmark || "").slice(0, 200), city: String(value?.city || "").slice(0, 120) };
};

const customerIdentity = async (tokenUserId) => {
  const where = idOrLegacyWhere(tokenUserId);
  const user = where ? await prisma.user.findFirst({ where, select: { id: true, email: true, phone: true } }) : null;
  if (!user) throw Object.assign(new Error("Customer account could not be matched to the Go service."), { statusCode: 401 });
  return user;
};

function assertSendServiceOpen(policy) {
  const status = evaluateGoSendOpenStatus(policy);
  if (!status.isOpen) {
    const detail = status.nextOpenText ? ` ${status.nextOpenText}.` : "";
    const error = new Error(
      `MelaChow Go Send is currently closed.${detail}`
    );
    error.statusCode = 409;
    error.reasonCode = "send_outside_operating_hours";
    error.operatingStatus = status;
    throw error;
  }
  return status;
}

async function validateRestrictions(body) {
  const policy = await getGoPricingPolicy("SEND");
  assertSendServiceOpen(policy);
  const description = String(body.parcelDescription || "").trim();
  if (description.length < 4 || description.length > 1000) throw Object.assign(new Error("Enter a clear parcel description."), { statusCode: 400 });
  const rawImage = String(body.image || "").trim();
  if (!rawImage || (!rawImage.startsWith("data:image/") && !/^https?:\/\//i.test(rawImage))) {
    throw Object.assign(new Error("Please upload a photo of your parcel before continuing."), { statusCode: 400 });
  }
  const weightGrams = Number(body.weightGrams);
  if (!Number.isInteger(weightGrams) || weightGrams < 1 || weightGrams > Number(policy.maximumWeightGrams || 30000)) throw Object.assign(new Error("Parcel weight exceeds the supported limit."), { statusCode: 400 });
  const haystack = description.toLowerCase();
  const prohibited = Array.isArray(policy.prohibitedItems) ? policy.prohibitedItems : [];
  const restricted = Array.isArray(policy.restrictedItems) ? policy.restrictedItems : [];
  if (prohibited.some((term) => String(term).trim() && haystack.includes(String(term).trim().toLowerCase()))) throw Object.assign(new Error("This parcel appears to contain a prohibited item."), { statusCode: 400 });
  if (restricted.some((term) => String(term).trim() && haystack.includes(String(term).trim().toLowerCase()))) throw Object.assign(new Error("This parcel requires manual review. Please contact MelaChow support."), { statusCode: 409 });
  if (String(body.restrictionsPolicyVersion || "") !== policy.restrictionsPolicyVersion) throw Object.assign(new Error("Parcel restrictions have changed. Review and accept the current policy."), { statusCode: 409 });
  if (body.acceptRestrictions !== true) throw Object.assign(new Error("Confirm that the parcel complies with MelaChow Go Send restrictions."), { statusCode: 400 });
  const parcelSize = String(body.parcelSize || "").toLowerCase();
  if (!["small", "medium", "large"].includes(parcelSize)) throw Object.assign(new Error("Choose a supported parcel size."), { statusCode: 400 });
  const maxDimensions = policy.maximumDimensions && typeof policy.maximumDimensions === "object" ? policy.maximumDimensions : {};
  const dimensions = body.dimensions && typeof body.dimensions === "object" ? body.dimensions : {};
  for (const key of ["lengthCm", "widthCm", "heightCm"]) {
    const dimension = Number(dimensions[key]);
    if (!Number.isFinite(dimension) || dimension < 1 || dimension > Number(maxDimensions[key] || 200)) throw Object.assign(new Error(`Parcel ${key.replace("Cm", "")} is invalid or exceeds the supported limit.`), { statusCode: 400 });
  }
  return { policy, description, weightGrams, parcelSize, dimensions: { lengthCm: Number(dimensions.lengthCm), widthCm: Number(dimensions.widthCm), heightCm: Number(dimensions.heightCm) } };
}

export async function getSendPolicy() {
  await ensureGoPricingSchema();
  const policy = await prisma.goPricingPolicy.findUnique({ where: { service: "SEND" } });
  const operatingStatus = evaluateGoSendOpenStatus(policy);
  return {
    policyVersion: policy?.restrictionsPolicyVersion || "1",
    maximumWeightGrams: policy?.maximumWeightGrams || null,
    maximumDimensions: policy?.maximumDimensions || {},
    prohibitedItems: policy?.prohibitedItems || [],
    restrictedItems: policy?.restrictedItems || [],
    pricingEnabled: Boolean(policy?.isEnabled),
    operatingStatus,
  };
}

export async function quoteParcel({ body }) {
  const { policy, description, weightGrams, parcelSize, dimensions } = await validateRestrictions(body);
  const pickup = location(body.pickup, "Pickup");
  const destination = location(body.destination, "Destination");
  const quote = await quoteGoDelivery({ service: "SEND", origin: pickup, destination });
  return { quote: { distanceMeters: quote.distanceMeters, deliveryFeeKobo: String(quote.deliveryFeeKobo), serviceFeeKobo: String(quote.serviceFeeKobo), totalKobo: String(quote.totalKobo), breakdown: quote.breakdown, policyVersion: quote.policyVersion, restrictionsPolicyVersion: policy.restrictionsPolicyVersion }, parcel: { pickup, destination, description, weightGrams, parcelSize, dimensions } };
}

const normalizeNigerianPhone = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) return `0${digits.slice(3)}`;
  if (digits.startsWith("2340") && digits.length === 14) return digits.slice(3);
  if (/^[789][01]\d{8}$/.test(digits)) return `0${digits}`;
  return digits;
};
const NG_PHONE_REGEX = /^0[789][01]\d{8}$/;

export async function createParcelOrder({ tokenUserId, body }) {
  const customer = await customerIdentity(tokenUserId);
  const quoted = await quoteParcel({ body });
  const senderName = String(body.senderName || "").trim();
  const senderPhone = normalizeNigerianPhone(body.senderPhone);
  const recipientName = String(body.recipientName || "").trim();
  const recipientPhone = normalizeNigerianPhone(body.recipientPhone);
  if (!senderName || senderName.length > 120 || !recipientName || recipientName.length > 120) throw Object.assign(new Error("Enter valid sender and recipient names."), { statusCode: 400 });
  if (!NG_PHONE_REGEX.test(senderPhone)) throw Object.assign(new Error("Enter a valid 11-digit Nigerian sender phone number (e.g. 08012345678)."), { statusCode: 400 });
  if (!NG_PHONE_REGEX.test(recipientPhone)) throw Object.assign(new Error("Enter a valid 11-digit Nigerian recipient phone number (e.g. 08012345678)."), { statusCode: 400 });
  const id = crypto.randomUUID();
  const orderReference = `SEND-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  let storedImage = String(body.image || "").trim();
  if (storedImage.startsWith("data:image/")) {
    try {
      const uploaded = await cloudinary.uploader.upload(storedImage, {
        folder: "melachow/go/parcels",
        resource_type: "image",
        transformation: [{ width: 1200, height: 1200, crop: "limit", quality: "auto:good" }],
      });
      if (uploaded?.secure_url) storedImage = uploaded.secure_url;
    } catch (uploadErr) {
      console.warn("[GoSend] Cloudinary parcel photo upload skipped, keeping inline photo:", uploadErr?.message);
      storedImage = storedImage.slice(0, 400000);
    }
  } else {
    storedImage = storedImage.slice(0, 2000);
  }
  return prisma.parcelOrder.create({
    data: {
      id,
      customerId: customer.id,
      orderReference,
      status: "pending_payment",
      paymentStatus: "pending",
      senderName,
      senderPhone,
      pickupAddress: quoted.parcel.pickup,
      pickupInstructions: String(body.pickupInstructions || "").slice(0, 1000),
      recipientName,
      recipientPhone,
      destinationAddress: quoted.parcel.destination,
      deliveryInstructions: String(body.deliveryInstructions || "").slice(0, 1000),
      parcelDescription: quoted.parcel.description,
      image: storedImage || null,
      parcelSize: quoted.parcel.parcelSize,
      weightGrams: quoted.parcel.weightGrams,
      dimensions: quoted.parcel.dimensions,
      specialHandling: String(body.specialHandling || "").slice(0, 1000),
      restrictionsAcceptedAt: new Date(),
      restrictionsPolicyVersion: quoted.quote.restrictionsPolicyVersion,
      quotedDistanceMeters: quoted.quote.distanceMeters,
      pricingBreakdown: quoted.quote.breakdown,
      quotedTotal: BigInt(quoted.quote.totalKobo),
      serviceFee: BigInt(quoted.quote.serviceFeeKobo),
      deliveryFee: BigInt(quoted.quote.deliveryFeeKobo),
    },
  });
}

export async function initializeParcelPayment({ tokenUserId, orderId, paymentMethod = "paystack", callbackUrl = null }) {
  const customer = await customerIdentity(tokenUserId);
  const policy = await getGoPricingPolicy("SEND");
  assertSendServiceOpen(policy);
  const order = await prisma.parcelOrder.findFirst({ where: { id: String(orderId), customerId: customer.id } });
  if (!order) throw Object.assign(new Error("Send order not found."), { statusCode: 404 });
  if (order.paymentStatus === "paid") return { paid: true, order: toGoJson(order) };
  if (order.status !== "pending_payment") throw Object.assign(new Error("This Send order is no longer payable."), { statusCode: 409 });
  if (String(paymentMethod).toLowerCase() === "wallet") {
    if (order.quotedTotal > 2_147_483_647n) throw Object.assign(new Error("Order total exceeds the wallet ledger limit. Pay with Paystack instead."), { statusCode: 409 });
    const reference = `GO_SEND_WALLET_${order.id.replaceAll("-", "")}`;
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.parcelOrder.findUnique({ where: { id: order.id } });
      if (current.paymentStatus === "paid") return current;
      const wallet = await tx.wallet.findUnique({ where: { ownerId_ownerModel: { ownerId: customer.id, ownerModel: "User" } } });
      if (!wallet || BigInt(wallet.balance) < order.quotedTotal) throw Object.assign(new Error("Insufficient wallet balance for this parcel delivery."), { statusCode: 400 });
      await tx.wallet.update({ where: { id: wallet.id }, data: { balance: { decrement: Number(order.quotedTotal) } } });
      await tx.walletTransaction.create({ data: { walletId: wallet.id, type: "debit", amount: Number(order.quotedTotal), transactionType: "payment", reference, idempotencyKey: `go_send_wallet:${order.id}`, description: `MelaChow Go Send payment for ${order.orderReference}.`, metadata: { source: "melachow_go_send", parcelOrderId: order.id, amountKobo: String(order.quotedTotal) } } });
      const next = await tx.parcelOrder.update({ where: { id: order.id }, data: { paymentStatus: "paid", status: "confirmed" } });
      await tx.transaction.upsert({ where: { reference }, create: { userId: order.customerId, parcelOrderId: order.id, reference, amount: order.quotedTotal, type: "melachow_go_send_payment", status: "success", provider: "wallet", metadata: { serviceFeeKobo: String(order.serviceFee), deliveryFeeKobo: String(order.deliveryFee) } }, update: {} });
      await tx.goAuditEvent.create({ data: { actorId: customer.id, actorRole: "customer", action: "parcel.payment.confirmed", entityType: "ParcelOrder", entityId: order.id, details: { reference, amountKobo: String(order.quotedTotal), paymentMethod: "wallet" } } });
      return next;
    }, { isolationLevel: "Serializable" });
    queueGoSamkaDelivery("SEND", updated.id).catch(() => null);
    return { paid: true, paymentMethod: "wallet", reference, order: toGoJson(updated) };
  }
  const existing = await prisma.paymentAttempt.findFirst({ where: { parcelOrderId: order.id, status: { in: ["initialized", "pending", "processing"] } }, orderBy: { createdAt: "desc" } });
  if (existing?.authorizationUrl) return { reference: existing.reference, authorizationUrl: existing.authorizationUrl, accessCode: existing.accessCode, totalKobo: String(order.quotedTotal) };
  const reference = `GO_SEND_${order.id.replaceAll("-", "")}_${crypto.randomBytes(6).toString("hex")}`;
  const platformConfig = await getPlatformConfig().catch(() => ({}));
  const feeBearer = platformConfig?.paystackFeeBearer || "customer";
  await prisma.paymentAttempt.create({ data: { reference, provider: "paystack", transactionType: "melachow_go_send", paymentMethod: "paystack", parcelOrderId: order.id, orderCode: order.orderReference, userId: customer.id, status: "initialized", expectedAmount: order.quotedTotal, expectedAmountKobo: order.quotedTotal, orderSnapshot: { service: "SEND", orderId: order.id, totalKobo: String(order.quotedTotal) }, events: [{ type: "payment_initialized", at: new Date().toISOString() }] } });
  try {
    const response = await axios.post("https://api.paystack.co/transaction/initialize", { email: customer.email, amount: Number(order.quotedTotal), reference, callback_url: callbackUrl || resolveGoCallbackUrl(), metadata: { platform: "melachow", transactionType: "melachow_go_send", parcelOrderId: order.id, userId: customer.id, feeBearer } }, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" }, timeout: 15000 });
    const data = response.data?.data;
    if (!data?.authorization_url || !data?.reference) throw new Error("Paystack did not return a payment authorization URL.");
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: "pending", authorizationUrl: data.authorization_url, accessCode: data.access_code || "", providerReference: data.reference, providerPayload: { authorizationUrl: data.authorization_url, accessCode: data.access_code || "" }, events: [{ type: "payment_provider_initialized", at: new Date().toISOString() }] } });
    return { reference: data.reference, authorizationUrl: data.authorization_url, accessCode: data.access_code || "", totalKobo: String(order.quotedTotal) };
  } catch (error) {
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: "failed", recoveryState: "review", failureReason: error.message, events: [{ type: "payment_initialization_failed", message: error.message, at: new Date().toISOString() }] } }).catch(() => null);
    throw Object.assign(new Error("Payment could not be initialized. Please retry."), { statusCode: 502 });
  }
}

async function finalizeParcelPayment(reference, payData, source) {
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference }, include: { parcelOrder: true } });
  if (!attempt?.parcelOrder) return null;
  const order = attempt.parcelOrder;
  const expected = order.quotedTotal;
  const fees = payData?.fees == null ? null : Number(payData.fees);
  const feeBearer = payData?.metadata?.feeBearer || (await getPlatformConfig().catch(() => ({})))?.paystackFeeBearer || "customer";
  const paid = Number(payData?.amount);
  const amountValid = paid === Number(expected) || (feeBearer === "customer" && fees !== null && paid === Number(expected) + fees);
  if (payData?.status !== "success" || String(payData.reference || "") !== reference || String(payData.currency || "").toUpperCase() !== "NGN" || !amountValid) {
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: payData?.status === "success" ? "amount_mismatch" : "failed", recoveryState: payData?.status === "success" ? "review" : "failed", paidAmount: BigInt(Number.isSafeInteger(paid) ? paid : 0), paidAmountKobo: BigInt(Number.isSafeInteger(paid) ? paid : 0), currency: String(payData?.currency || ""), providerStatus: String(payData?.status || ""), failureReason: !amountValid ? "Provider amount mismatch" : "Payment not successful", events: [{ type: "payment_verification_rejected", source, at: new Date().toISOString(), amount: paid }] } });
    throw Object.assign(new Error("Payment could not be confirmed. If you were charged, contact support with your payment reference."), { statusCode: 409 });
  }
  let newlyConfirmed = false;
  const confirmed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${order.id}::uuid FOR UPDATE`;
    const current = await tx.parcelOrder.findUnique({ where: { id: order.id } });
    if (current.paymentStatus === "paid") return current;
    const updated = await tx.parcelOrder.update({ where: { id: order.id }, data: { paymentStatus: "paid", status: "confirmed" } });
    const freshAttempt = await tx.paymentAttempt.findUnique({ where: { reference }, select: { events: true } });
    await tx.paymentAttempt.update({ where: { reference }, data: { status: "success", recoveryState: "recovered", paidAmount: BigInt(paid), paidAmountKobo: BigInt(paid), currency: "NGN", providerStatus: "success", verifiedAt: new Date(), completedAt: new Date(), providerPayload: { reference, status: "success", amount: paid, currency: "NGN", source }, events: [...(Array.isArray(freshAttempt?.events) ? freshAttempt.events : []), { type: "payment_verified", source, at: new Date().toISOString() }] } });
    await tx.transaction.upsert({ where: { reference }, create: { userId: order.customerId, parcelOrderId: order.id, reference, amount: expected, type: "melachow_go_send_payment", status: "success", provider: "paystack", metadata: { feeBearer, serviceFeeKobo: String(order.serviceFee), deliveryFeeKobo: String(order.deliveryFee), source } }, update: {} });
    await tx.goAuditEvent.create({ data: { actorId: order.customerId, actorRole: "system", action: "parcel.payment.confirmed", entityType: "ParcelOrder", entityId: order.id, details: { reference, amountKobo: String(expected) } } });
    newlyConfirmed = true;
    return updated;
  });
  if (newlyConfirmed && confirmed?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: confirmed.customerId,
      orderId: confirmed.id,
      orderReference: confirmed.orderReference,
      service: "SEND",
      status: "confirmed",
    });
  }
  queueGoSamkaDelivery("SEND", confirmed.id).catch(() => null);
  return confirmed;
}

export async function verifyParcelPayment({ tokenUserId, reference }) {
  const customer = await customerIdentity(tokenUserId);
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference: String(reference) }, include: { parcelOrder: true } });
  if (!attempt?.parcelOrder) return null;
  if (attempt.parcelOrder.customerId !== customer.id) throw Object.assign(new Error("You cannot verify another customer's payment."), { statusCode: 403 });
  if (attempt.parcelOrder.paymentStatus === "paid") return attempt.parcelOrder;
  const response = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000 });
  return finalizeParcelPayment(String(reference), response.data?.data, "customer_verify");
}

export async function adminReconcileParcelPayment(orderId) {
  const order = await prisma.parcelOrder.findUnique({ where: { id: String(orderId) } });
  if (!order) throw Object.assign(new Error("Send parcel order not found."), { statusCode: 404 });
  if (order.paymentStatus === "paid") return { alreadyPaid: true, order };
  const attempts = await prisma.paymentAttempt.findMany({
    where: { parcelOrderId: order.id, provider: "paystack" },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  if (!attempts.length) {
    throw Object.assign(new Error("No Paystack payment attempt exists for this parcel order."), { statusCode: 404 });
  }
  let lastStatus = "unpaid";
  for (const attempt of attempts) {
    try {
      const response = await axios.get(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(attempt.reference)}`,
        { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000 }
      );
      const payData = response.data?.data;
      lastStatus = String(payData?.status || "unknown");
      if (payData?.status === "success") {
        const updated = await finalizeParcelPayment(attempt.reference, payData, "admin_reconcile");
        return { alreadyPaid: false, reference: attempt.reference, order: updated };
      }
    } catch (err) {
      lastStatus = err?.response?.data?.message || err?.message || lastStatus;
    }
  }
  throw Object.assign(
    new Error(`Paystack has not confirmed payment for this parcel order yet (latest status: ${lastStatus}).`),
    { statusCode: 409 }
  );
}

export async function processParcelPaymentWebhook(payData) {
  const reference = String(payData?.reference || "");
  const attempt = reference ? await prisma.paymentAttempt.findUnique({ where: { reference }, select: { parcelOrderId: true } }) : null;
  if (!attempt?.parcelOrderId) return false;
  await finalizeParcelPayment(reference, payData, "paystack_webhook");
  return true;
}

export async function getCustomerParcelOrders(tokenUserId) {
  const customer = await customerIdentity(tokenUserId);
  return prisma.parcelOrder.findMany({ where: { customerId: customer.id, status: { not: "pending_payment" } }, orderBy: { createdAt: "desc" } });
}

export async function getCustomerParcelOrder(tokenUserId, orderId) {
  const customer = await customerIdentity(tokenUserId);
  const order = await prisma.parcelOrder.findFirst({ where: { id: String(orderId), customerId: customer.id }, include: { logistics: { select: { dispatchStatus: true, externalStatus: true } } } });
  if (!order) throw Object.assign(new Error("Send order not found."), { statusCode: 404 });
  return order;
}
