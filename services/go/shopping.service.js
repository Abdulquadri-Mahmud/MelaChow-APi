import axios from "axios";
import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { getPostgisBranchDistancesFromAddress } from "../postgres/geography.js";
import { quoteGoDelivery } from "./pricing.service.js";

const terminalStatuses = ["delivered", "cancelled", "refunded"];
const activeStatuses = ["confirmed", "assigned", "shopping", "awaiting_customer_approval", "shopping_complete", "rider_assigned", "picked_up", "in_transit"];
const kobo = (value, label, { required = false } = {}) => {
  if (value == null && !required) return null;
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (parsed === null || parsed < 0n) throw Object.assign(new Error(`${label} must be a non-negative integer amount in kobo.`), { statusCode: 400 });
  return parsed;
};

export const toGoJson = (value) => {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toGoJson);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toGoJson(item)]));
  }
  return value;
};

const customerIdentity = async (tokenUserId) => {
  const user = await prisma.user.findFirst({
    where: { OR: [{ id: String(tokenUserId) }, { legacyMongoId: String(tokenUserId) }] },
    select: { id: true, email: true, firstname: true, lastname: true, phone: true },
  });
  if (!user) throw Object.assign(new Error("Customer account could not be matched to the Go service."), { statusCode: 401 });
  return user;
};

const ownedAddress = async (customerId, addressId) => {
  const address = await prisma.userAddress.findFirst({
    where: { userId: customerId, OR: [{ id: String(addressId) }, { legacyMongoId: String(addressId) }] },
  });
  if (!address) throw Object.assign(new Error("Select a valid saved delivery address."), { statusCode: 400 });
  if (!Number.isFinite(address.latitude) || !Number.isFinite(address.longitude) || !address.addressLine) {
    throw Object.assign(new Error("The delivery address must include a verified location."), { statusCode: 400 });
  }
  return address;
};

async function selectBranch(address, items) {
  const branches = await prisma.shoppingBranch.findMany({
    where: { operationalStatus: "active" },
    include: {
      agents: { where: { accountStatus: "active", admin: { isActive: true } }, select: { id: true } },
      products: { where: { product: { isActive: true } }, select: { productId: true, availabilityStatus: true, price: true } },
    },
  });
  if (!branches.length) throw Object.assign(new Error("No active MelaChow Go branch can serve this address yet."), { statusCode: 409 });
  const distances = await getPostgisBranchDistancesFromAddress({ addressId: address.id, branchIds: branches.map((row) => row.id) });
  const ranked = [];
  for (const branch of branches) {
    const distanceMeters = distances.get(branch.id);
    if (!Number.isInteger(distanceMeters)) continue;
    const radiusKm = Number(branch.coverage?.radiusKm);
    const maxDistance = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm * 1000 : 15000;
    if (distanceMeters > maxDistance || branch.agents.length === 0) continue;
    const activeOrders = await prisma.shoppingOrder.count({ where: { branchId: branch.id, status: { in: activeStatuses } } });
    if (activeOrders >= branch.capacity) continue;
    const prices = new Map(branch.products.map((item) => [item.productId, item]));
    const catalogueItems = items.filter((item) => item.productId);
    const availableProducts = catalogueItems.filter((item) => prices.get(item.productId)?.availabilityStatus === "available").length;
    if (catalogueItems.length > 0 && availableProducts === 0) continue;
    ranked.push({ branch, distanceMeters, availableProducts, prices });
  }
  ranked.sort((a, b) => b.availableProducts - a.availableProducts || a.distanceMeters - b.distanceMeters);
  if (!ranked.length) throw Object.assign(new Error("No active branch with capacity and available staff can serve this order. Please try again later."), { statusCode: 409 });
  return ranked[0];
}

const validateRequestedItems = (items) => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw Object.assign(new Error("Add between 1 and 50 shopping items."), { statusCode: 400 });
  return items.map((item, index) => {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000) throw Object.assign(new Error(`Item ${index + 1} has an invalid quantity.`), { statusCode: 400 });
    const productId = item.productId ? String(item.productId) : null;
    if (productId) return { productId, quantity, type: "CATALOGUE", instructions: String(item.instructions || "").slice(0, 1000) };
    const itemName = String(item.itemName || item.name || "").trim();
    if (!itemName || itemName.length > 160) throw Object.assign(new Error(`Custom item ${index + 1} needs a name under 160 characters.`), { statusCode: 400 });
    const maxBudget = kobo(item.maximumBudgetKobo, `Custom item ${index + 1} budget`, { required: true });
    if (maxBudget === 0n) throw Object.assign(new Error(`Custom item ${index + 1} needs a positive maximum budget.`), { statusCode: 400 });
    return {
      productId: null,
      quantity,
      type: "CUSTOM_REQUEST",
      itemName,
      description: String(item.description || "").slice(0, 2000),
      preferredBrand: String(item.preferredBrand || "").slice(0, 160) || null,
      image: String(item.image || "").slice(0, 2000) || null,
      instructions: String(item.instructions || "").slice(0, 1000),
      maximumBudgetKobo: maxBudget,
    };
  });
};

export async function listShoppingCategories() {
  return prisma.shoppingCategory.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
}

export async function listShoppingProducts({ q = "", categoryId = null, branchId = null, limit = 40, cursor = null } = {}) {
  const take = Math.min(100, Math.max(1, Number(limit) || 40));
  return prisma.shoppingProduct.findMany({
    where: {
      isActive: true,
      ...(categoryId ? { categoryId: String(categoryId) } : {}),
      ...(q ? { OR: [{ name: { contains: String(q).slice(0, 100), mode: "insensitive" } }, { brand: { contains: String(q).slice(0, 100), mode: "insensitive" } }] } : {}),
    },
    include: { category: { select: { id: true, name: true, slug: true } }, branchProducts: { where: { ...(branchId ? { branchId: String(branchId) } : {}), branch: { operationalStatus: "active" } }, include: { branch: { select: { id: true, name: true } } } } },
    orderBy: { name: "asc" }, take, ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
  });
}

export async function createShoppingOrder({ tokenUserId, body }) {
  const customer = await customerIdentity(tokenUserId);
  const idempotencyKey = String(body.idempotencyKey || "").trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 160) throw Object.assign(new Error("A valid checkout idempotency key is required."), { statusCode: 400 });
  const existing = await prisma.shoppingOrder.findUnique({ where: { idempotencyKey }, include: { items: true, branch: { select: { id: true, name: true } } } });
  if (existing) {
    if (existing.customerId !== customer.id) throw Object.assign(new Error("Checkout key already belongs to another customer."), { statusCode: 409 });
    return { order: existing, totalKobo: existing.authorisedShoppingBudget + existing.serviceFee + existing.deliveryFee, quote: null };
  }
  const address = await ownedAddress(customer.id, body.addressId);
  const items = validateRequestedItems(body.items);
  const selected = await selectBranch(address, items);
  const byId = new Map();
  for (const item of items) if (item.productId) byId.set(item.productId, item);
  const products = byId.size ? await prisma.shoppingProduct.findMany({ where: { id: { in: [...byId.keys()] }, isActive: true } }) : [];
  if (products.length !== byId.size) throw Object.assign(new Error("A selected catalogue product is no longer active."), { statusCode: 409 });
  const productMap = new Map(products.map((product) => [product.id, product]));

  let shoppingBudgetKobo = 0n;
  const itemRows = items.map((item) => {
    if (item.type === "CUSTOM_REQUEST") {
      shoppingBudgetKobo += item.maximumBudgetKobo;
      return { itemName: item.itemName, description: item.description, preferredBrand: item.preferredBrand, requestedQuantity: item.quantity, itemType: item.type, image: item.image, customerInstructions: item.instructions, productSnapshot: {}, availabilityStatus: "limited" };
    }
    const branchProduct = selected.prices.get(item.productId);
    if (!branchProduct) throw Object.assign(new Error("One or more catalogue items are not served by the available branches."), { statusCode: 409 });
    const product = productMap.get(item.productId);
    if (branchProduct.availabilityStatus === "unavailable") throw Object.assign(new Error(`${product.name} is currently unavailable at this branch. Remove it or try later.`), { statusCode: 409 });
    const unitPrice = branchProduct.price;
    const rowTotal = unitPrice * BigInt(Math.ceil(item.quantity * 1000)) / 1000n;
    shoppingBudgetKobo += rowTotal;
    return { productId: product.id, itemName: product.name, description: product.description, preferredBrand: product.brand, requestedQuantity: item.quantity, itemType: item.type, estimatedUnitPrice: unitPrice, customerInstructions: item.instructions, productSnapshot: { name: product.name, description: product.description, image: product.image, unit: product.unit, brand: product.brand, branchPriceKobo: String(unitPrice) }, availabilityStatus: branchProduct.availabilityStatus };
  });
  const quote = await quoteGoDelivery({ service: "SHOP", origin: { latitude: selected.branch.latitude, longitude: selected.branch.longitude }, destination: { latitude: address.latitude, longitude: address.longitude } });
  const id = crypto.randomUUID();
  const orderReference = `SHOP-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const addressSnapshot = { id: address.id, label: address.label, addressLine: address.addressLine, city: address.cityName || address.cityText, state: address.stateName || address.stateText, latitude: address.latitude, longitude: address.longitude, phone: customer.phone };
  const order = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_branches" WHERE id = ${selected.branch.id}::uuid FOR UPDATE`;
    const activeOrders = await tx.shoppingOrder.count({ where: { branchId: selected.branch.id, status: { in: activeStatuses } } });
    if (activeOrders >= selected.branch.capacity) throw Object.assign(new Error("This branch just reached its active order capacity. Please retry shortly."), { statusCode: 409 });
    const created = await tx.shoppingOrder.create({
      data: {
        id,
        customerId: customer.id,
        branchId: selected.branch.id,
        orderReference,
        idempotencyKey,
        status: "pending_payment",
        paymentStatus: "pending",
        subtotalEstimate: shoppingBudgetKobo,
        authorisedShoppingBudget: shoppingBudgetKobo,
        serviceFee: quote.serviceFeeKobo,
        deliveryFee: quote.deliveryFeeKobo,
        deliveryAddress: addressSnapshot,
        customerInstructions: String(body.instructions || "").slice(0, 2000),
        items: { create: itemRows },
      },
      include: { items: true, branch: { select: { id: true, name: true } } },
    });
    await tx.goAuditEvent.create({ data: { actorId: customer.id, actorRole: "customer", action: "shopping.order.created", entityType: "ShoppingOrder", entityId: created.id, details: { orderReference, branchId: selected.branch.id } } });
    return created;
  });
  return { order, totalKobo: shoppingBudgetKobo + quote.totalKobo, quote: { distanceMeters: quote.distanceMeters, breakdown: quote.breakdown } };
}

export async function initializeShoppingPayment({ tokenUserId, orderId }) {
  const customer = await customerIdentity(tokenUserId);
  const order = await prisma.shoppingOrder.findFirst({ where: { id: String(orderId), customerId: customer.id }, include: { items: true } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  if (order.paymentStatus === "paid") return { paid: true, order: toGoJson(order) };
  if (terminalStatuses.includes(order.status)) throw Object.assign(new Error("This order can no longer be paid."), { statusCode: 409 });
  const expectedKobo = order.authorisedShoppingBudget + order.serviceFee + order.deliveryFee;
  if (expectedKobo <= 0n || expectedKobo > BigInt(Number.MAX_SAFE_INTEGER)) throw Object.assign(new Error("Shopping order total is invalid."), { statusCode: 409 });
  const existing = await prisma.paymentAttempt.findFirst({ where: { shoppingOrderId: order.id, status: { in: ["initialized", "pending", "processing"] } }, orderBy: { createdAt: "desc" } });
  if (existing?.authorizationUrl) return { reference: existing.reference, authorizationUrl: existing.authorizationUrl, accessCode: existing.accessCode, totalKobo: String(expectedKobo) };
  const reference = `GO_SHOP_${order.id.replaceAll("-", "")}_${crypto.randomBytes(6).toString("hex")}`;
  const platformConfig = await getPlatformConfig().catch(() => ({}));
  const feeBearer = platformConfig?.paystackFeeBearer || "customer";
  await prisma.paymentAttempt.create({ data: { reference, provider: "paystack", transactionType: "melachow_go_shop", paymentMethod: "paystack", shoppingOrderId: order.id, orderCode: order.orderReference, userId: customer.id, status: "initialized", expectedAmount: expectedKobo, expectedAmountKobo: expectedKobo, orderSnapshot: { service: "SHOP", orderId: order.id, totalKobo: String(expectedKobo), authorisedShoppingBudgetKobo: String(order.authorisedShoppingBudget) }, events: [{ type: "payment_initialized", at: new Date().toISOString() }] } });
  try {
    const response = await axios.post("https://api.paystack.co/transaction/initialize", {
      email: customer.email,
      amount: Number(expectedKobo),
      reference,
      callback_url: process.env.CALL_BACK_URL,
      metadata: { platform: "melachow", transactionType: "melachow_go_shop", shoppingOrderId: order.id, userId: customer.id, feeBearer },
    }, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" }, timeout: 15000 });
    const data = response.data?.data;
    if (!data?.authorization_url || !data?.reference) throw new Error("Paystack did not return a payment authorization URL.");
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: "pending", authorizationUrl: data.authorization_url, accessCode: data.access_code || "", providerReference: data.reference, providerPayload: { authorizationUrl: data.authorization_url, accessCode: data.access_code || "" }, events: [{ type: "payment_provider_initialized", at: new Date().toISOString() }] } });
    return { reference: data.reference, authorizationUrl: data.authorization_url, accessCode: data.access_code || "", totalKobo: String(expectedKobo) };
  } catch (error) {
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: "failed", recoveryState: "review", failureReason: error.message, events: [{ type: "payment_initialization_failed", message: error.message, at: new Date().toISOString() }] } }).catch(() => null);
    throw Object.assign(new Error("Payment could not be initialized. Please retry."), { statusCode: 502 });
  }
}

async function finalizeShoppingPayment(reference, payData, source = "customer_verify") {
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference }, include: { shoppingOrder: true } });
  if (!attempt?.shoppingOrder) return null;
  const order = attempt.shoppingOrder;
  const expected = order.authorisedShoppingBudget + order.serviceFee + order.deliveryFee;
  const fees = payData?.fees == null ? null : Number(payData.fees);
  const feeBearer = payData?.metadata?.feeBearer || (await getPlatformConfig().catch(() => ({})))?.paystackFeeBearer || "customer";
  const paid = Number(payData?.amount);
  const amountValid = paid === Number(expected) || (feeBearer === "customer" && fees !== null && paid === Number(expected) + fees);
  if (payData?.status !== "success" || String(payData.reference || "") !== reference || String(payData.currency || "").toUpperCase() !== "NGN" || !amountValid) {
    await prisma.paymentAttempt.update({ where: { reference }, data: { status: payData?.status === "success" ? "amount_mismatch" : "failed", recoveryState: payData?.status === "success" ? "review" : "failed", paidAmount: BigInt(Number.isSafeInteger(paid) ? paid : 0), paidAmountKobo: BigInt(Number.isSafeInteger(paid) ? paid : 0), currency: String(payData?.currency || ""), providerStatus: String(payData?.status || ""), failureReason: !amountValid ? "Provider amount mismatch" : "Payment not successful", events: [{ type: "payment_verification_rejected", source, at: new Date().toISOString(), amount: paid }] } });
    throw Object.assign(new Error("Payment could not be confirmed. If you were charged, contact support with your payment reference."), { statusCode: 409 });
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${order.id}::uuid FOR UPDATE`;
    const current = await tx.shoppingOrder.findUnique({ where: { id: order.id } });
    if (current.paymentStatus === "paid") return current;
    const updated = await tx.shoppingOrder.update({ where: { id: order.id }, data: { paymentStatus: "paid", status: "confirmed", totalPaid: expected } });
    const attemptFresh = await tx.paymentAttempt.findUnique({ where: { reference }, select: { events: true } });
    await tx.paymentAttempt.update({ where: { reference }, data: { status: "success", recoveryState: "recovered", paidAmount: BigInt(paid), paidAmountKobo: BigInt(paid), currency: "NGN", providerStatus: "success", verifiedAt: new Date(), completedAt: new Date(), providerPayload: { reference, status: "success", amount: paid, currency: "NGN", source }, events: Array.isArray(attemptFresh?.events) ? [...attemptFresh.events, { type: "payment_verified", source, at: new Date().toISOString() }] : [{ type: "payment_verified", source, at: new Date().toISOString() }] } });
    const components = [
      ["shopping_budget_escrow", order.authorisedShoppingBudget],
      ["service_fee_income", order.serviceFee],
      ["delivery_fee_income", order.deliveryFee],
    ];
    for (const [type, amount] of components) if (amount > 0n) {
      const ledgerReference = `${reference}:${type}`;
      await tx.shoppingTransaction.upsert({ where: { reference: ledgerReference }, create: { shoppingOrderId: order.id, transactionType: type, amount, direction: "credit", reference: ledgerReference, paymentMethod: "paystack", description: type === "shopping_budget_escrow" ? "Customer-authorised shopping budget held pending reconciliation." : `Customer ${type.replaceAll("_", " ")}.` }, update: {} });
    }
    await tx.transaction.upsert({ where: { reference }, create: { userId: order.customerId, shoppingOrderId: order.id, reference, amount: expected, type: "melachow_go_shop_payment", status: "success", provider: "paystack", metadata: { feeBearer, authorisedShoppingBudgetKobo: String(order.authorisedShoppingBudget), serviceFeeKobo: String(order.serviceFee), deliveryFeeKobo: String(order.deliveryFee), source } }, update: {} });
    await tx.goAuditEvent.create({ data: { actorId: order.customerId, actorRole: "system", action: "shopping.payment.confirmed", entityType: "ShoppingOrder", entityId: order.id, details: { reference, amountKobo: String(expected) } } });
    return updated;
  });
}

export async function verifyShoppingPayment({ tokenUserId, reference }) {
  const customer = await customerIdentity(tokenUserId);
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference: String(reference) }, include: { shoppingOrder: true } });
  if (!attempt?.shoppingOrder) return null;
  if (attempt.shoppingOrder.customerId !== customer.id) throw Object.assign(new Error("You cannot verify another customer's payment."), { statusCode: 403 });
  if (attempt.shoppingOrder.paymentStatus === "paid") return attempt.shoppingOrder;
  const response = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000 });
  return finalizeShoppingPayment(String(reference), response.data?.data, "customer_verify");
}

export async function processShoppingPaymentWebhook(payData) {
  const reference = String(payData?.reference || "");
  const attempt = reference ? await prisma.paymentAttempt.findUnique({ where: { reference }, select: { shoppingOrderId: true } }) : null;
  if (!attempt?.shoppingOrderId) return false;
  await finalizeShoppingPayment(reference, payData, "paystack_webhook");
  return true;
}

export async function getCustomerShoppingOrders(tokenUserId) {
  const customer = await customerIdentity(tokenUserId);
  return prisma.shoppingOrder.findMany({ where: { customerId: customer.id }, include: { items: true, branch: { select: { name: true } }, approvals: { where: { customerDecision: "pending" } } }, orderBy: { createdAt: "desc" } });
}

export async function getCustomerShoppingOrder(tokenUserId, orderId) {
  const customer = await customerIdentity(tokenUserId);
  const order = await prisma.shoppingOrder.findFirst({ where: { id: String(orderId), customerId: customer.id }, include: { items: true, branch: { select: { name: true } }, approvals: true, logistics: { select: { dispatchStatus: true, externalStatus: true } } } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  return order;
}
