/**
 * Centralized MelaChow Backend Product Analytics Event Taxonomy & Sanitizers
 *
 * Backend is the authoritative source of truth for:
 * - Confirmed payments (Paystack verified, wallet debited, split payments, refunds)
 * - Order creation & full order lifecycle transitions
 * - Account signup completion
 * - Vendor operational transitions
 */

export const ANALYTICS_EVENTS = Object.freeze({
  // Auth
  SIGNUP_COMPLETED: "signup_completed",

  // Payments (Authoritative)
  PAYMENT_INITIATED: "payment_initiated",
  PAYMENT_VERIFIED: "payment_verified",
  PAYMENT_FAILED: "payment_failed",
  WALLET_PAYMENT_USED: "wallet_payment_used",
  PARTIAL_WALLET_PAYMENT_USED: "partial_wallet_payment_used",
  PAYMENT_REFUNDED: "payment_refunded",

  // Order Lifecycle (Authoritative)
  ORDER_CREATED: "order_created",
  ORDER_PAYMENT_CONFIRMED: "order_payment_confirmed",
  ORDER_ACCEPTED: "order_accepted",
  ORDER_PREPARATION_STARTED: "order_preparation_started",
  ORDER_READY_FOR_PICKUP: "order_ready_for_pickup",
  ORDER_PICKED_UP: "order_picked_up",
  ORDER_DELIVERED: "order_delivered",
  ORDER_CANCELLED: "order_cancelled",
  ORDER_REFUNDED: "order_refunded",

  // Vendor Operations (Scoped)
  VENDOR_ORDER_ACCEPTED: "vendor_order_accepted",
  VENDOR_ORDER_MARKED_PREPARING: "vendor_order_marked_preparing",
  VENDOR_ORDER_MARKED_READY: "vendor_order_marked_ready",
  VENDOR_ORDER_CANCELLED: "vendor_order_cancelled",
});

// Strict PII / Secret key blocklist
const FORBIDDEN_KEY_PATTERN =
  /^(email|e_mail|phone|phone_?number|mobile|address_?line|street|street_?address|formatted_?address|coordinates|lat|lng|latitude|longitude|password|passcode|pin|otp|cvv|cvc|card_?number|pan|bank_?account|account_?number|bvn|nin|token|access_?token|refresh_?token|secret|authorization|cookie|full_?name|first_?name|last_?name|firstname|lastname|customer_?name|customer_?phone|customer_?email|rider_?phone)$/i;

export function toNaira(amount, { inKobo = false } = {}) {
  if (amount === null || amount === undefined || amount === "") return undefined;
  const num = Number(amount);
  if (!Number.isFinite(num)) return undefined;
  const naira = inKobo ? num / 100 : num;
  return Number(naira.toFixed(2));
}

export function resolveCanonicalUserId(entity) {
  if (!entity) return null;
  if (typeof entity === "string") {
    const trimmed = entity.trim();
    return trimmed && !trimmed.includes("@") ? trimmed : null;
  }
  if (typeof entity === "object") {
    // Prefer legacyMongoId when present because JWT & frontend user._id use legacyMongoId || id
    const candidate =
      entity.user?.legacyMongoId ||
      entity.legacyMongoId ||
      entity.userId?._id ||
      entity.userId?.id ||
      entity.userId ||
      entity._id ||
      entity.id;
    if (!candidate) return null;
    const str = String(candidate).trim();
    return str && !str.includes("@") ? str : null;
  }
  return null;
}

export function extractCoarseDeliveryArea(deliveryAddress) {
  if (!deliveryAddress || typeof deliveryAddress !== "object") return {};
  return sanitizeProperties({
    delivery_city: deliveryAddress.city || deliveryAddress.cityName,
    delivery_state: deliveryAddress.state || deliveryAddress.stateName,
  });
}

export function resolveOrderRestaurantIds(order) {
  if (!order || typeof order !== "object") return [];
  const ids = new Set();
  const push = (val) => {
    if (!val) return;
    if (typeof val === "object") {
      const id = val.legacyMongoId || val._id || val.id;
      if (id) ids.add(String(id));
      return;
    }
    ids.add(String(val));
  };

  for (const item of order.items || []) {
    push(item?.restaurant?.legacyMongoId || item?.restaurantId || item?.vendorId);
  }
  for (const vo of order.vendorOrders || []) {
    push(vo?.restaurant?.legacyMongoId || vo?.restaurantId);
  }
  if (order.restaurantId) push(order.restaurantId);
  if (order.vendorId) push(order.vendorId);

  return Array.from(ids).filter(Boolean);
}

export function resolvePaymentMethod({
  paymentMethod,
  paymentReference,
  useWallet = false,
  walletAmount = 0,
  paystackAmount = 0,
  total = 0,
} = {}) {
  if (paymentMethod) return String(paymentMethod);
  const walletNum = Number(walletAmount || 0);
  const paystackNum = Number(paystackAmount || 0);
  const totalNum = Number(total || 0);

  if (walletNum > 0 && paystackNum > 0) return "wallet_paystack_split";
  if (walletNum > 0 && (paystackNum <= 0 || walletNum >= totalNum)) return "wallet";
  if (String(paymentReference || "").startsWith("WALLET_")) return "wallet";
  if (useWallet && paystackNum <= 0) return "wallet";
  return "paystack";
}

export function sanitizeProperties(rawProps = {}) {
  if (!rawProps || typeof rawProps !== "object") return {};
  const clean = {};

  for (const [key, value] of Object.entries(rawProps)) {
    if (value === undefined || value === null) continue;
    if (FORBIDDEN_KEY_PATTERN.test(key)) continue;

    if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      clean[key] = value;
      continue;
    }

    if (typeof value === "boolean") {
      clean[key] = value;
      continue;
    }

    if (value instanceof Date) {
      if (!Number.isNaN(value.getTime())) {
        clean[key] = value.toISOString();
      }
      continue;
    }

    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) continue;
      clean[key] = trimmed.length > 500 ? trimmed.slice(0, 500) : trimmed;
      continue;
    }

    if (Array.isArray(value)) {
      const sanitizedArray = value
        .slice(0, 25)
        .filter((item) => ["string", "number", "boolean"].includes(typeof item))
        .map((item) => (typeof item === "string" ? item.trim().slice(0, 120) : item));
      if (sanitizedArray.length > 0) {
        clean[key] = sanitizedArray;
      }
      continue;
    }

    if (typeof value === "object") {
      const nested = sanitizeProperties(value);
      if (Object.keys(nested).length > 0) {
        clean[key] = nested;
      }
    }
  }

  return clean;
}
