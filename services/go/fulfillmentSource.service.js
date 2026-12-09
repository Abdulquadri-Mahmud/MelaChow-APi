import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { ensureGoFulfillmentSchema } from "./goSchemaEnsure.js";
import { createTransferRecipient } from "../paystackTransfer.service.js";
import { calculateGoDeliveryMarginKobo } from "./samkaSettlement.js";
import { initiateManualMarketerPayout, verifyMarketerPayout } from "./marketerAutoPayout.service.js";

const VALID_SOURCE_TYPES = new Set(["market", "marketer", "warehouse", "supermarket"]);
const VALID_STORE_CATEGORIES = new Set(["local_market", "groceries", "supermarket", "pharmacy", "gadgets", "warehouse"]);
const VALID_FULFILLMENT_MODES = new Set(["ops_marketer", "stationed_agent", "mobile_agent", "warehouse"]);
const VALID_SCHEDULE_TYPES = new Set(["daily", "weekly", "interval"]);
const PAYABLE_SOURCE_TYPES = new Set(["marketer", "supermarket"]);

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Evaluates live Open/Closed status in Nigeria time (Africa/Lagos, UTC+1)
 * supporting daily, weekly (specific weekdays), and periodic interval schedules
 * (e.g., Saapade Market: 1 day on, 1 day off -> intervalDays = 2 from anchorDate).
 */
export function evaluateStoreOpenStatus(source) {
  const openTime = HHMM_REGEX.test(String(source?.openTime || "")) ? String(source.openTime) : "08:00";
  const closeTime = HHMM_REGEX.test(String(source?.closeTime || "")) ? String(source.closeTime) : "19:00";
  const scheduleType = VALID_SCHEDULE_TYPES.has(String(source?.scheduleType || "daily"))
    ? String(source.scheduleType || "daily")
    : "daily";
  const openDays = Array.isArray(source?.openDays)
    ? source.openDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [0, 1, 2, 3, 4, 5, 6];
  const openDaysSet = new Set(openDays.length > 0 ? openDays : [0, 1, 2, 3, 4, 5, 6]);
  const intervalDays = Math.max(2, Math.min(30, Number(source?.intervalDays) || 2));
  const anchorStr = DATE_YMD_REGEX.test(String(source?.scheduleAnchorDate || ""))
    ? String(source.scheduleAnchorDate)
    : "2026-01-01";

  const format12h = (hhmm) => {
    const [hStr, mStr] = hhmm.split(":");
    let h = Number(hStr);
    const m = Number(mStr);
    const suffix = h >= 12 ? "pm" : "am";
    h = h % 12 || 12;
    return `${h}:${String(m).padStart(2, "0")}${suffix}`;
  };

  if (source?.isManuallyClosed) {
    return {
      isOpen: false,
      statusLabel: "Closed",
      nextOpenText: `Temporarily closed · Opens at ${format12h(openTime)}`,
      openTime,
      closeTime,
      scheduleType,
    };
  }

  // Africa/Lagos is permanently UTC+1 (no DST)
  const lagosNow = new Date(Date.now() + 60 * 60_000);
  const todayUtcMs = Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate());
  const nowMinutes = lagosNow.getUTCHours() * 60 + lagosNow.getUTCMinutes();
  const [oh, om] = openTime.split(":").map(Number);
  const [ch, cm] = closeTime.split(":").map(Number);
  const openMinutes = oh * 60 + om;
  const closeMinutes = ch * 60 + cm;

  const [ay, am, ad] = anchorStr.split("-").map(Number);
  const anchorUtcMs = Date.UTC(ay, am - 1, ad);
  const DAY_MS = 24 * 60 * 60_000;

  const isDayScheduledOpen = (dayUtcMs) => {
    if (scheduleType === "daily") return true;
    if (scheduleType === "weekly") {
      return openDaysSet.has(new Date(dayUtcMs).getUTCDay());
    }
    if (scheduleType === "interval") {
      const diffDays = Math.round((dayUtcMs - anchorUtcMs) / DAY_MS);
      const mod = ((diffDays % intervalDays) + intervalDays) % intervalDays;
      return mod === 0;
    }
    return true;
  };

  const todayScheduled = isDayScheduledOpen(todayUtcMs);
  const withinHours = openMinutes <= closeMinutes
    ? nowMinutes >= openMinutes && nowMinutes < closeMinutes
    : nowMinutes >= openMinutes || nowMinutes < closeMinutes;

  const isOpen = todayScheduled && withinHours;

  let nextOpenText = `Open until ${format12h(closeTime)}`;
  if (!isOpen) {
    if (todayScheduled && nowMinutes < openMinutes) {
      nextOpenText = `Opens today at ${format12h(openTime)}`;
    } else {
      let foundOffset = 1;
      for (let offset = 1; offset <= 31; offset++) {
        if (isDayScheduledOpen(todayUtcMs + offset * DAY_MS)) {
          foundOffset = offset;
          break;
        }
      }
      if (foundOffset === 1) {
        nextOpenText = `Opens tomorrow at ${format12h(openTime)}`;
      } else {
        const nextDate = new Date(todayUtcMs + foundOffset * DAY_MS);
        const dayLabel = `${SHORT_DAYS[nextDate.getUTCDay()]}, ${SHORT_MONTHS[nextDate.getUTCMonth()]} ${nextDate.getUTCDate()}`;
        nextOpenText = `Opens ${dayLabel} at ${format12h(openTime)}`;
      }
    }
  }

  return {
    isOpen,
    statusLabel: isOpen ? "Open" : "Closed",
    nextOpenText,
    openTime,
    closeTime,
    scheduleType,
  };
}

const resolveAdminId = async (identity) => {
  const id = String(identity?.id || identity?._id || "");
  if (!id) return null;
  const admin = await prisma.admin.findUnique({ where: { id }, select: { id: true } }).catch(() => null);
  return admin?.id || null;
};

const cleanPhone = (value) => String(value || "").trim().slice(0, 32);

export async function listFulfillmentSources({ branchId = null, sourceType = null, includeInactive = true } = {}) {
  await ensureGoFulfillmentSchema();
  const where = {
    ...(branchId ? { branchId: String(branchId) } : {}),
    ...(sourceType && VALID_SOURCE_TYPES.has(String(sourceType)) ? { sourceType: String(sourceType) } : {}),
    ...(!includeInactive ? { isActive: true } : {}),
  };
  return prisma.goFulfillmentSource.findMany({
    where,
    include: {
      branch: { select: { id: true, name: true, address: true } },
      parentSource: { select: { id: true, name: true, sourceType: true } },
      _count: { select: { branchProducts: true, pickupOrders: true, childSources: true } },
    },
    orderBy: [{ isActive: "desc" }, { sourceType: "asc" }, { name: "asc" }],
  });
}

export async function saveFulfillmentSource(identity, sourceId, body = {}) {
  await ensureGoFulfillmentSchema();
  const actorId = await resolveAdminId(identity);
  const existing = sourceId
    ? await prisma.goFulfillmentSource.findUnique({ where: { id: String(sourceId) } })
    : null;
  if (sourceId && !existing) {
    throw Object.assign(new Error("Fulfillment source was not found."), { statusCode: 404 });
  }

  const branchId = String(body.branchId || existing?.branchId || "").trim();
  if (!branchId) throw Object.assign(new Error("Select a branch for this marketer or warehouse."), { statusCode: 400 });
  const branch = await prisma.shoppingBranch.findUnique({ where: { id: branchId }, select: { id: true, latitude: true, longitude: true } });
  if (!branch) throw Object.assign(new Error("Selected branch does not exist."), { statusCode: 404 });

  const name = String(body.name ?? existing?.name ?? "").trim().slice(0, 160);
  if (!name) throw Object.assign(new Error("Name is required."), { statusCode: 400 });

  const sourceType = String(body.sourceType ?? existing?.sourceType ?? "marketer").trim().toLowerCase();
  if (!VALID_SOURCE_TYPES.has(sourceType)) {
    throw Object.assign(new Error("Source type must be market, marketer, warehouse, or supermarket."), { statusCode: 400 });
  }

  const defaultFulfillmentMode = String(
    body.defaultFulfillmentMode ??
      existing?.defaultFulfillmentMode ??
      (sourceType === "warehouse" ? "warehouse" : sourceType === "market" ? "stationed_agent" : "ops_marketer")
  ).trim();
  if (!VALID_FULFILLMENT_MODES.has(defaultFulfillmentMode)) {
    throw Object.assign(new Error("Invalid default fulfillment mode."), { statusCode: 400 });
  }

  const latRaw = body.latitude !== undefined && body.latitude !== "" && body.latitude !== null ? Number(body.latitude) : existing?.latitude ?? null;
  const lngRaw = body.longitude !== undefined && body.longitude !== "" && body.longitude !== null ? Number(body.longitude) : existing?.longitude ?? null;
  if ((latRaw !== null && (!Number.isFinite(latRaw) || latRaw < -90 || latRaw > 90)) || (lngRaw !== null && (!Number.isFinite(lngRaw) || lngRaw < -180 || lngRaw > 180))) {
    throw Object.assign(new Error("Latitude and longitude must be valid GPS coordinates."), { statusCode: 400 });
  }

  const storeCategoryRaw = String(
    body.storeCategory ?? existing?.storeCategory ?? (sourceType === "warehouse" ? "warehouse" : sourceType === "supermarket" ? "supermarket" : "local_market")
  ).trim().toLowerCase();
  const storeCategory = VALID_STORE_CATEGORIES.has(storeCategoryRaw) ? storeCategoryRaw : "local_market";
  const openTime = HHMM_REGEX.test(String(body.openTime ?? existing?.openTime ?? "08:00"))
    ? String(body.openTime ?? existing?.openTime ?? "08:00")
    : "08:00";
  const closeTime = HHMM_REGEX.test(String(body.closeTime ?? existing?.closeTime ?? "19:00"))
    ? String(body.closeTime ?? existing?.closeTime ?? "19:00")
    : "19:00";

  const scheduleTypeRaw = String(body.scheduleType ?? existing?.scheduleType ?? "daily").trim().toLowerCase();
  const scheduleType = VALID_SCHEDULE_TYPES.has(scheduleTypeRaw) ? scheduleTypeRaw : "daily";
  const rawOpenDays = body.openDays !== undefined ? body.openDays : existing?.openDays;
  const openDays = Array.isArray(rawOpenDays)
    ? [...new Set(rawOpenDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
    : [0, 1, 2, 3, 4, 5, 6];
  const intervalDays = Math.max(2, Math.min(30, Number(body.intervalDays ?? existing?.intervalDays ?? 2) || 2));
  const rawAnchor = String(body.scheduleAnchorDate ?? existing?.scheduleAnchorDate ?? "").trim();
  const scheduleAnchorDate = DATE_YMD_REGEX.test(rawAnchor)
    ? rawAnchor
    : scheduleType === "interval"
      ? new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 10)
      : "";

  let parentSourceId = body.parentSourceId !== undefined
    ? (body.parentSourceId ? String(body.parentSourceId).trim() : null)
    : (existing?.parentSourceId ?? null);
  if (sourceType !== "marketer") {
    parentSourceId = null;
  } else if (parentSourceId) {
    if (existing && parentSourceId === existing.id) {
      throw Object.assign(new Error("A seller cannot be its own parent market."), { statusCode: 400 });
    }
    const parent = await prisma.goFulfillmentSource.findFirst({
      where: { id: parentSourceId, branchId },
      select: { id: true, sourceType: true },
    });
    if (!parent) {
      throw Object.assign(new Error("Selected parent local market was not found in this branch."), { statusCode: 404 });
    }
  }

  const bankName = String(body.bankName ?? existing?.bankName ?? "").trim().slice(0, 120);
  const bankAccountNumber = String(body.bankAccountNumber ?? existing?.bankAccountNumber ?? "").trim().slice(0, 32);
  const bankAccountName = String(body.bankAccountName ?? existing?.bankAccountName ?? "").trim().slice(0, 160);
  const bankCode = String(body.bankCode ?? existing?.bankCode ?? "").trim().slice(0, 24);
  const autoPayoutEnabled = body.autoPayoutEnabled !== undefined
    ? Boolean(body.autoPayoutEnabled)
    : existing?.autoPayoutEnabled !== undefined
      ? Boolean(existing.autoPayoutEnabled)
      : PAYABLE_SOURCE_TYPES.has(sourceType);

  let paystackRecipientCode = String(existing?.paystackRecipientCode || "").trim();
  const bankChanged =
    !existing ||
    bankAccountNumber !== String(existing.bankAccountNumber || "").trim() ||
    bankCode !== String(existing.bankCode || "").trim() ||
    bankAccountName !== String(existing.bankAccountName || "").trim();

  if (PAYABLE_SOURCE_TYPES.has(sourceType) && bankAccountNumber.length >= 10 && bankCode && bankAccountName) {
    if (!paystackRecipientCode || bankChanged) {
      try {
        paystackRecipientCode = await createTransferRecipient({
          name: bankAccountName,
          accountNumber: bankAccountNumber,
          bankCode,
        });
      } catch (recErr) {
        console.warn("[GoFulfillmentSource] Could not pre-register Paystack transfer recipient:", recErr?.response?.data?.message || recErr?.message);
        if (bankChanged) paystackRecipientCode = "";
      }
    }
  } else if (!PAYABLE_SOURCE_TYPES.has(sourceType) || !bankAccountNumber || !bankCode) {
    paystackRecipientCode = "";
  }

  const data = {
    branchId,
    name,
    sourceType,
    storeCategory,
    coverImage: String(body.coverImage ?? existing?.coverImage ?? "").trim().slice(0, 2000),
    logoImage: String(body.logoImage ?? existing?.logoImage ?? "").trim().slice(0, 2000),
    openTime,
    closeTime,
    scheduleType,
    openDays: openDays.length > 0 ? openDays : [0, 1, 2, 3, 4, 5, 6],
    intervalDays,
    scheduleAnchorDate,
    parentSourceId,
    prepTimeLabel: String(body.prepTimeLabel ?? existing?.prepTimeLabel ?? "25 - 35 min").trim().slice(0, 60) || "25 - 35 min",
    isManuallyClosed: body.isManuallyClosed !== undefined ? Boolean(body.isManuallyClosed) : Boolean(existing?.isManuallyClosed),
    contactName: String(body.contactName ?? existing?.contactName ?? "").trim().slice(0, 140),
    phone: cleanPhone(body.phone ?? existing?.phone ?? ""),
    whatsappPhone: cleanPhone(body.whatsappPhone ?? body.phone ?? existing?.whatsappPhone ?? ""),
    address: String(body.address ?? existing?.address ?? "").trim().slice(0, 400),
    latitude: latRaw,
    longitude: lngRaw,
    bankName,
    bankAccountNumber,
    bankAccountName,
    bankCode,
    paystackRecipientCode,
    autoPayoutEnabled: PAYABLE_SOURCE_TYPES.has(sourceType) ? autoPayoutEnabled : false,
    defaultFulfillmentMode,
    isActive: body.isActive !== undefined ? Boolean(body.isActive) : (existing?.isActive ?? true),
    notes: String(body.notes ?? existing?.notes ?? "").trim().slice(0, 1000),
  };

  const saved = existing
    ? await prisma.goFulfillmentSource.update({
        where: { id: existing.id },
        data,
        include: { branch: { select: { id: true, name: true } }, _count: { select: { branchProducts: true, pickupOrders: true } } },
      })
    : await prisma.goFulfillmentSource.create({
        data,
        include: { branch: { select: { id: true, name: true } }, _count: { select: { branchProducts: true, pickupOrders: true } } },
      });

  await prisma.goAuditEvent.create({
    data: {
      actorId,
      actorRole: String(identity?.role || "admin"),
      action: existing ? "go.fulfillment_source.updated" : "go.fulfillment_source.created",
      entityType: "GoFulfillmentSource",
      entityId: saved.id,
      details: { branchId, name, sourceType, defaultFulfillmentMode },
    },
  }).catch(() => null);

  return saved;
}

/**
 * 1-click warehouse migration / bulk product source reassignment.
 */
export async function bulkAssignProductsToSource(identity, { branchId, fulfillmentSourceId = null, productIds = [], fromSourceId = null } = {}) {
  await ensureGoFulfillmentSchema();
  const actorId = await resolveAdminId(identity);
  if (!branchId) throw Object.assign(new Error("branchId is required."), { statusCode: 400 });

  let targetSource = null;
  if (fulfillmentSourceId) {
    targetSource = await prisma.goFulfillmentSource.findFirst({
      where: { id: String(fulfillmentSourceId), branchId: String(branchId) },
    });
    if (!targetSource) throw Object.assign(new Error("Target marketer/warehouse was not found in this branch."), { statusCode: 404 });
  }

  const where = { branchId: String(branchId) };
  if (Array.isArray(productIds) && productIds.length > 0) {
    where.productId = { in: productIds.map(String) };
  } else if (fromSourceId) {
    where.fulfillmentSourceId = String(fromSourceId);
  } else {
    throw Object.assign(new Error("Select at least one product or specify a source to migrate from."), { statusCode: 400 });
  }

  const result = await prisma.branchProduct.updateMany({
    where,
    data: { fulfillmentSourceId: targetSource ? targetSource.id : null },
  });

  await prisma.goAuditEvent.create({
    data: {
      actorId,
      actorRole: String(identity?.role || "admin"),
      action: "go.fulfillment_source.bulk_reassign_products",
      entityType: "GoFulfillmentSource",
      entityId: targetSource?.id || String(branchId),
      details: {
        branchId,
        targetSourceId: targetSource?.id || null,
        targetSourceName: targetSource?.name || "Unassigned",
        fromSourceId: fromSourceId || null,
        updatedCount: result.count,
      },
    },
  }).catch(() => null);

  return { updatedCount: result.count, targetSource };
}

export async function listSourceLedger(sourceId, limit = 60) {
  await ensureGoFulfillmentSchema();
  const source = await prisma.goFulfillmentSource.findUnique({
    where: { id: String(sourceId) },
    include: { branch: { select: { id: true, name: true } } },
  });
  if (!source) throw Object.assign(new Error("Fulfillment source not found."), { statusCode: 404 });
  const entries = await prisma.goSourceLedgerEntry.findMany({
    where: { sourceId: source.id },
    include: { shoppingOrder: { select: { id: true, orderReference: true, status: true, createdAt: true } } },
    orderBy: { createdAt: "desc" },
    take: Math.min(200, Math.max(1, Number(limit) || 60)),
  });
  return { source, entries };
}

export async function listAllSourceLedger({ branchId = null, days = 90, page = 1, limit = 50, search = "" } = {}) {
  await ensureGoFulfillmentSchema();
  const windowDays = Math.min(365, Math.max(1, Number(days) || 90));
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const requestedPage = Math.max(1, Number.parseInt(page, 10) || 1);
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60_000);
  const sources = await prisma.goFulfillmentSource.findMany({
    where: branchId ? { branchId: String(branchId) } : {},
    select: { id: true, name: true },
  });
  const sourceIds = sources.map((source) => source.id);
  if (sourceIds.length === 0) return { entries: [], total: 0, page: 1, pageSize };

  const query = String(search || "").trim();
  const matchingSourceIds = query
    ? sources.filter((source) => source.name.toLowerCase().includes(query.toLowerCase())).map((source) => source.id)
    : [];
  const where = {
    sourceId: { in: sourceIds },
    createdAt: { gte: since },
    ...(query
      ? {
          OR: [
            { entryType: { contains: query, mode: "insensitive" } },
            { status: { contains: query, mode: "insensitive" } },
            { reference: { contains: query, mode: "insensitive" } },
            { notes: { contains: query, mode: "insensitive" } },
            { shoppingOrder: { is: { orderReference: { contains: query, mode: "insensitive" } } } },
            ...(matchingSourceIds.length > 0 ? [{ sourceId: { in: matchingSourceIds } }] : []),
          ],
        }
      : {}),
  };
  const total = await prisma.goSourceLedgerEntry.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(requestedPage, pageCount);
  const entries = await prisma.goSourceLedgerEntry.findMany({
    where,
    include: {
      source: {
        select: {
          id: true,
          name: true,
          sourceType: true,
          contactName: true,
          bankName: true,
          bankAccountNumber: true,
          bankAccountName: true,
          bankCode: true,
          pendingBalanceKobo: true,
          availableBalanceKobo: true,
          totalPaidOutKobo: true,
          autoPayoutEnabled: true,
          branch: { select: { id: true, name: true } },
        },
      },
      shoppingOrder: { select: { id: true, orderReference: true, status: true, createdAt: true } },
    },
    orderBy: { createdAt: "desc" },
    skip: (currentPage - 1) * pageSize,
    take: pageSize,
  });
  return { entries, total, page: currentPage, pageSize };
}

export async function initiateSourcePayout(identity, sourceId, { amountKobo = null, notes = "" } = {}) {
  const actorId = await resolveAdminId(identity);
  return initiateManualMarketerPayout(sourceId, { amountKobo, notes, actorId });
}

export async function verifySourcePayout(sourceId, entryId) {
  return verifyMarketerPayout(sourceId, entryId);
}

/**
 * Computes per-source kobo totals for an order's items.
 * Uses actualTotal when recorded, otherwise estimatedUnitPrice * requestedQuantity.
 */
function computeSourceTotalsForItems(items = [], fallbackPickupSourceId = null, fallbackPickupSourceType = null) {
  const totals = new Map();
  for (const item of items) {
    const snap = item.productSnapshot && typeof item.productSnapshot === "object" ? item.productSnapshot : {};
    if (snap.customerRejected === true) continue;
    if (item.availabilityStatus === "unavailable" && Number(item.purchasedQuantity ?? 0) === 0) continue;

    const sourceId = snap.fulfillmentSourceId || fallbackPickupSourceId || null;
    const sourceType = snap.fulfillmentSourceType || fallbackPickupSourceType || null;
    if (!sourceId) continue;
    if (sourceType && !PAYABLE_SOURCE_TYPES.has(String(sourceType))) continue;

    let amount = 0n;
    if (item.actualTotal !== null && item.actualTotal !== undefined) {
      amount = BigInt(item.actualTotal);
    } else if (item.estimatedUnitPrice !== null && item.estimatedUnitPrice !== undefined) {
      const qty = Number(item.purchasedQuantity ?? item.requestedQuantity ?? 0);
      amount = BigInt(item.estimatedUnitPrice) * BigInt(Math.max(0, Math.round(qty * 1000))) / 1000n;
    }
    if (amount <= 0n) continue;
    totals.set(sourceId, (totals.get(sourceId) || 0n) + amount);
  }
  return totals;
}

/**
 * Creates or reconciles pending ledger credits for marketer/supermarket sources on a paid order.
 * Safe to call multiple times (idempotent per order+source).
 */
export async function syncPendingSourceCreditsForOrder(tx, orderId) {
  const order = await tx.shoppingOrder.findUnique({
    where: { id: String(orderId) },
    include: { items: true, pickupSource: true },
  });
  if (!order) return;

  const sourceTotals = computeSourceTotalsForItems(
    order.items,
    order.pickupSourceId,
    order.pickupSource?.sourceType || null
  );

  // Verify source types from DB for any sources in sourceTotals
  const sourceIds = [...sourceTotals.keys()];
  const sources = sourceIds.length
    ? await tx.goFulfillmentSource.findMany({ where: { id: { in: sourceIds } } })
    : [];
  const payableIds = new Set(sources.filter((s) => PAYABLE_SOURCE_TYPES.has(s.sourceType)).map((s) => s.id));

  const existingEntries = await tx.goSourceLedgerEntry.findMany({
    where: { shoppingOrderId: order.id, entryType: "order_pending" },
  });
  const existingBySource = new Map(existingEntries.map((e) => [e.sourceId, e]));

  // Update or create entries for payable sources
  for (const [sourceId, newAmount] of sourceTotals.entries()) {
    if (!payableIds.has(sourceId)) continue;
    const existing = existingBySource.get(sourceId);
    if (!existing) {
      await tx.goSourceLedgerEntry.create({
        data: {
          sourceId,
          shoppingOrderId: order.id,
          entryType: "order_pending",
          amountKobo: newAmount,
          status: "pending",
          reference: `GO_SRC_PENDING_${order.id}_${sourceId}`,
          notes: `Pending marketer credit for ${order.orderReference} (releases on rider pickup).`,
        },
      });
      await tx.goFulfillmentSource.update({
        where: { id: sourceId },
        data: { pendingBalanceKobo: { increment: newAmount } },
      });
    } else if (existing.status === "pending" && existing.amountKobo !== newAmount) {
      const diff = newAmount - existing.amountKobo;
      await tx.goSourceLedgerEntry.update({
        where: { id: existing.id },
        data: { amountKobo: newAmount },
      });
      if (diff !== 0n) {
        await tx.goFulfillmentSource.update({
          where: { id: sourceId },
          data: { pendingBalanceKobo: diff > 0n ? { increment: diff } : { decrement: -diff } },
        });
      }
    }
  }

  // Zero out any existing pending entry whose items were all rejected
  for (const existing of existingEntries) {
    if (existing.status === "pending" && !sourceTotals.has(existing.sourceId)) {
      const oldAmount = existing.amountKobo;
      await tx.goSourceLedgerEntry.update({
        where: { id: existing.id },
        data: { status: "reversed", amountKobo: 0n, notes: "Reversed because items were skipped or rejected." },
      });
      if (oldAmount > 0n) {
        await tx.goFulfillmentSource.update({
          where: { id: existing.sourceId },
          data: { pendingBalanceKobo: { decrement: oldAmount } },
        });
      }
    }
  }
}

/**
 * Promotes all pending source credits for an order to Available Balance when the rider confirms pickup.
 */
export async function releasePendingSourceCreditsForOrder(tx, orderId) {
  const pendingEntries = await tx.goSourceLedgerEntry.findMany({
    where: { shoppingOrderId: String(orderId), entryType: "order_pending", status: "pending" },
  });
  for (const entry of pendingEntries) {
    await tx.goSourceLedgerEntry.update({
      where: { id: entry.id },
      data: {
        status: "available",
        notes: `${entry.notes} Released to available balance on rider pickup.`,
      },
    });
    if (entry.amountKobo > 0n) {
      await tx.goFulfillmentSource.update({
        where: { id: entry.sourceId },
        data: {
          pendingBalanceKobo: { decrement: entry.amountKobo },
          availableBalanceKobo: { increment: entry.amountKobo },
        },
      });
    }
  }
}

/**
 * Reverses pending source credits when an order is cancelled or closed (e.g., Action of Customer).
 */
export async function reversePendingSourceCreditsForOrder(tx, orderId, reason = "Order cancelled") {
  const pendingEntries = await tx.goSourceLedgerEntry.findMany({
    where: { shoppingOrderId: String(orderId), entryType: "order_pending", status: "pending" },
  });
  for (const entry of pendingEntries) {
    await tx.goSourceLedgerEntry.update({
      where: { id: entry.id },
      data: {
        status: "reversed",
        notes: `Reversed: ${reason}`,
      },
    });
    if (entry.amountKobo > 0n) {
      await tx.goFulfillmentSource.update({
        where: { id: entry.sourceId },
        data: {
          pendingBalanceKobo: { decrement: entry.amountKobo },
        },
      });
    }
  }
}

/**
 * CFO-grade financial summary for MelaChow Go (Shop + Send + Marketer Wallets + Escrow + Refunds + Floats).
 * Strictly for super-admin and finance-admin.
 */
export async function getGoFinanceSummary({ branchId = null, days = 90 } = {}) {
  await ensureGoFulfillmentSchema();
  const windowDays = Math.min(365, Math.max(1, Number(days) || 90));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60_000);
  const branchFilter = branchId ? { branchId: String(branchId) } : {};

  const [branches, sources, shopOrders, parcelOrders, floats] = await Promise.all([
    prisma.shoppingBranch.findMany({ select: { id: true, name: true, operationalStatus: true }, orderBy: { name: "asc" } }),
    prisma.goFulfillmentSource.findMany({
      where: { ...branchFilter },
      include: {
        branch: { select: { id: true, name: true } },
        _count: { select: { branchProducts: true, pickupOrders: true } },
      },
      orderBy: [{ availableBalanceKobo: "desc" }, { pendingBalanceKobo: "desc" }, { name: "asc" }],
    }),
    prisma.shoppingOrder.findMany({
      where: { ...branchFilter, createdAt: { gte: since } },
      include: {
        branch: { select: { id: true, name: true } },
        pickupSource: { select: { id: true, name: true, sourceType: true } },
        customer: { select: { id: true, fullName: true, firstname: true, lastname: true, phone: true } },
        logistics: { select: { externalDeliveryId: true, dispatchStatus: true, dispatchCostKobo: true, melachowCommissionKobo: true, riderEarningKobo: true, riderCommissionKobo: true, fleetCommissionKobo: true, costConfirmedAt: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 250,
    }),
    prisma.parcelOrder.findMany({
      where: { createdAt: { gte: since } },
      include: {
        customer: { select: { id: true, fullName: true, firstname: true, lastname: true, phone: true } },
        logistics: { select: { externalDeliveryId: true, dispatchStatus: true, dispatchCostKobo: true, melachowCommissionKobo: true, riderEarningKobo: true, riderCommissionKobo: true, fleetCommissionKobo: true, costConfirmedAt: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 250,
    }),
    prisma.shoppingFloat.findMany({
      where: { allocatedAt: { gte: since } },
      include: {
        shoppingOrder: { select: { id: true, orderReference: true, status: true, branchId: true } },
        agent: { include: { admin: { select: { id: true, name: true, email: true } }, branch: { select: { id: true, name: true } } } },
      },
      orderBy: { allocatedAt: "desc" },
      take: 100,
    }),
  ]);

  const escrowStatuses = new Set(["confirmed", "assigned", "shopping", "awaiting_customer_approval", "shopping_complete", "rider_assigned", "picked_up", "in_transit"]);

  let shopGrossRevenueKobo = 0n;
  let sendGrossRevenueKobo = 0n;
  let totalCollectedKobo = 0n;
  let customerEscrowHeldKobo = 0n;
  let totalRefundedKobo = 0n;
  let paidShopOrderCount = 0;
  let paidSendOrderCount = 0;
  let activeEscrowOrderCount = 0;
  let verifiedGoContributionKobo = 0n;
  let verifiedGoContributionOrderCount = 0;
  let completedOrdersAwaitingDispatchCost = 0;

  const revenueOrders = [];
  const refundRows = [];

  for (const o of shopOrders) {
    const isPaid = ["paid", "partially_refunded", "refunded"].includes(o.paymentStatus);
    const serviceFee = o.serviceFee || 0n;
    const deliveryFee = o.deliveryFee || 0n;
    const budget = o.authorisedShoppingBudget || 0n;
    const actualSpent = o.actualPurchaseAmount || 0n;
    const refunded = o.amountRefunded || 0n;
    const collected = o.totalPaid || 0n;
    const platformRev = o.status === "cancelled" || o.paymentStatus === "refunded" ? 0n : serviceFee + deliveryFee;
    const dispatchCostKobo = o.logistics?.dispatchCostKobo ?? null;
    const dispatchCostConfirmed = dispatchCostKobo !== null;
    const completed = ["delivered", "completed"].includes(o.status);
    const deliveryMarginKobo = calculateGoDeliveryMarginKobo({
      deliveryFeeKobo: deliveryFee,
      dispatchCostKobo,
      riderEarningKobo: o.logistics?.riderEarningKobo ?? null,
      riderCommissionKobo: o.logistics?.riderCommissionKobo ?? null,
      fleetCommissionKobo: o.logistics?.fleetCommissionKobo ?? null,
    });
    const netContributionKobo = isPaid && o.paymentStatus !== "refunded" && completed && dispatchCostConfirmed && o.status !== "cancelled"
      ? serviceFee + deliveryMarginKobo
      : null;

    if (isPaid && o.paymentStatus !== "refunded" && o.status !== "cancelled") {
      paidShopOrderCount += 1;
      shopGrossRevenueKobo += platformRev;
      totalCollectedKobo += collected;
    }
    if (netContributionKobo !== null) {
      verifiedGoContributionKobo += netContributionKobo;
      verifiedGoContributionOrderCount += 1;
    } else if (isPaid && completed && !dispatchCostConfirmed) {
      completedOrdersAwaitingDispatchCost += 1;
    }
    if (o.paymentStatus === "paid" && escrowStatuses.has(o.status)) {
      customerEscrowHeldKobo += budget;
      activeEscrowOrderCount += 1;
    }
    if (refunded > 0n) {
      totalRefundedKobo += refunded;
      const addr = o.deliveryAddress && typeof o.deliveryAddress === "object" ? o.deliveryAddress : {};
      refundRows.push({
        id: `shop-${o.id}`,
        orderId: o.id,
        service: "SHOP",
        orderReference: o.orderReference,
        customerName: o.customer?.fullName || [o.customer?.firstname, o.customer?.lastname].filter(Boolean).join(" ") || "Customer",
        branchName: o.branch?.name || "—",
        refundedKobo: refunded,
        reason: addr.cancellationReason === "action_of_customer"
          ? "Action of Customer (All updated items rejected)"
          : o.status === "cancelled"
            ? "Order Cancelled"
            : "Unused Shopping Budget / Skipped Item",
        createdAt: o.updatedAt || o.createdAt,
      });
    }

    if (isPaid) {
      revenueOrders.push({
        id: o.id,
        service: "SHOP",
        orderReference: o.orderReference,
        status: o.status,
        paymentStatus: o.paymentStatus,
        customerName: o.customer?.fullName || [o.customer?.firstname, o.customer?.lastname].filter(Boolean).join(" ") || "Customer",
        branchId: o.branchId,
        branchName: o.branch?.name || "—",
        sourceName: o.pickupSource?.name || "Branch / Agent",
        totalCollectedKobo: collected,
        netCustomerPaidKobo: collected > refunded ? collected - refunded : 0n,
        shoppingBudgetKobo: budget,
        actualSpentKobo: actualSpent,
        unusedBudgetKobo: completed ? (budget > actualSpent ? budget - actualSpent : 0n) : null,
        serviceFeeKobo: serviceFee,
        deliveryFeeKobo: deliveryFee,
        grossFeesKobo: serviceFee + deliveryFee,
        dispatchCostKobo,
        dispatchCostStatus: dispatchCostConfirmed ? "confirmed" : completed ? "unreported" : "pending",
        melachowCommissionKobo: o.logistics?.melachowCommissionKobo ?? null,
        riderEarningKobo: o.logistics?.riderEarningKobo ?? null,
        riderCommissionKobo: o.logistics?.riderCommissionKobo ?? null,
        fleetCommissionKobo: o.logistics?.fleetCommissionKobo ?? null,
        costConfirmedAt: o.logistics?.costConfirmedAt ?? null,
        externalDeliveryId: o.logistics?.externalDeliveryId ?? null,
        deliveryMarginKobo,
        platformRevenueKobo: netContributionKobo,
        netContributionKobo,
        refundedKobo: refunded,
        createdAt: o.createdAt,
      });
    }
  }

  for (const p of parcelOrders) {
    const isPaid = ["paid", "partially_refunded", "refunded"].includes(p.paymentStatus);
    const serviceFee = p.serviceFee || 0n;
    const deliveryFee = p.deliveryFee || 0n;
    const collected = isPaid ? (p.quotedTotal || serviceFee + deliveryFee) : 0n;
    const refunded = p.amountRefunded || 0n;
    const platformRev = p.status === "cancelled" || p.paymentStatus === "refunded" ? 0n : serviceFee + deliveryFee;
    const dispatchCostKobo = p.logistics?.dispatchCostKobo ?? null;
    const dispatchCostConfirmed = dispatchCostKobo !== null;
    const completed = ["delivered", "completed"].includes(p.status);
    const deliveryMarginKobo = calculateGoDeliveryMarginKobo({
      deliveryFeeKobo: deliveryFee,
      dispatchCostKobo,
      riderEarningKobo: p.logistics?.riderEarningKobo ?? null,
      riderCommissionKobo: p.logistics?.riderCommissionKobo ?? null,
      fleetCommissionKobo: p.logistics?.fleetCommissionKobo ?? null,
    });
    const netContributionKobo = isPaid && p.paymentStatus !== "refunded" && completed && dispatchCostConfirmed && p.status !== "cancelled"
      ? serviceFee + deliveryMarginKobo
      : null;

    if (isPaid && p.paymentStatus !== "refunded" && p.status !== "cancelled") {
      paidSendOrderCount += 1;
      sendGrossRevenueKobo += platformRev;
      totalCollectedKobo += collected;
    }
    if (netContributionKobo !== null) {
      verifiedGoContributionKobo += netContributionKobo;
      verifiedGoContributionOrderCount += 1;
    } else if (isPaid && completed && !dispatchCostConfirmed) {
      completedOrdersAwaitingDispatchCost += 1;
    }
    if (refunded > 0n) {
      totalRefundedKobo += refunded;
      refundRows.push({
        id: `send-${p.id}`,
        orderId: p.id,
        service: "SEND",
        orderReference: p.orderReference,
        customerName: p.customer?.fullName || p.senderName || "Customer",
        branchName: "Go Send",
        refundedKobo: refunded,
        reason: "Parcel Cancellation / Delivery Refund",
        createdAt: p.updatedAt || p.createdAt,
      });
    }
    if (isPaid) {
      revenueOrders.push({
        id: p.id,
        service: "SEND",
        orderReference: p.orderReference,
        status: p.status,
        paymentStatus: p.paymentStatus,
        customerName: p.customer?.fullName || p.senderName || "Customer",
        branchId: null,
        branchName: "Go Send",
        sourceName: p.senderName || "Direct Pickup",
        totalCollectedKobo: collected,
        netCustomerPaidKobo: collected > refunded ? collected - refunded : 0n,
        shoppingBudgetKobo: 0n,
        actualSpentKobo: 0n,
        unusedBudgetKobo: 0n,
        serviceFeeKobo: serviceFee,
        deliveryFeeKobo: deliveryFee,
        grossFeesKobo: serviceFee + deliveryFee,
        dispatchCostKobo,
        dispatchCostStatus: dispatchCostConfirmed ? "confirmed" : completed ? "unreported" : "pending",
        melachowCommissionKobo: p.logistics?.melachowCommissionKobo ?? null,
        riderEarningKobo: p.logistics?.riderEarningKobo ?? null,
        riderCommissionKobo: p.logistics?.riderCommissionKobo ?? null,
        fleetCommissionKobo: p.logistics?.fleetCommissionKobo ?? null,
        costConfirmedAt: p.logistics?.costConfirmedAt ?? null,
        externalDeliveryId: p.logistics?.externalDeliveryId ?? null,
        deliveryMarginKobo,
        platformRevenueKobo: netContributionKobo,
        netContributionKobo,
        refundedKobo: refunded,
        createdAt: p.createdAt,
      });
    }
  }

  revenueOrders.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  refundRows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  let marketerPendingKobo = 0n;
  let marketerAvailableKobo = 0n;
  let marketerSettledKobo = 0n;
  for (const s of sources) {
    if (PAYABLE_SOURCE_TYPES.has(s.sourceType)) {
      marketerPendingKobo += s.pendingBalanceKobo || 0n;
      marketerAvailableKobo += s.availableBalanceKobo || 0n;
      marketerSettledKobo += s.totalPaidOutKobo || 0n;
    }
  }

  const filteredFloats = branchId
    ? floats.filter((f) => f.shoppingOrder?.branchId === String(branchId))
    : floats;

  return {
    windowDays,
    kpis: {
      totalGrossRevenueKobo: shopGrossRevenueKobo + sendGrossRevenueKobo,
      shopGrossRevenueKobo,
      sendGrossRevenueKobo,
      totalCollectedKobo,
      customerEscrowHeldKobo,
      marketerPendingKobo,
      marketerAvailableKobo,
      marketerSettledKobo,
      totalRefundedKobo,
      verifiedGoContributionKobo,
      verifiedGoContributionOrderCount,
      completedOrdersAwaitingDispatchCost,
      paidShopOrderCount,
      paidSendOrderCount,
      activeEscrowOrderCount,
    },
    branches,
    sources: sources.filter((s) => PAYABLE_SOURCE_TYPES.has(s.sourceType)),
    orders: revenueOrders,
    refunds: refundRows,
    floats: filteredFloats,
  };
}

/**
 * Public customer-facing directory of active MelaChow Go Markets, Grocery Stores,
 * Supermarkets, Gadget Partners, and MelaChow Warehouses (no sensitive bank/phone fields).
 */
export async function listPublicGoMarkets({ storeCategory = null, q = "" } = {}) {
  await ensureGoFulfillmentSchema();
  const [sources, shopPolicy] = await Promise.all([
    prisma.goFulfillmentSource.findMany({
      where: {
        isActive: true,
        parentSourceId: null,
        branch: { operationalStatus: "active" },
        ...(storeCategory && VALID_STORE_CATEGORIES.has(String(storeCategory)) ? { storeCategory: String(storeCategory) } : {}),
        ...(q ? { OR: [{ name: { contains: String(q).slice(0, 100), mode: "insensitive" } }, { address: { contains: String(q).slice(0, 100), mode: "insensitive" } }] } : {}),
      },
      include: {
        branch: { select: { id: true, name: true, address: true, latitude: true, longitude: true } },
        childSources: {
          where: { isActive: true },
          select: { id: true, name: true, _count: { select: { branchProducts: true } } },
        },
        _count: { select: { branchProducts: true } },
      },
      orderBy: [{ createdAt: "asc" }],
    }),
    prisma.goPricingPolicy.findUnique({ where: { service: "SHOP" }, select: { baseFee: true, minimumFee: true } }).catch(() => null),
  ]);

  const deliveryFeeFromKobo = Number(shopPolicy?.minimumFee || shopPolicy?.baseFee || 100000);

  return sources
    .map((s) => {
      const openStatus = evaluateStoreOpenStatus(s);
      const childSourceIds = (s.childSources || []).map((c) => c.id);
      const childProductCount = (s.childSources || []).reduce((sum, c) => sum + Number(c._count?.branchProducts || 0), 0);
      return {
        id: s.id,
        branchId: s.branchId,
        branchName: s.branch?.name || "",
        name: s.name,
        sourceType: s.sourceType,
        storeCategory: s.storeCategory || "local_market",
        coverImage: s.coverImage || "",
        logoImage: s.logoImage || "",
        address: s.address || s.branch?.address || "",
        prepTimeLabel: s.prepTimeLabel || "25 - 35 min",
        deliveryFeeFromKobo,
        productCount: (s._count?.branchProducts || 0) + childProductCount,
        childSourceIds,
        sellerCount: childSourceIds.length,
        isVerified: true,
        ...openStatus,
      };
    })
    .sort((a, b) => Number(Boolean(b.isOpen)) - Number(Boolean(a.isOpen)));
}
