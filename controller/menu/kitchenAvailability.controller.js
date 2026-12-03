import prisma from "../../config/prisma.js";
import {
  normalizeShiftTime,
  syncVendorScheduledShiftNow,
} from "../../services/kitchenShiftScheduler.service.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function resolveVendorUuid(vendorToken) {
  const token = String(vendorToken || "").trim();
  if (!token) return null;
  if (UUID_REGEX.test(token)) return token;
  const row = await prisma.vendor.findUnique({
    where: { legacyMongoId: token },
    select: { id: true },
  });
  return row?.id || null;
}

async function resolveSectionUuid(vendorUuid, sectionToken) {
  const token = String(sectionToken || "").trim();
  if (!token) return null;
  if (token === "__uncategorized__") return "__uncategorized__";
  if (UUID_REGEX.test(token)) return token;
  const row = await prisma.vendorMenuSection.findFirst({
    where: { vendorId: vendorUuid, legacyMongoId: token },
    select: { id: true },
  });
  return row?.id || null;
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

/**
 * PATCH /v1/menu/:vendorId/items/bulk-availability
 *
 * Supports 3 modes:
 * 1. Explicit items: { itemIds: string[], is_available: boolean }
 * 2. Entire section: { sectionId: string, is_available: boolean, excludeItemIds?: string[] }
 * 3. Shift switch:   { enableItemIds: string[], disableOthers: true }
 */
export const bulkUpdateMenuAvailability = async (req, res) => {
  try {
    const vendorUuid = await resolveVendorUuid(req.params.vendorId);
    if (!vendorUuid) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    const {
      itemIds,
      sectionId,
      excludeItemIds,
      is_available,
      enableItemIds,
      disableOthers,
      shiftId,
    } = req.body || {};

    // Mode 3: Apply Kitchen Shift (turn ON checked items, optionally turn OFF everything else)
    if (Array.isArray(enableItemIds)) {
      const targetUuids = await resolveMenuItemUuids(vendorUuid, enableItemIds);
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

      if (shiftId) {
        try {
          const existing = await prisma.vendor.findUnique({
            where: { id: vendorUuid },
            select: { metadata: true },
          });
          const prevMeta =
            existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
              ? existing.metadata
              : {};
          await prisma.vendor.update({
            where: { id: vendorUuid },
            data: {
              metadata: {
                ...prevMeta,
                activeKitchenShiftId: String(shiftId),
                activeKitchenShiftUpdatedAt: new Date().toISOString(),
              },
            },
          });
        } catch (metaErr) {
          console.warn("[KitchenAvailability] Failed to record activeKitchenShiftId:", metaErr?.message);
        }
      }

      return res.json({
        success: true,
        message: `Kitchen shift applied: ${enabledCount} dish(es) ON${disableOthers ? `, ${disabledCount} OFF` : ""}.`,
        enabledCount,
        disabledCount,
        activeShiftId: shiftId ? String(shiftId) : null,
      });
    }

    if (typeof is_available !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "is_available (boolean) is required.",
      });
    }

    const updateData = is_available
      ? { isAvailable: true, isInStock: true }
      : { isAvailable: false };

    // Mode 2: Entire Section Master Switch (with optional exclusions)
    if (sectionId) {
      const resolvedSection = await resolveSectionUuid(vendorUuid, sectionId);
      if (!resolvedSection) {
        return res.status(404).json({ success: false, message: "Menu section not found" });
      }
      const excludedUuids = await resolveMenuItemUuids(vendorUuid, excludeItemIds || []);

      const where = {
        vendorId: vendorUuid,
        isArchived: false,
        ...(resolvedSection === "__uncategorized__"
          ? { sectionId: null }
          : { sectionId: resolvedSection }),
        ...(excludedUuids.length > 0 ? { id: { notIn: excludedUuids } } : {}),
      };

      const result = await prisma.menuItem.updateMany({ where, data: updateData });
      return res.json({
        success: true,
        message: `Updated ${result.count} item(s) to ${is_available ? "Available" : "Unavailable"}.`,
        updatedCount: result.count,
      });
    }

    // Mode 1: Bulk explicit itemIds
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Provide itemIds, sectionId, or enableItemIds.",
      });
    }

    const targetUuids = await resolveMenuItemUuids(vendorUuid, itemIds);
    if (targetUuids.length === 0) {
      return res.status(404).json({ success: false, message: "No matching menu items found." });
    }

    const result = await prisma.menuItem.updateMany({
      where: {
        vendorId: vendorUuid,
        isArchived: false,
        id: { in: targetUuids },
      },
      data: updateData,
    });

    return res.json({
      success: true,
      message: `Updated ${result.count} item(s) to ${is_available ? "Available" : "Unavailable"}.`,
      updatedCount: result.count,
    });
  } catch (error) {
    console.error("[KitchenAvailability] bulkUpdateMenuAvailability error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update menu availability",
      error: error.message,
    });
  }
};

/**
 * GET /v1/menu/:vendorId/kitchen-shifts
 * Returns saved Kitchen Shift presets (Morning / Afternoon / Night / custom) from vendor.metadata
 */
export const getKitchenShifts = async (req, res) => {
  try {
    const vendorUuid = await resolveVendorUuid(req.params.vendorId);
    if (!vendorUuid) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorUuid },
      select: { metadata: true },
    });

    const meta = vendor?.metadata && typeof vendor.metadata === "object" ? vendor.metadata : {};
    const shifts = Array.isArray(meta.kitchenShifts) ? meta.kitchenShifts : [];

    return res.json({
      success: true,
      shifts,
      activeShiftId: meta.activeKitchenShiftId || null,
    });
  } catch (error) {
    console.error("[KitchenAvailability] getKitchenShifts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load kitchen shifts",
      error: error.message,
    });
  }
};

/**
 * PUT /v1/menu/:vendorId/kitchen-shifts
 * Saves Kitchen Shift presets (with optional startTime/endTime + autoSchedule)
 * into vendor.metadata.kitchenShifts and immediately applies any auto-scheduled
 * shift whose window covers the current Lagos time.
 */
export const saveKitchenShifts = async (req, res) => {
  try {
    const vendorUuid = await resolveVendorUuid(req.params.vendorId);
    if (!vendorUuid) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    const rawShifts = Array.isArray(req.body?.shifts) ? req.body.shifts : null;
    if (!rawShifts) {
      return res.status(400).json({ success: false, message: "shifts array is required." });
    }

    const sanitized = rawShifts
      .slice(0, 12)
      .map((s, idx) => {
        const name = String(s?.name || "").trim().slice(0, 48);
        if (!name) return null;
        const id = String(s?.id || `shift_${Date.now()}_${idx}`).trim().slice(0, 64);
        const icon = ["sunrise", "sun", "moon", "flame", "utensils"].includes(String(s?.icon || ""))
          ? String(s.icon)
          : "utensils";
        const itemIds = [
          ...new Set(
            (Array.isArray(s?.itemIds) ? s.itemIds : [])
              .map((itemId) => String(itemId || "").trim())
              .filter(Boolean)
          ),
        ];
        const startTime = normalizeShiftTime(s?.startTime);
        const endTime = normalizeShiftTime(s?.endTime);
        const autoSchedule = Boolean(s?.autoSchedule && startTime && endTime);
        return { id, name, icon, itemIds, startTime, endTime, autoSchedule };
      })
      .filter(Boolean);

    const existing = await prisma.vendor.findUnique({
      where: { id: vendorUuid },
      select: { metadata: true },
    });

    const prevMeta =
      existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
        ? existing.metadata
        : {};

    await prisma.vendor.update({
      where: { id: vendorUuid },
      data: {
        metadata: {
          ...prevMeta,
          kitchenShifts: sanitized,
        },
      },
    });

    // If any saved shift is set to Auto-Switch and covers the current Lagos time,
    // apply it immediately so the Customer App reflects it right away.
    let autoApplied = null;
    try {
      autoApplied = await syncVendorScheduledShiftNow(vendorUuid, { force: true });
    } catch (syncErr) {
      console.warn("[KitchenAvailability] Immediate shift sync failed:", syncErr?.message);
    }

    return res.json({
      success: true,
      message: autoApplied
        ? `Kitchen shifts saved and "${autoApplied.shift.name}" is now live (${autoApplied.enabledCount} ON, ${autoApplied.disabledCount} OFF).`
        : "Kitchen shifts saved",
      shifts: sanitized,
      activeShiftId: autoApplied?.shift?.id || prevMeta.activeKitchenShiftId || null,
      autoAppliedShiftName: autoApplied?.shift?.name || null,
    });
  } catch (error) {
    console.error("[KitchenAvailability] saveKitchenShifts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to save kitchen shifts",
      error: error.message,
    });
  }
};
