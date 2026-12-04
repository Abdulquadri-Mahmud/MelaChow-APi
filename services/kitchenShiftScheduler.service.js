import prisma from "../config/prisma.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIME_24H_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeShiftTime(value) {
  const str = String(value || "").trim();
  if (!TIME_24H_REGEX.test(str)) return "";
  return str;
}

export function parseTimeToMinutes(hhmm) {
  const normalized = normalizeShiftTime(hhmm);
  if (!normalized) return null;
  const [h, m] = normalized.split(":").map(Number);
  return h * 60 + m;
}

export function getLagosClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute) || 0;
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    minutes: hour * 60 + minute,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

/**
 * Checks whether nowMinutes falls inside [startTime, endTime).
 * Supports both same-day windows (07:00-12:00) and overnight windows (19:00-02:00).
 */
export function isWithinShiftWindow(startTime, endTime, nowMinutes) {
  const start = parseTimeToMinutes(startTime);
  const end = parseTimeToMinutes(endTime);
  if (start === null || end === null || start === end) return false;
  if (start < end) {
    return nowMinutes >= start && nowMinutes < end;
  }
  // Overnight shift (e.g. 19:00 -> 02:00)
  return nowMinutes >= start || nowMinutes < end;
}

async function resolveMenuItemUuids(vendorUuid, rawIds = []) {
  const tokens = [...new Set((rawIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (tokens.length === 0) return [];
  const uuids = tokens.filter((t) => UUID_REGEX.test(t));
  const legacyIds = tokens.filter((t) => !UUID_REGEX.test(t));

  const or = [];
  if (uuids.length > 0) or.push({ id: { in: uuids } });
  if (legacyIds.length > 0) or.push({ legacyMongoId: { in: legacyIds } });
  if (or.length === 0) return [];

  const rows = await prisma.menuItem.findMany({
    where: { vendorId: vendorUuid, OR: or },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export async function applyKitchenShiftForVendor(
  vendorUuid,
  shift,
  { disableOthers = true, autoWindowKey = null } = {}
) {
  const targetUuids = await resolveMenuItemUuids(vendorUuid, shift?.itemIds || []);
  const ops = [];

  if (targetUuids.length > 0) {
    ops.push(
      prisma.menuItem.updateMany({
        where: {
          vendorId: vendorUuid,
          isArchived: false,
          id: { in: targetUuids },
        },
        data: { isAvailable: true, isInStock: true },
      })
    );
  }

  if (disableOthers) {
    ops.push(
      prisma.menuItem.updateMany({
        where: {
          vendorId: vendorUuid,
          isArchived: false,
          ...(targetUuids.length > 0 ? { id: { notIn: targetUuids } } : {}),
        },
        data: { isAvailable: false },
      })
    );
  }

  const results = ops.length > 0 ? await prisma.$transaction(ops) : [];
  const enabledCount = targetUuids.length > 0 ? results[0]?.count || 0 : 0;
  const disabledCount = disableOthers
    ? (targetUuids.length > 0 ? results[1]?.count : results[0]?.count) || 0
    : 0;

  const existing = await prisma.vendor.findUnique({
    where: { id: vendorUuid },
    select: { metadata: true },
  });
  const prevMeta =
    existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? existing.metadata
      : {};

  const nextMeta = {
    ...prevMeta,
    activeKitchenShiftId: shift?.id || null,
    activeKitchenShiftUpdatedAt: new Date().toISOString(),
  };

  if (autoWindowKey) {
    nextMeta.lastAutoAppliedShift = {
      shiftId: shift?.id || null,
      windowKey: autoWindowKey,
      appliedAt: new Date().toISOString(),
    };
  }

  await prisma.vendor.update({
    where: { id: vendorUuid },
    data: { metadata: nextMeta },
  });

  return { enabledCount, disabledCount };
}

/**
 * Checks if any auto-scheduled shift for this vendor is active right now (Africa/Lagos)
 * and applies it once per shift window (or immediately if force=true).
 */
export async function syncVendorScheduledShiftNow(vendorUuid, { force = false } = {}) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorUuid },
    select: { id: true, metadata: true },
  });
  if (!vendor) return null;

  const meta =
    vendor.metadata && typeof vendor.metadata === "object" && !Array.isArray(vendor.metadata)
      ? vendor.metadata
      : {};
  const shifts = Array.isArray(meta.kitchenShifts) ? meta.kitchenShifts : [];
  if (shifts.length === 0) return null;

  const clock = getLagosClock();
  const matchingShift = shifts.find(
    (s) =>
      s?.autoSchedule === true &&
      Array.isArray(s?.itemIds) &&
      s.itemIds.length > 0 &&
      isWithinShiftWindow(s.startTime, s.endTime, clock.minutes)
  );

  if (!matchingShift) return null;

  const windowKey = `${clock.dateKey}:${matchingShift.id}:${matchingShift.startTime}-${matchingShift.endTime}`;
  if (!force && meta.lastAutoAppliedShift?.windowKey === windowKey) {
    return null;
  }

  const counts = await applyKitchenShiftForVendor(vendorUuid, matchingShift, {
    disableOthers: true,
    autoWindowKey: windowKey,
  });

  return {
    shift: matchingShift,
    ...counts,
  };
}

/**
 * Cron worker: scans vendors that have configured kitchenShifts and switches
 * their menu automatically whenever a scheduled shift window begins.
 */
export async function runKitchenShiftAutoScheduler() {
  const vendors = await prisma.vendor.findMany({
    where: { isActive: true },
    select: { id: true, metadata: true },
  });

  let applied = 0;
  for (const vendor of vendors) {
    const shifts = vendor?.metadata && typeof vendor.metadata === "object"
      ? vendor.metadata.kitchenShifts
      : null;
    if (!Array.isArray(shifts) || shifts.length === 0) continue;
    const hasAuto = shifts.some((s) => s?.autoSchedule === true && s?.startTime && s?.endTime);
    if (!hasAuto) continue;

    try {
      const res = await syncVendorScheduledShiftNow(vendor.id, { force: false });
      if (res) applied += 1;
    } catch (err) {
      console.warn(`[KitchenShiftScheduler] Failed for vendor ${vendor.id}:`, err?.message);
    }
  }
  return applied;
}
