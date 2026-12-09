import prisma from "../../config/prisma.js";
import { notifyAdmins } from "../notification.service.js";
import { sendMail } from "../../config/mailer.js";

const ALERT_ENTITY_TYPE = "go_demand_alert";
const recentLogCache = new Map();
const recentNotifyCache = new Map();
const recentEmailCache = new Map();

const REASON_META = {
  address_out_of_range: {
    label: "Outside Coverage Area",
    severity: "expansion",
    title: "New Location Demand (Outside Coverage)",
    buildBody: ({ locationLabel, nearestBranch, customerName }) =>
      `${customerName} tried to order on MelaChow Go from ${locationLabel}${
        nearestBranch?.distanceKm != null
          ? ` (${nearestBranch.distanceKm} km from ${nearestBranch.name}, radius ${nearestBranch.radiusKm} km)`
          : ""
      }.`,
  },
  no_active_agent: {
    label: "No Active Agent",
    severity: "critical",
    title: "Go Shop Blocked: No Active Agent",
    buildBody: ({ locationLabel, nearestBranch, customerName }) =>
      `${customerName} was blocked from ordering at ${nearestBranch?.name || "a Go hub"} (${locationLabel}) because no active shopping agent is assigned.`,
  },
  branch_at_capacity: {
    label: "Branch At Capacity",
    severity: "warning",
    title: "Go Shop Blocked: Branch At Capacity",
    buildBody: ({ nearestBranch, customerName }) =>
      `${customerName} could not place a Go Shop order because ${nearestBranch?.name || "the nearest hub"} reached capacity (${nearestBranch?.activeOrders ?? "?"}/${nearestBranch?.capacity ?? "?"} active orders).`,
  },
  items_unavailable_at_branch: {
    label: "Item Unavailable At Hub",
    severity: "warning",
    title: "Go Shop Blocked: Item Unavailable At Hub",
    buildBody: ({ nearestBranch, missingItems, customerName }) =>
      `${customerName} could not check out at ${nearestBranch?.name || "the nearest hub"} because ${
        missingItems?.length ? missingItems.join(", ") : "one or more items"
      } are unavailable or unpriced there.`,
  },
  no_active_branch: {
    label: "No Active Branch",
    severity: "critical",
    title: "Go Shop Blocked: No Active Branch",
    buildBody: ({ locationLabel, customerName }) =>
      `${customerName} tried to order from ${locationLabel}, but no MelaChow Go branch is currently active.`,
  },
};

function pruneCache(map, maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  for (const [k, ts] of map.entries()) {
    if (ts < cutoff) map.delete(k);
  }
}

async function getOpsTeamEmails() {
  const emailSet = new Map();
  const add = (raw) => {
    if (!raw) return;
    const list = Array.isArray(raw) ? raw : String(raw).split(",");
    for (const item of list) {
      const cleaned = String(item || "").trim();
      if (cleaned && cleaned.includes("@")) emailSet.set(cleaned.toLowerCase(), cleaned);
    }
  };
  try {
    const admins = await prisma.admin.findMany({
      where: { role: { in: ["super_admin", "admin"] }, isActive: true },
      select: { email: true },
    });
    add(admins.map((a) => a.email));
  } catch (err) {
    console.warn("[GoDemand] Could not query admin emails:", err?.message);
  }
  add(process.env.SUPER_ADMIN_EMAIL);
  add(process.env.ADMIN_NOTIFY_EMAIL);
  add(process.env.OPS_TEAM_EMAILS);
  add(process.env.OPS_NOTIFY_EMAIL);
  return [...emailSet.values()];
}

/**
 * Records a blocked MelaChow Go attempt (out of range, no active agent, branch at capacity,
 * or unavailable items) and alerts Super Admins + Ops Team without blocking the customer response.
 */
export function recordGoDemandBlocker({
  customer,
  address,
  items = [],
  reasonCode,
  nearestBranch = null,
  missingItems = [],
  service = "SHOP",
}) {
  const meta = REASON_META[reasonCode] || {
    label: reasonCode || "Blocked Order",
    severity: "warning",
    title: "MelaChow Go Order Blocked",
    buildBody: ({ locationLabel, customerName }) =>
      `${customerName} was unable to complete a MelaChow Go order at ${locationLabel}.`,
  };

  // Run asynchronously so we never slow down or break the customer error response
  setImmediate(async () => {
    try {
      const now = Date.now();
      pruneCache(recentLogCache, 10 * 60 * 1000);
      pruneCache(recentNotifyCache, 15 * 60 * 1000);
      pruneCache(recentEmailCache, 60 * 60 * 1000);

      const logDedupKey = `${reasonCode}:${customer?.id || "anon"}:${address?.id || "none"}`;
      if (recentLogCache.has(logDedupKey) && now - recentLogCache.get(logDedupKey) < 3 * 60 * 1000) {
        return;
      }
      recentLogCache.set(logDedupKey, now);

      const locationParts = [address?.city, address?.state].filter(Boolean);
      const areaLabel = locationParts.length
        ? locationParts.join(", ")
        : (address?.addressLine || "Unknown location").split(",").slice(-2).join(",").trim() || "Unknown location";
      const locationLabel = address?.addressLine
        ? `${address.addressLine}${locationParts.length ? ` (${locationParts.join(", ")})` : ""}`
        : areaLabel;

      const customerName =
        [customer?.firstname, customer?.lastname].filter(Boolean).join(" ").trim() ||
        customer?.email ||
        "A customer";

      // Resolve missing product names if productIds were passed
      let resolvedMissing = Array.isArray(missingItems) ? missingItems.filter(Boolean) : [];
      if (resolvedMissing.length > 0 && resolvedMissing.every((id) => /^[0-9a-f-]{36}$/i.test(String(id)))) {
        const prods = await prisma.shoppingProduct.findMany({
          where: { id: { in: resolvedMissing.map(String) } },
          select: { id: true, name: true },
        }).catch(() => []);
        if (prods.length > 0) {
          const nameMap = new Map(prods.map((p) => [p.id, p.name]));
          resolvedMissing = resolvedMissing.map((id) => nameMap.get(String(id)) || String(id));
        }
      }

      const details = {
        reasonCode,
        reasonLabel: meta.label,
        severity: meta.severity,
        service,
        areaLabel,
        customer: customer
          ? {
              id: customer.id,
              name: customerName,
              email: customer.email || null,
              phone: customer.phone || null,
            }
          : null,
        address: address
          ? {
              id: address.id,
              addressLine: address.addressLine || null,
              city: address.city || null,
              state: address.state || null,
              latitude: address.latitude ?? null,
              longitude: address.longitude ?? null,
            }
          : null,
        nearestBranch: nearestBranch
          ? {
              id: nearestBranch.id,
              name: nearestBranch.name,
              distanceKm:
                nearestBranch.distanceMeters != null
                  ? Number((nearestBranch.distanceMeters / 1000).toFixed(1))
                  : null,
              radiusKm: nearestBranch.radiusKm ?? null,
              activeOrders: nearestBranch.activeOrders ?? null,
              capacity: nearestBranch.capacity ?? null,
            }
          : null,
        missingItems: resolvedMissing,
        itemCount: Array.isArray(items) ? items.length : 0,
      };

      await prisma.goAuditEvent.create({
        data: {
          actorId: customer?.id || null,
          actorRole: "customer",
          action: reasonCode,
          entityType: ALERT_ENTITY_TYPE,
          entityId: String(address?.id || nearestBranch?.id || "global"),
          details,
        },
      });

      const body = meta.buildBody({
        locationLabel,
        nearestBranch: details.nearestBranch,
        missingItems: resolvedMissing,
        customerName,
      });

      // Throttled real-time Admin notification (in-app bell + Socket.IO)
      const notifyKey = `${reasonCode}:${nearestBranch?.id || areaLabel.toLowerCase()}`;
      if (!recentNotifyCache.has(notifyKey) || now - recentNotifyCache.get(notifyKey) >= 10 * 60 * 1000) {
        recentNotifyCache.set(notifyKey, now);
        await notifyAdmins("general", {
          title: meta.title,
          body,
          url: "/admin/go/catalogue?tab=demand",
          reasonCode,
          areaLabel,
          branchId: nearestBranch?.id || null,
          branchName: nearestBranch?.name || null,
        }).catch((err) => console.warn("[GoDemand] Admin notification skipped:", err?.message));
      }

      // Throttled Super Admin & Ops Team email alert (at most once per 30 min per reason + hub/area)
      const emailKey = `${reasonCode}:${nearestBranch?.id || areaLabel.toLowerCase()}`;
      if (!recentEmailCache.has(emailKey) || now - recentEmailCache.get(emailKey) >= 30 * 60 * 1000) {
        recentEmailCache.set(emailKey, now);
        const recipients = await getOpsTeamEmails();
        if (recipients.length > 0) {
          const subject = `[MelaChow Go Alert] ${meta.title}`;
          const html = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
              <h2 style="color: #ea580c; margin-bottom: 8px;">${meta.title}</h2>
              <p style="font-size: 14px; line-height: 1.5;">${body}</p>
              <table style="width: 100%; border-collapse: collapse; margin-top: 14px; font-size: 13px;">
                <tr><td style="padding: 6px 0; color: #64748b;">Reason</td><td style="padding: 6px 0; font-weight: bold;">${meta.label}</td></tr>
                <tr><td style="padding: 6px 0; color: #64748b;">Customer</td><td style="padding: 6px 0;">${customerName}${customer?.phone ? ` (${customer.phone})` : ""}</td></tr>
                <tr><td style="padding: 6px 0; color: #64748b;">Location</td><td style="padding: 6px 0;">${locationLabel}</td></tr>
                ${
                  details.nearestBranch
                    ? `<tr><td style="padding: 6px 0; color: #64748b;">Nearest Hub</td><td style="padding: 6px 0;">${details.nearestBranch.name}${
                        details.nearestBranch.distanceKm != null ? ` (${details.nearestBranch.distanceKm} km away)` : ""
                      }</td></tr>`
                    : ""
                }
                ${
                  resolvedMissing.length > 0
                    ? `<tr><td style="padding: 6px 0; color: #64748b;">Unavailable Items</td><td style="padding: 6px 0;">${resolvedMissing.join(", ")}</td></tr>`
                    : ""
                }
              </table>
              <p style="margin-top: 18px; font-size: 12px; color: #64748b;">
                View full demand &amp; blocker logs in <strong>Admin → MelaChow Go Setup → Demand &amp; Alerts</strong>.
              </p>
            </div>
          `;
          await sendMail({
            to: recipients.join(", "),
            subject,
            html,
          }).catch((err) => console.warn("[GoDemand] Ops email skipped:", err?.message));
        }
      }
    } catch (err) {
      console.warn("[GoDemand] Could not record blocker alert:", err?.message);
    }
  });
}

export async function listGoDemandAlerts({ reason = "", limit = 100 } = {}) {
  const take = Math.min(200, Math.max(1, Number(limit) || 100));
  const where = {
    entityType: ALERT_ENTITY_TYPE,
    ...(reason && reason !== "ALL" ? { action: String(reason) } : {}),
  };

  const [rows, groupedCounts, outOfRangeRows] = await Promise.all([
    prisma.goAuditEvent.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take,
    }),
    prisma.goAuditEvent.groupBy({
      by: ["action"],
      where: { entityType: ALERT_ENTITY_TYPE },
      _count: { _all: true },
    }),
    prisma.goAuditEvent.findMany({
      where: { entityType: ALERT_ENTITY_TYPE, action: "address_out_of_range" },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
  ]);

  const counts = {
    total: 0,
    address_out_of_range: 0,
    no_active_agent: 0,
    branch_at_capacity: 0,
    items_unavailable_at_branch: 0,
    no_active_branch: 0,
  };
  for (const row of groupedCounts) {
    const c = Number(row._count?._all || 0);
    counts.total += c;
    if (Object.prototype.hasOwnProperty.call(counts, row.action)) {
      counts[row.action] = c;
    }
  }

  // Group out-of-range demand by area so Ops/Founders see expansion hotspots
  const areaMap = new Map();
  for (const row of outOfRangeRows) {
    const d = row.details || {};
    const area = String(d.areaLabel || d.address?.city || d.address?.state || "Unknown Area").trim();
    const key = area.toLowerCase();
    const existing = areaMap.get(key) || {
      area,
      attempts: 0,
      uniqueCustomers: new Set(),
      latestAt: row.createdAt,
      sampleAddress: d.address?.addressLine || area,
      latitude: d.address?.latitude ?? null,
      longitude: d.address?.longitude ?? null,
      nearestHub: d.nearestBranch?.name || null,
      distanceKm: d.nearestBranch?.distanceKm ?? null,
    };
    existing.attempts += 1;
    if (d.customer?.id) existing.uniqueCustomers.add(d.customer.id);
    areaMap.set(key, existing);
  }

  const topUnservedAreas = [...areaMap.values()]
    .map((item) => ({
      area: item.area,
      attempts: item.attempts,
      uniqueCustomers: item.uniqueCustomers.size,
      latestAt: item.latestAt,
      sampleAddress: item.sampleAddress,
      latitude: item.latitude,
      longitude: item.longitude,
      nearestHub: item.nearestHub,
      distanceKm: item.distanceKm,
    }))
    .sort((a, b) => b.attempts - a.attempts)
    .slice(0, 12);

  return {
    counts,
    topUnservedAreas,
    alerts: rows.map((row) => ({
      id: row.id,
      reasonCode: row.action,
      createdAt: row.createdAt,
      ...(row.details && typeof row.details === "object" ? row.details : {}),
    })),
  };
}
