import axios from "axios";
import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { getPostgisBranchDistancesFromAddress } from "../postgres/geography.js";
import { quoteGoDelivery } from "./pricing.service.js";
import { ensureGoFulfillmentSchema, ensureGoProductVariantsColumn } from "./goSchemaEnsure.js";
import { recordGoDemandBlocker } from "./demandTracking.service.js";
import { evaluateStoreOpenStatus, syncPendingSourceCreditsForOrder } from "./fulfillmentSource.service.js";
import { sendNotification } from "../notification.service.js";
import { idOrLegacyWhere } from "./identity.util.js";
import { notifyCustomerGoOrderStatus } from "./verification.service.js";

const terminalStatuses = ["delivered", "cancelled", "refunded"];
const activeStatuses = ["confirmed", "assigned", "shopping", "awaiting_customer_approval", "shopping_complete", "rider_assigned", "picked_up", "in_transit"];
export const resolveGoCallbackUrl = (req = null) => {
  if (req?.get?.("X-MelaChow-Client") === "customer-capacitor") {
    const mobileCb = String(process.env.MOBILE_PAYMENT_CALLBACK_URL || "").trim();
    if (/^https?:\/\//i.test(mobileCb)) return mobileCb;
    const host = req.get("host");
    if (host) return `${req.protocol || "https"}://${host}/api/orders/mobile-payment-return`;
  }

  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (/^https?:\/\//i.test(rawOrigin)) {
    try {
      const parsed = new URL(rawOrigin);
      const host = parsed.hostname.toLowerCase();
      const isTrusted =
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "melachow.com" ||
        host.endsWith(".melachow.com") ||
        host.endsWith(".vercel.app") ||
        host.endsWith(".onrender.com");
      if (isTrusted) {
        return `${parsed.origin}/verify-payment`;
      }
    } catch {}
  }

  const candidates = [process.env.GO_CALL_BACK_URL, process.env.CALL_BACK_URL];
  for (const raw of candidates) {
    const val = String(raw || "").trim();
    if (/^https?:\/\//i.test(val)) return val;
  }
  const base = String(process.env.FRONTEND_URL || process.env.CLIENT_URL || "http://localhost:3000").trim().replace(/\/+$/, "");
  return `${/^https?:\/\//i.test(base) ? base : "http://localhost:3000"}/verify-payment`;
};

const kobo = (value, label, { required = false } = {}) => {
  if (value == null && !required) return null;
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (parsed === null || parsed < 0n) throw Object.assign(new Error(`${label} must be a non-negative integer amount in kobo.`), { statusCode: 400 });
  return parsed;
};

export const toGoJson = (value) => {
  if (typeof value === "bigint") return value.toString();
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(toGoJson);
  if (value instanceof Date) return value;
  if (typeof value === "object") {
    // Convert Prisma Decimal / decimal.js instances ({ s, e, d }) cleanly to numbers
    if (
      typeof value.toNumber === "function" &&
      typeof value.toFixed === "function" &&
      Array.isArray(value.d)
    ) {
      return Number(value.toString());
    }
    if (typeof value.toJSON === "function") {
      return toGoJson(value.toJSON());
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toGoJson(item)]));
  }
  return value;
};

const customerIdentity = async (tokenUserId) => {
  const where = idOrLegacyWhere(tokenUserId);
  const user = where
    ? await prisma.user.findFirst({
        where,
        select: { id: true, email: true, firstname: true, lastname: true, phone: true },
      })
    : null;
  if (!user) throw Object.assign(new Error("Customer account could not be matched to the Go service."), { statusCode: 401 });
  return user;
};

const ownedAddress = async (customerId, addressId) => {
  const whereAddress = idOrLegacyWhere(addressId);
  const address = whereAddress
    ? await prisma.userAddress.findFirst({
        where: { userId: customerId, ...whereAddress },
      })
    : null;
  if (!address) throw Object.assign(new Error("Select a valid saved delivery address."), { statusCode: 400 });
  if (!Number.isFinite(address.latitude) || !Number.isFinite(address.longitude) || !address.addressLine) {
    throw Object.assign(new Error("The delivery address must include a verified location."), { statusCode: 400 });
  }
  return address;
};

async function selectBranch(address, items, customer = null) {
  await ensureGoFulfillmentSchema();
  const branches = await prisma.shoppingBranch.findMany({
    where: { operationalStatus: "active" },
    include: {
      agents: { where: { accountStatus: "active", admin: { isActive: true } }, select: { id: true } },
      fulfillmentSources: {
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          sourceType: true,
          defaultFulfillmentMode: true,
          latitude: true,
          longitude: true,
          isActive: true,
          isManuallyClosed: true,
          openTime: true,
          closeTime: true,
          scheduleType: true,
          openDays: true,
          intervalDays: true,
          scheduleAnchorDate: true,
          parentSourceId: true,
          parentSource: {
            select: {
              id: true,
              name: true,
              sourceType: true,
              defaultFulfillmentMode: true,
              latitude: true,
              longitude: true,
              isActive: true,
              isManuallyClosed: true,
              openTime: true,
              closeTime: true,
              scheduleType: true,
              openDays: true,
              intervalDays: true,
              scheduleAnchorDate: true,
            },
          },
        },
      },
      products: {
        where: { product: { isActive: true } },
        select: {
          productId: true,
          availabilityStatus: true,
          price: true,
          fulfillmentSourceId: true,
          fulfillmentSource: {
            select: {
              id: true,
              name: true,
              sourceType: true,
              defaultFulfillmentMode: true,
              latitude: true,
              longitude: true,
              isActive: true,
              isManuallyClosed: true,
              openTime: true,
              closeTime: true,
              scheduleType: true,
              openDays: true,
              intervalDays: true,
              scheduleAnchorDate: true,
              parentSourceId: true,
              parentSource: {
                select: {
                  id: true,
                  name: true,
                  sourceType: true,
                  defaultFulfillmentMode: true,
                  latitude: true,
                  longitude: true,
                  isActive: true,
                  isManuallyClosed: true,
                  openTime: true,
                  closeTime: true,
                  scheduleType: true,
                  openDays: true,
                  intervalDays: true,
                  scheduleAnchorDate: true,
                },
              },
            },
          },
        },
      },
    },
  });
  if (!branches.length) {
    recordGoDemandBlocker({ customer, address, items, reasonCode: "no_active_branch" });
    throw Object.assign(
      new Error("MelaChow Go Shop is currently unavailable in your area. Please check back shortly."),
      { statusCode: 409, reasonCode: "no_active_branch" }
    );
  }
  const distances = await getPostgisBranchDistancesFromAddress({ addressId: address.id, branchIds: branches.map((row) => row.id) });
  const ranked = [];
  const skipReasons = { badCoords: 0, outOfRange: 0, noAgent: 0, atCapacity: 0, unavailableItems: 0 };
  let nearestAny = null;
  let nearestNoAgent = null;
  let nearestAtCapacity = null;
  let nearestUnavailable = null;
  let missingProductIdsForNearest = [];

  for (const branch of branches) {
    const distanceMeters = distances.get(branch.id);
    if (!Number.isInteger(distanceMeters)) {
      skipReasons.badCoords += 1;
      continue;
    }
    const radiusKm = Number(branch.coverage?.radiusKm);
    const effectiveRadiusKm = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : 15;
    const maxDistance = effectiveRadiusKm * 1000;
    const branchSummary = { id: branch.id, name: branch.name, distanceMeters, radiusKm: effectiveRadiusKm, capacity: branch.capacity };
    if (!nearestAny || distanceMeters < nearestAny.distanceMeters) nearestAny = branchSummary;

    if (distanceMeters > maxDistance) {
      skipReasons.outOfRange += 1;
      continue;
    }
    if (branch.agents.length === 0 && (branch.fulfillmentSources || []).length === 0) {
      skipReasons.noAgent += 1;
      if (!nearestNoAgent || distanceMeters < nearestNoAgent.distanceMeters) nearestNoAgent = branchSummary;
      continue;
    }
    const activeOrders = await prisma.shoppingOrder.count({ where: { branchId: branch.id, status: { in: activeStatuses } } });
    if (activeOrders >= branch.capacity) {
      skipReasons.atCapacity += 1;
      const capSummary = { ...branchSummary, activeOrders };
      if (!nearestAtCapacity || distanceMeters < nearestAtCapacity.distanceMeters) nearestAtCapacity = capSummary;
      continue;
    }
    const prices = new Map(branch.products.map((item) => [item.productId, item]));
    const catalogueItems = items.filter((item) => item.productId);
    const missingItems = catalogueItems.filter((item) => {
      const bp = prices.get(item.productId);
      return !bp || bp.availabilityStatus === "unavailable";
    });
    if (catalogueItems.length > 0 && missingItems.length > 0) {
      skipReasons.unavailableItems += 1;
      if (!nearestUnavailable || distanceMeters < nearestUnavailable.distanceMeters) {
        nearestUnavailable = branchSummary;
        missingProductIdsForNearest = [...new Set(missingItems.map((m) => m.productId))];
      }
      continue;
    }
    const availableProducts = catalogueItems.filter((item) => prices.get(item.productId)?.availabilityStatus === "available").length;
    ranked.push({ branch, distanceMeters, availableProducts, prices });
  }
  ranked.sort((a, b) => b.availableProducts - a.availableProducts || a.distanceMeters - b.distanceMeters);
  if (!ranked.length) {
    let message = "MelaChow Go Shop is temporarily unavailable for this address. Please try again shortly.";
    let reasonCode = "branch_unavailable";
    let nearestBranch = nearestAny;
    let missingItems = [];
    if (skipReasons.unavailableItems > 0) {
      message = "One or more items in your cart aren't currently available at the hub nearest to your address.";
      reasonCode = "items_unavailable_at_branch";
      nearestBranch = nearestUnavailable || nearestAny;
      missingItems = missingProductIdsForNearest;
    } else if (skipReasons.atCapacity > 0) {
      message = "Our personal shoppers are very busy right now. Please try again in a few minutes.";
      reasonCode = "branch_at_capacity";
      nearestBranch = nearestAtCapacity || nearestAny;
    } else if (skipReasons.noAgent > 0) {
      message = "Our personal shoppers are currently offline in your area. Please check back shortly.";
      reasonCode = "no_active_agent";
      nearestBranch = nearestNoAgent || nearestAny;
    } else if (skipReasons.outOfRange > 0) {
      message = "Your delivery address is outside our current MelaChow Go delivery zone.";
      reasonCode = "address_out_of_range";
      nearestBranch = nearestAny;
    }
    recordGoDemandBlocker({ customer, address, items, reasonCode, nearestBranch, missingItems });
    throw Object.assign(new Error(message), { statusCode: 409, reasonCode });
  }
  return ranked[0];
}

const validateRequestedItems = (items) => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw Object.assign(new Error("Add between 1 and 50 shopping items."), { statusCode: 400 });
  return items.map((item, index) => {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000) throw Object.assign(new Error(`Item ${index + 1} has an invalid quantity.`), { statusCode: 400 });
    const productId = item.productId ? String(item.productId) : null;
    if (productId) {
      return {
        productId,
        variantId: item.variantId ? String(item.variantId).trim().slice(0, 64) : null,
        quantity,
        type: "CATALOGUE",
        instructions: String(item.instructions || "").slice(0, 1000),
      };
    }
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

export async function listShoppingCategories({ sourceId = null, storeCategory = null } = {}) {
  await ensureGoFulfillmentSchema();
  let matchingSourceIds = null;
  if (sourceId) {
    const children = await prisma.goFulfillmentSource.findMany({
      where: { parentSourceId: String(sourceId), isActive: true },
      select: { id: true },
    });
    matchingSourceIds = [String(sourceId), ...children.map((c) => c.id)];
  }
  return prisma.shoppingCategory.findMany({
    where: {
      isActive: true,
      ...(storeCategory ? { storeCategory: String(storeCategory).trim() } : {}),
      products: {
        some: {
          isActive: true,
          ...(matchingSourceIds
            ? {
                branchProducts: {
                  some: {
                    fulfillmentSourceId: { in: matchingSourceIds },
                    branch: { operationalStatus: "active" },
                  },
                },
              }
            : {}),
        },
      },
    },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
}

export async function listShoppingProducts({ q = "", categoryId = null, branchId = null, sourceId = null, limit = 100, cursor = null } = {}) {
  await ensureGoFulfillmentSchema();
  const take = Math.min(200, Math.max(1, Number(limit) || 100));
  let matchingSourceIds = null;
  if (sourceId) {
    const children = await prisma.goFulfillmentSource.findMany({
      where: { parentSourceId: String(sourceId), isActive: true },
      select: { id: true },
    });
    matchingSourceIds = [String(sourceId), ...children.map((c) => c.id)];
  }
  return prisma.shoppingProduct.findMany({
    where: {
      isActive: true,
      ...(categoryId ? { categoryId: String(categoryId) } : {}),
      ...(q ? { OR: [{ name: { contains: String(q).slice(0, 100), mode: "insensitive" } }, { brand: { contains: String(q).slice(0, 100), mode: "insensitive" } }] } : {}),
      ...(matchingSourceIds ? { branchProducts: { some: { fulfillmentSourceId: { in: matchingSourceIds }, branch: { operationalStatus: "active" } } } } : {}),
    },
    include: {
      category: { select: { id: true, name: true, slug: true } },
      branchProducts: {
        where: {
          ...(branchId ? { branchId: String(branchId) } : {}),
          ...(matchingSourceIds ? { fulfillmentSourceId: { in: matchingSourceIds } } : {}),
          branch: { operationalStatus: "active" },
        },
        include: {
          branch: { select: { id: true, name: true } },
          fulfillmentSource: { select: { id: true, name: true, sourceType: true, storeCategory: true, parentSourceId: true } },
        },
      },
    },
    orderBy: { name: "asc" }, take, ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
  });
}

function assertSingleCollectionPoint(items, prices) {
  const collectionPoints = new Map();
  for (const item of items) {
    if (item.type === "CUSTOM_REQUEST" || !item.productId) continue;
    const bp = prices.get(item.productId);
    const src = bp?.fulfillmentSource;
    const cpId = src?.parentSource?.id || src?.parentSourceId || src?.id || bp?.fulfillmentSourceId || null;
    if (!cpId) continue;
    const cpName = src?.parentSource?.name || src?.name || "Store";
    collectionPoints.set(cpId, cpName);
  }
  if (collectionPoints.size > 1) {
    const names = [...collectionPoints.values()].slice(0, 3).join(" and ");
    throw Object.assign(
      new Error(`Items from different stores or markets (${names}) must be checked out separately.`),
      { statusCode: 400, code: "MULTIPLE_STOREFRONTS" }
    );
  }
}

function assertSourceRowIsOpen(src) {
  if (!src) return;
  const storefront = src.parentSource || src;
  if (storefront.isActive === false) {
    throw Object.assign(
      new Error(`${storefront.name} is currently unavailable for orders.`),
      { statusCode: 409, code: "STORE_CLOSED" }
    );
  }
  const storefrontStatus = evaluateStoreOpenStatus(storefront);
  if (!storefrontStatus.isOpen) {
    throw Object.assign(
      new Error(`${storefront.name} is currently closed (${storefrontStatus.nextOpenText}). Checkout is disabled until it opens.`),
      { statusCode: 409, code: "STORE_CLOSED" }
    );
  }
  // If stall seller inside an open market hub is individually paused/closed
  if (src.parentSource && (src.isActive === false || src.isManuallyClosed)) {
    throw Object.assign(
      new Error(`${src.name} in ${storefront.name} is temporarily closed. Remove items from this seller to continue.`),
      { statusCode: 409, code: "STORE_CLOSED" }
    );
  }
}

function assertSourcesOpenForCheckout(items, prices) {
  const checkedIds = new Set();
  for (const item of items) {
    if (item.type === "CUSTOM_REQUEST" || !item.productId) continue;
    const bp = prices.get(item.productId);
    const src = bp?.fulfillmentSource;
    if (!src || checkedIds.has(src.id)) continue;
    checkedIds.add(src.id);
    assertSourceRowIsOpen(src);
  }
}

export async function quoteShoppingOrder({ tokenUserId, body }) {
  await ensureGoProductVariantsColumn();
  const customer = await customerIdentity(tokenUserId);
  const address = await ownedAddress(customer.id, body.addressId);
  const items = validateRequestedItems(body.items);
  const selected = await selectBranch(address, items, customer);
  assertSingleCollectionPoint(items, selected.prices);
  assertSourcesOpenForCheckout(items, selected.prices);
  const byId = new Map();
  for (const item of items) if (item.productId) byId.set(item.productId, item);
  const products = byId.size ? await prisma.shoppingProduct.findMany({ where: { id: { in: [...byId.keys()] }, isActive: true } }) : [];
  if (products.length !== byId.size) throw Object.assign(new Error("A selected catalogue product is no longer active."), { statusCode: 409 });
  const productMap = new Map(products.map((product) => [product.id, product]));

  let shoppingBudgetKobo = 0n;
  for (const item of items) {
    if (item.type === "CUSTOM_REQUEST") {
      shoppingBudgetKobo += item.maximumBudgetKobo;
      continue;
    }
    const branchProduct = selected.prices.get(item.productId);
    if (!branchProduct) throw Object.assign(new Error("One or more catalogue items are not served by the available branches."), { statusCode: 409 });
    const product = productMap.get(item.productId);
    if (branchProduct.availabilityStatus === "unavailable") throw Object.assign(new Error(`${product.name} is currently unavailable at this branch. Remove it or try later.`), { statusCode: 409 });
    const productVariants = Array.isArray(product.variants) ? product.variants : [];
    let selectedVariant = null;
    if (item.variantId) {
      selectedVariant = productVariants.find((v) => String(v?.id) === item.variantId) || null;
      if (!selectedVariant) throw Object.assign(new Error(`A selected size/variant for ${product.name} is no longer available.`), { statusCode: 409 });
      if (selectedVariant.isAvailable === false) throw Object.assign(new Error(`${product.name} (${selectedVariant.label}) is currently unavailable.`), { statusCode: 409 });
    }
    const unitPrice = selectedVariant?.priceKobo ? BigInt(selectedVariant.priceKobo) : branchProduct.price;
    shoppingBudgetKobo += unitPrice * BigInt(Math.ceil(item.quantity * 1000)) / 1000n;
  }

  // Use primary marketer's GPS coordinates for delivery distance when available (fallback to branch GPS)
  const quoteSourceCounts = new Map();
  for (const item of items) {
    if (item.type === "CUSTOM_REQUEST") continue;
    const bp = selected.prices.get(item.productId);
    const sid = bp?.fulfillmentSource?.id || bp?.fulfillmentSourceId || null;
    if (sid) quoteSourceCounts.set(sid, (quoteSourceCounts.get(sid) || 0) + 1);
  }
  let quotePrimarySourceId = null;
  let quotePrimaryCount = 0;
  for (const [sid, count] of quoteSourceCounts.entries()) {
    if (count > quotePrimaryCount) {
      quotePrimarySourceId = sid;
      quotePrimaryCount = count;
    }
  }
  const quotePrimarySource = quotePrimarySourceId
    ? (selected.branch.fulfillmentSources || []).find((s) => s.id === quotePrimarySourceId) || null
    : null;
  const quoteCollectionPoint = quotePrimarySource?.parentSource || quotePrimarySource;
  const quoteOrigin =
    Number.isFinite(Number(quoteCollectionPoint?.latitude)) && Number.isFinite(Number(quoteCollectionPoint?.longitude))
      ? { latitude: Number(quoteCollectionPoint.latitude), longitude: Number(quoteCollectionPoint.longitude) }
      : { latitude: selected.branch.latitude, longitude: selected.branch.longitude };

  const quote = await quoteGoDelivery({
    service: "SHOP",
    origin: quoteOrigin,
    destination: { latitude: address.latitude, longitude: address.longitude },
  });
  const totalKobo = shoppingBudgetKobo + quote.serviceFeeKobo + quote.deliveryFeeKobo;
  return {
    order: {
      branch: { id: selected.branch.id, name: selected.branch.name },
      authorisedShoppingBudget: shoppingBudgetKobo,
      serviceFee: quote.serviceFeeKobo,
      deliveryFee: quote.deliveryFeeKobo,
    },
    totalKobo,
    quote,
  };
}

export async function createShoppingOrder({ tokenUserId, body }) {
  await ensureGoProductVariantsColumn();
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
  const selected = await selectBranch(address, items, customer);
  assertSingleCollectionPoint(items, selected.prices);
  assertSourcesOpenForCheckout(items, selected.prices);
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

    const productVariants = Array.isArray(product.variants) ? product.variants : [];
    let selectedVariant = null;
    if (item.variantId) {
      selectedVariant = productVariants.find((v) => String(v?.id) === item.variantId) || null;
      if (!selectedVariant) {
        throw Object.assign(new Error(`A selected size/variant for ${product.name} is no longer available.`), { statusCode: 409 });
      }
      if (selectedVariant.isAvailable === false) {
        throw Object.assign(new Error(`${product.name} (${selectedVariant.label}) is currently unavailable.`), { statusCode: 409 });
      }
    }

    const unitPrice = selectedVariant?.priceKobo ? BigInt(selectedVariant.priceKobo) : branchProduct.price;
    const displayName = selectedVariant ? `${product.name} (${selectedVariant.label})` : product.name;
    const rowTotal = unitPrice * BigInt(Math.ceil(item.quantity * 1000)) / 1000n;
    shoppingBudgetKobo += rowTotal;
    const src = branchProduct.fulfillmentSource || null;
    return {
      productId: product.id,
      itemName: displayName,
      description: product.description,
      preferredBrand: product.brand,
      requestedQuantity: item.quantity,
      itemType: item.type,
      estimatedUnitPrice: unitPrice,
      customerInstructions: item.instructions,
      productSnapshot: {
        name: product.name,
        description: product.description,
        image: product.image,
        unit: selectedVariant?.label || product.unit,
        brand: product.brand,
        branchPriceKobo: String(unitPrice),
        ...(src ? { fulfillmentSourceId: src.id, fulfillmentSourceName: src.name, fulfillmentSourceType: src.sourceType } : {}),
        ...(selectedVariant ? { variantId: selectedVariant.id, variantLabel: selectedVariant.label, variantPriceKobo: String(selectedVariant.priceKobo) } : {}),
      },
      availabilityStatus: branchProduct.availabilityStatus,
    };
  });
  // Determine primary pickup source (most items in order) so riders route straight to the marketer/warehouse
  const sourceCounts = new Map();
  for (const row of itemRows) {
    const sid = row.productSnapshot?.fulfillmentSourceId;
    if (sid) sourceCounts.set(sid, (sourceCounts.get(sid) || 0) + 1);
  }
  let primarySourceId = null;
  let primarySourceCount = 0;
  for (const [sid, count] of sourceCounts.entries()) {
    if (count > primarySourceCount) {
      primarySourceId = sid;
      primarySourceCount = count;
    }
  }
  const primarySourceObj = primarySourceId
    ? (selected.branch.fulfillmentSources || []).find((s) => s.id === primarySourceId) || null
    : null;
  // If stall seller belongs to a Parent Local Market (e.g. Sabo Market), route rider pickup
  // to the Parent Market's single Collection Point (Option A: Market Runner / Agent / Ops).
  // Individual item snapshots still preserve each stall seller's ID for T+1 wallet splitting!
  const pickupCollectionSource = primarySourceObj?.parentSource || primarySourceObj;
  const pickupSourceIdForOrder = pickupCollectionSource?.id || primarySourceId;
  const defaultFulfillmentMode =
    pickupCollectionSource?.defaultFulfillmentMode ||
    (primarySourceObj?.parentSource ? "stationed_agent" : primarySourceId ? "ops_marketer" : "mobile_agent");
  const defaultPickupPointMode = pickupSourceIdForOrder ? "source" : "branch";

  const orderOrigin =
    Number.isFinite(Number(pickupCollectionSource?.latitude)) && Number.isFinite(Number(pickupCollectionSource?.longitude))
      ? { latitude: Number(pickupCollectionSource.latitude), longitude: Number(pickupCollectionSource.longitude) }
      : { latitude: selected.branch.latitude, longitude: selected.branch.longitude };

  const quote = await quoteGoDelivery({ service: "SHOP", origin: orderOrigin, destination: { latitude: address.latitude, longitude: address.longitude } });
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
        pickupSourceId: pickupSourceIdForOrder,
        pickupPointMode: defaultPickupPointMode,
        fulfillmentMode: defaultFulfillmentMode,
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

export async function initializeShoppingPayment({ tokenUserId, orderId, paymentMethod = "paystack", callbackUrl = null }) {
  await ensureGoFulfillmentSchema();
  const customer = await customerIdentity(tokenUserId);
  const order = await prisma.shoppingOrder.findFirst({
    where: { id: String(orderId), customerId: customer.id },
    include: {
      items: true,
      pickupSource: { include: { parentSource: true } },
    },
  });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  if (order.paymentStatus === "paid") return { paid: true, order: toGoJson(order) };
  if (terminalStatuses.includes(order.status)) throw Object.assign(new Error("This order can no longer be paid."), { statusCode: 409 });

  if (order.pickupSource) {
    assertSourceRowIsOpen(order.pickupSource);
  }
  const itemSourceIds = [
    ...new Set(
      (order.items || [])
        .map((i) => i.productSnapshot?.fulfillmentSourceId)
        .filter(Boolean)
    ),
  ];
  if (itemSourceIds.length > 0) {
    const itemSources = await prisma.goFulfillmentSource.findMany({
      where: { id: { in: itemSourceIds } },
      include: { parentSource: true },
    });
    for (const s of itemSources) {
      assertSourceRowIsOpen(s);
    }
  }
  const expectedKobo = order.authorisedShoppingBudget + order.serviceFee + order.deliveryFee;
  if (expectedKobo <= 0n || expectedKobo > BigInt(Number.MAX_SAFE_INTEGER)) throw Object.assign(new Error("Shopping order total is invalid."), { statusCode: 409 });
  if (String(paymentMethod).toLowerCase() === "wallet") {
    if (expectedKobo > 2_147_483_647n) throw Object.assign(new Error("Order total exceeds the wallet ledger limit. Pay with Paystack instead."), { statusCode: 409 });
    const reference = `GO_SHOP_WALLET_${order.id.replaceAll("-", "")}`;
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.shoppingOrder.findUnique({ where: { id: order.id } });
      if (current.paymentStatus === "paid") return current;
      const wallet = await tx.wallet.findUnique({ where: { ownerId_ownerModel: { ownerId: customer.id, ownerModel: "User" } } });
      if (!wallet || BigInt(wallet.balance) < expectedKobo) throw Object.assign(new Error("Insufficient wallet balance for this shopping order."), { statusCode: 400 });
      await tx.wallet.update({ where: { id: wallet.id }, data: { balance: { decrement: Number(expectedKobo) } } });
      await tx.walletTransaction.create({ data: { walletId: wallet.id, type: "debit", amount: Number(expectedKobo), transactionType: "payment", reference, idempotencyKey: `go_shop_wallet:${order.id}`, description: `MelaChow Go Shop payment for ${order.orderReference}.`, metadata: { source: "melachow_go_shop", shoppingOrderId: order.id, amountKobo: String(expectedKobo) } } });
      const next = await tx.shoppingOrder.update({ where: { id: order.id }, data: { paymentStatus: "paid", status: "confirmed", totalPaid: expectedKobo } });
      const components = [
        ["shopping_budget_escrow", order.authorisedShoppingBudget],
        ["service_fee_income", order.serviceFee],
        ["delivery_fee_income", order.deliveryFee],
      ];
      for (const [type, amount] of components) if (amount > 0n) {
        const ledgerReference = `${reference}:${type}`;
        await tx.shoppingTransaction.upsert({ where: { reference: ledgerReference }, create: { shoppingOrderId: order.id, transactionType: type, amount, direction: "credit", reference: ledgerReference, paymentMethod: "wallet", description: type === "shopping_budget_escrow" ? "Customer-authorised shopping budget held pending reconciliation." : `Customer ${type.replaceAll("_", " ")}.` }, update: {} });
      }
      await tx.transaction.upsert({ where: { reference }, create: { userId: order.customerId, shoppingOrderId: order.id, reference, amount: expectedKobo, type: "melachow_go_shop_payment", status: "success", provider: "wallet", metadata: { authorisedShoppingBudgetKobo: String(order.authorisedShoppingBudget), serviceFeeKobo: String(order.serviceFee), deliveryFeeKobo: String(order.deliveryFee) } }, update: {} });
      await tx.goAuditEvent.create({ data: { actorId: customer.id, actorRole: "customer", action: "shopping.payment.confirmed", entityType: "ShoppingOrder", entityId: order.id, details: { reference, amountKobo: String(expectedKobo), paymentMethod: "wallet" } } });
      return next;
    }, { isolationLevel: "Serializable" });
    return { paid: true, paymentMethod: "wallet", reference, order: toGoJson(updated) };
  }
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
      callback_url: callbackUrl || resolveGoCallbackUrl(),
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

export async function initializeShoppingApprovalTopUp({ tokenUserId, approvalId, callbackUrl = null }) {
  const customer = await customerIdentity(tokenUserId);
  const approval = await prisma.shoppingApproval.findFirst({ where: { id: String(approvalId), customerId: customer.id, customerDecision: "pending", expiryAt: { gt: new Date() } }, include: { shoppingOrder: { include: { items: true } }, item: true } });
  if (!approval?.item || approval.shoppingOrder.paymentStatus !== "paid") throw Object.assign(new Error("A current paid-order approval is required."), { statusCode: 404 });
  const proposed = approval.proposedValue && typeof approval.proposedValue === "object" ? approval.proposedValue : {};
  const proposedTotal = BigInt(String(proposed.actualTotalKobo || "0"));
  const revisedTotal = approval.shoppingOrder.items.reduce((sum, row) => sum + (row.id === approval.item.id ? proposedTotal : row.actualTotal || 0n), 0n);
  const additional = revisedTotal - approval.shoppingOrder.authorisedShoppingBudget;
  if (additional <= 0n) return null;
  if (additional > BigInt(Number.MAX_SAFE_INTEGER)) throw Object.assign(new Error("Additional authorization exceeds the payment provider limit."), { statusCode: 409 });
  const activeAttempts = await prisma.paymentAttempt.findMany({ where: { shoppingOrderId: approval.shoppingOrderId, transactionType: "melachow_go_shop_additional_budget", status: { in: ["initialized", "pending", "processing"] } }, orderBy: { createdAt: "desc" } });
  const matching = activeAttempts.find((attempt) => attempt.orderSnapshot?.approvalId === approval.id);
  if (matching && matching.expectedAmount !== additional) throw Object.assign(new Error("A different additional-payment request is already in progress."), { statusCode: 409 });
  if (matching) {
    if (matching.authorizationUrl) return { reference: matching.reference, authorizationUrl: matching.authorizationUrl, accessCode: matching.accessCode, totalKobo: String(additional) };
  }
  if (activeAttempts.some((entry) => entry.orderSnapshot?.approvalId !== approval.id)) throw Object.assign(new Error("Another Go payment is already in progress for this order."), { statusCode: 409 });
  const platformConfig = await getPlatformConfig().catch(() => ({}));
  const feeBearer = platformConfig?.paystackFeeBearer || "customer";
  const attempt = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${approval.shoppingOrderId}::uuid FOR UPDATE`;
    const fresh = await tx.shoppingApproval.findFirst({ where: { id: approval.id, customerId: customer.id, customerDecision: "pending", expiryAt: { gt: new Date() } }, include: { shoppingOrder: { include: { items: true } }, item: true } });
    if (!fresh?.item || fresh.shoppingOrder.paymentStatus !== "paid") throw Object.assign(new Error("This approval request is no longer available."), { statusCode: 409 });
    const pending = await tx.shoppingApproval.count({ where: { shoppingOrderId: fresh.shoppingOrderId, customerDecision: "pending", id: { not: fresh.id } } });
    if (pending) throw Object.assign(new Error("Resolve the other pending item approvals before authorizing additional funds."), { statusCode: 409 });
    const total = fresh.shoppingOrder.items.reduce((sum, row) => sum + (row.id === fresh.item.id ? proposedTotal : row.actualTotal || 0n), 0n);
    const exactAmount = total - fresh.shoppingOrder.authorisedShoppingBudget;
    if (exactAmount <= 0n) return null;
    if (exactAmount > BigInt(Number.MAX_SAFE_INTEGER)) throw Object.assign(new Error("Additional authorization exceeds the payment provider limit."), { statusCode: 409 });
    const concurrent = await tx.paymentAttempt.findMany({ where: { shoppingOrderId: fresh.shoppingOrderId, transactionType: "melachow_go_shop_additional_budget", status: { in: ["initialized", "pending", "processing"] } } });
    const current = concurrent.find((entry) => entry.orderSnapshot?.approvalId === fresh.id);
    if (current) {
      if (current.expectedAmount !== exactAmount) throw Object.assign(new Error("A different additional-payment request is already in progress."), { statusCode: 409 });
      return current;
    }
    if (concurrent.length) throw Object.assign(new Error("Another Go payment is already in progress for this order."), { statusCode: 409 });
    const reference = `GO_SHOP_TOPUP_${fresh.shoppingOrderId.replaceAll("-", "")}_${crypto.randomBytes(6).toString("hex")}`;
    return tx.paymentAttempt.create({ data: { reference, provider: "paystack", transactionType: "melachow_go_shop_additional_budget", paymentMethod: "paystack", shoppingOrderId: fresh.shoppingOrderId, orderCode: fresh.shoppingOrder.orderReference, userId: customer.id, status: "initialized", expectedAmount: exactAmount, expectedAmountKobo: exactAmount, orderSnapshot: { service: "SHOP", orderId: fresh.shoppingOrderId, approvalId: fresh.id, additionalBudgetKobo: String(exactAmount), feeBearer }, events: [{ type: "additional_budget_payment_initialized", at: new Date().toISOString() }] } });
  });
  if (!attempt) return null;
  if (attempt.authorizationUrl) return { reference: attempt.reference, authorizationUrl: attempt.authorizationUrl, accessCode: attempt.accessCode, totalKobo: String(attempt.expectedAmount) };
  const claim = await prisma.paymentAttempt.updateMany({ where: { reference: attempt.reference, status: "initialized", authorizationUrl: "" }, data: { status: "processing" } });
  if (!claim.count) throw Object.assign(new Error("Additional payment initialization is already in progress. Retry in a moment."), { statusCode: 409 });
  try {
    const response = await axios.post("https://api.paystack.co/transaction/initialize", { email: customer.email, amount: Number(attempt.expectedAmount), reference: attempt.reference, callback_url: callbackUrl || resolveGoCallbackUrl(), metadata: { platform: "melachow", transactionType: "melachow_go_shop_additional_budget", shoppingOrderId: approval.shoppingOrderId, approvalId: approval.id, userId: customer.id, feeBearer } }, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" }, timeout: 15000 });
    const data = response.data?.data;
    if (!data?.authorization_url || !data?.reference) throw new Error("Paystack did not return an authorization URL.");
    await prisma.paymentAttempt.update({ where: { reference: attempt.reference }, data: { status: "pending", authorizationUrl: data.authorization_url, accessCode: data.access_code || "", providerReference: data.reference, providerPayload: { authorizationUrl: data.authorization_url, accessCode: data.access_code || "" }, events: [{ type: "additional_budget_payment_provider_initialized", at: new Date().toISOString() }] } });
    return { reference: data.reference, authorizationUrl: data.authorization_url, accessCode: data.access_code || "", totalKobo: String(attempt.expectedAmount) };
  } catch (error) {
    await prisma.paymentAttempt.update({ where: { reference: attempt.reference }, data: { status: "failed", recoveryState: "review", failureReason: error.message, events: [{ type: "additional_budget_payment_initialization_failed", message: error.message, at: new Date().toISOString() }] } }).catch(() => null);
    throw Object.assign(new Error("Additional payment could not be initialized. Please retry."), { statusCode: 502 });
  }
}

async function finalizeShoppingApprovalTopUp(attempt, payData, source) {
  const snapshot = attempt.orderSnapshot && typeof attempt.orderSnapshot === "object" ? attempt.orderSnapshot : {};
  const feeBearer = payData?.metadata?.feeBearer || snapshot.feeBearer || (await getPlatformConfig().catch(() => ({})))?.paystackFeeBearer || "customer";
  const fees = payData?.fees == null ? null : Number(payData.fees);
  const paid = Number(payData?.amount);
  const expected = attempt.expectedAmount;
  const amountValid = paid === Number(expected) || (feeBearer === "customer" && fees !== null && paid === Number(expected) + fees);
  if (payData?.status !== "success" || String(payData.reference || "") !== attempt.reference || String(payData.currency || "").toUpperCase() !== "NGN" || !amountValid) {
    await prisma.paymentAttempt.update({ where: { reference: attempt.reference }, data: { status: payData?.status === "success" ? "amount_mismatch" : "failed", recoveryState: payData?.status === "success" ? "review" : "failed", paidAmount: BigInt(Number.isSafeInteger(paid) ? paid : 0), paidAmountKobo: BigInt(Number.isSafeInteger(paid) ? paid : 0), currency: String(payData?.currency || ""), providerStatus: String(payData?.status || ""), failureReason: !amountValid ? "Provider amount mismatch" : "Payment not successful", events: [{ type: "additional_budget_payment_rejected", source, at: new Date().toISOString(), amount: paid }] } });
    throw Object.assign(new Error("Additional payment could not be confirmed. If you were charged, contact support with the payment reference."), { statusCode: 409 });
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${attempt.shoppingOrderId}::uuid FOR UPDATE`;
    const current = await tx.shoppingOrder.findUnique({ where: { id: attempt.shoppingOrderId }, include: { items: true } });
    const freshAttempt = await tx.paymentAttempt.findUnique({ where: { reference: attempt.reference }, select: { status: true, events: true } });
    if (freshAttempt?.status === "success") return current;
    const approvalId = String(snapshot.approvalId || "");
    const approval = await tx.shoppingApproval.findFirst({ where: { id: approvalId, shoppingOrderId: current.id, customerDecision: "pending" }, include: { item: true } });
    if (!approval?.item) throw Object.assign(new Error("The approved price change is no longer available; the payment requires Finance review."), { statusCode: 409 });
    const proposed = approval.proposedValue && typeof approval.proposedValue === "object" ? approval.proposedValue : {};
    const actualTotal = BigInt(String(proposed.actualTotalKobo || "0"));
    const revisedTotal = current.items.reduce((sum, item) => sum + (item.id === approval.item.id ? actualTotal : item.actualTotal || 0n), 0n);
    const remaining = revisedTotal > current.authorisedShoppingBudget ? revisedTotal - current.authorisedShoppingBudget : 0n;
    if (expected < remaining) throw Object.assign(new Error("The payment no longer covers the approved shopping change."), { statusCode: 409 });
    const float = current.assignedAgentId
      ? await tx.shoppingFloat.findFirst({ where: { shoppingOrderId: current.id, agentProfile: { adminId: current.assignedAgentId }, status: "allocated" } })
      : null;
    const extra = expected;
    const pendingApprovalCount = await tx.shoppingApproval.count({ where: { shoppingOrderId: current.id, customerDecision: "pending", id: { not: approval.id } } });
    const updatedOrder = await tx.shoppingOrder.update({ where: { id: current.id }, data: { authorisedShoppingBudget: { increment: extra }, totalPaid: { increment: extra }, status: pendingApprovalCount ? "awaiting_customer_approval" : "shopping" } });
    await tx.shoppingOrderItem.update({ where: { id: approval.item.id }, data: { itemName: String(proposed.itemName || approval.item.itemName), availabilityStatus: proposed.availabilityStatus || approval.item.availabilityStatus, actualUnitPrice: BigInt(String(proposed.actualUnitPriceKobo || "0")), purchasedQuantity: Number(proposed.purchasedQuantity || 0), actualTotal } });
    await tx.shoppingApproval.update({ where: { id: approval.id }, data: { customerDecision: "approved", respondedAt: new Date() } });
    if (float) {
      await tx.shoppingFloat.update({ where: { id: float.id }, data: { amountAllocated: { increment: extra } } });
      await tx.shoppingTransaction.upsert({ where: { reference: `${attempt.reference}:float` }, create: { shoppingOrderId: current.id, agentId: current.assignedAgentId, transactionType: "float_top_up_allocation", amount: extra, direction: "debit", reference: `${attempt.reference}:float`, paymentMethod: "shopping_float", description: "Additional customer-authorized funds allocated to the assigned Agent." }, update: {} });
    }
    await tx.shoppingTransaction.upsert({ where: { reference: `${attempt.reference}:budget` }, create: { shoppingOrderId: current.id, agentId: current.assignedAgentId, transactionType: "shopping_budget_top_up", amount: extra, direction: "credit", reference: `${attempt.reference}:budget`, paymentMethod: "paystack", description: "Customer-approved additional shopping authorization." }, update: {} });
    await tx.transaction.upsert({ where: { reference: attempt.reference }, create: { userId: current.customerId, shoppingOrderId: current.id, reference: attempt.reference, amount: extra, type: "melachow_go_shop_budget_topup", status: "success", provider: "paystack", metadata: { approvalId, source } }, update: {} });
    const attemptEvents = Array.isArray(freshAttempt?.events) ? freshAttempt.events : [];
    await tx.paymentAttempt.update({ where: { reference: attempt.reference }, data: { status: "success", recoveryState: "recovered", paidAmount: BigInt(paid), paidAmountKobo: BigInt(paid), currency: "NGN", providerStatus: "success", verifiedAt: new Date(), completedAt: new Date(), providerPayload: { reference: attempt.reference, status: "success", amount: paid, currency: "NGN", source }, events: [...attemptEvents, { type: "additional_budget_payment_verified", source, at: new Date().toISOString() }] } });
    await tx.goAuditEvent.create({ data: { actorId: current.customerId, actorRole: "customer", action: "shopping.budget.top_up_paid", entityType: "ShoppingOrder", entityId: current.id, details: { approvalId, reference: attempt.reference, additionalBudgetKobo: String(extra), revisedItemTotalKobo: String(actualTotal) } } });
    return updatedOrder;
  }, { isolationLevel: "Serializable" });
}

async function finalizeShoppingPayment(reference, payData, source = "customer_verify") {
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference }, include: { shoppingOrder: true } });
  if (!attempt?.shoppingOrder) return null;
  if (attempt.transactionType === "melachow_go_shop_additional_budget") return finalizeShoppingApprovalTopUp(attempt, payData, source);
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
  let newlyConfirmed = false;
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
    await syncPendingSourceCreditsForOrder(tx, order.id);
    newlyConfirmed = true;
    return updated;
  }).then((confirmedOrder) => {
    if (newlyConfirmed && confirmedOrder?.customerId) {
      notifyCustomerGoOrderStatus({
        customerId: confirmedOrder.customerId,
        orderId: confirmedOrder.id,
        orderReference: confirmedOrder.orderReference,
        service: "SHOP",
        status: "confirmed",
      });
    }
    // Non-blocking broadcast to all active agents in this branch when dispatchMode is broadcast
    if (confirmedOrder?.branchId) {
      setImmediate(async () => {
        try {
          const branch = await prisma.shoppingBranch.findUnique({
            where: { id: confirmedOrder.branchId },
            include: { agents: { where: { accountStatus: "active", admin: { isActive: true } }, select: { adminId: true } } },
          });
          if (!branch || branch.coverage?.dispatchMode === "manual") return;
          const totalNaira = `₦${Math.round(Number(confirmedOrder.authorisedShoppingBudget || 0) / 100).toLocaleString("en-NG")}`;
          for (const ag of branch.agents || []) {
            if (!ag.adminId) continue;
            await sendNotification(
              ag.adminId,
              "general",
              {
                title: `New Go Shop Order · ${branch.name}`,
                body: `Order ${confirmedOrder.orderReference} (${totalNaira} budget) is ready in your branch pool. Claim it in Go Agent Workspace.`,
                url: "/admin/go/agent?tab=pool",
                orderId: confirmedOrder.id,
              },
              "admin"
            ).catch(() => null);
          }
        } catch (err) {
          console.warn("[GoBroadcast] Could not notify branch agents:", err?.message);
        }
      });
    }
    return confirmedOrder;
  });
}

export async function verifyShoppingPayment({ tokenUserId, reference }) {
  const customer = await customerIdentity(tokenUserId);
  const attempt = await prisma.paymentAttempt.findUnique({ where: { reference: String(reference) }, include: { shoppingOrder: true } });
  if (!attempt?.shoppingOrder) return null;
  if (attempt.shoppingOrder.customerId !== customer.id) throw Object.assign(new Error("You cannot verify another customer's payment."), { statusCode: 403 });
  if (attempt.shoppingOrder.paymentStatus === "paid" && attempt.transactionType !== "melachow_go_shop_additional_budget") return attempt.shoppingOrder;
  const response = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000 });
  return finalizeShoppingPayment(String(reference), response.data?.data, "customer_verify");
}

export async function adminReconcileShoppingPayment(orderId) {
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  if (order.paymentStatus === "paid") return { alreadyPaid: true, order };
  const attempts = await prisma.paymentAttempt.findMany({
    where: { shoppingOrderId: order.id, provider: "paystack" },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  if (!attempts.length) {
    throw Object.assign(new Error("No Paystack payment attempt exists for this order."), { statusCode: 404 });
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
        const updated = await finalizeShoppingPayment(attempt.reference, payData, "admin_reconcile");
        return { alreadyPaid: false, reference: attempt.reference, order: updated };
      }
    } catch (err) {
      lastStatus = err?.response?.data?.message || err?.message || lastStatus;
    }
  }
  throw Object.assign(
    new Error(`Paystack has not confirmed payment for this order yet (latest status: ${lastStatus}).`),
    { statusCode: 409 }
  );
}

export async function processShoppingPaymentWebhook(payData) {
  const reference = String(payData?.reference || "");
  const attempt = reference ? await prisma.paymentAttempt.findUnique({ where: { reference }, select: { shoppingOrderId: true } }) : null;
  if (!attempt?.shoppingOrderId) return false;
  await finalizeShoppingPayment(reference, payData, "paystack_webhook");
  return true;
}

export async function getCustomerShoppingOrders(tokenUserId) {
  await ensureGoFulfillmentSchema();
  const customer = await customerIdentity(tokenUserId);
  return prisma.shoppingOrder.findMany({
    where: { customerId: customer.id, status: { not: "pending_payment" } },
    include: { items: true, branch: { select: { name: true } }, approvals: { where: { customerDecision: "pending" } } },
    orderBy: { createdAt: "desc" },
  });
}

export async function getCustomerShoppingOrder(tokenUserId, orderId) {
  await ensureGoFulfillmentSchema();
  const customer = await customerIdentity(tokenUserId);
  const order = await prisma.shoppingOrder.findFirst({ where: { id: String(orderId), customerId: customer.id }, include: { items: true, branch: { select: { name: true } }, approvals: true, logistics: { select: { dispatchStatus: true, externalStatus: true } } } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  return order;
}
