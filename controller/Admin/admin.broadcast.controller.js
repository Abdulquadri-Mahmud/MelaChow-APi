import webpush from "web-push";
import prisma from "../../config/prisma.js";
import { emitToUser, emitToRestaurant } from "../../socket/socketServer.js";
import { sendFirebaseMulticastPush } from "../../services/firebasePush.service.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_TYPES = new Set(["general", "promo", "discount", "system"]);
const ALLOWED_AUDIENCES = new Set(["customers", "vendors"]);
const CUSTOMER_SEGMENTS = new Set(["all", "active_30d", "inactive_30d", "specific"]);
const VENDOR_SEGMENTS = new Set(["all", "approved", "live", "specific"]);

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const vapidEmail = process.env.VAPID_EMAIL || "mailto:melachow001@gmail.com";
if (publicKey && privateKey) {
  try {
    webpush.setVapidDetails(vapidEmail, publicKey, privateKey);
  } catch (err) {
    console.warn("[Broadcast] VAPID configuration warning:", err?.message || err);
  }
}

function isWebPushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function normalizeUrl(rawUrl, audience) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return audience === "vendors" ? "/vendors/dashboard" : "/home";
  }
  if (trimmed.startsWith("/") || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `/${trimmed}`;
}

function normalizeImageUrl(rawImage) {
  const trimmed = String(rawImage || "").trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function parseRecipientIds(input) {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : String(input).split(",");
  return [...new Set(raw.map((id) => String(id || "").trim()).filter((id) => UUID_REGEX.test(id)))];
}

function extractFcmToken(subRow) {
  const sub = subRow?.subscription || {};
  if (typeof sub.fcmToken === "string" && sub.fcmToken.trim()) {
    return sub.fcmToken.trim();
  }
  if (typeof subRow?.endpoint === "string" && subRow.endpoint.startsWith("fcm://")) {
    return subRow.endpoint.slice("fcm://".length).trim();
  }
  return null;
}

function isWebPushSubscription(subRow) {
  const sub = subRow?.subscription || {};
  return Boolean(
    sub &&
      typeof sub.endpoint === "string" &&
      sub.endpoint.startsWith("http") &&
      sub.keys?.p256dh &&
      sub.keys?.auth
  );
}

async function resolveTargetRecipients({ audience, segment, recipientIds = [] }) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  if (audience === "customers") {
    if (segment === "specific") {
      if (recipientIds.length === 0) return [];
      const rows = await prisma.user.findMany({
        where: { id: { in: recipientIds } },
        select: { id: true, legacyMongoId: true },
      });
      return rows;
    }

    const baseWhere = {
      isActive: true,
      banned: false,
      suspended: false,
    };

    if (segment === "active_30d") {
      return prisma.user.findMany({
        where: {
          ...baseWhere,
          orders: { some: { createdAt: { gte: thirtyDaysAgo } } },
        },
        select: { id: true, legacyMongoId: true },
      });
    }

    if (segment === "inactive_30d") {
      return prisma.user.findMany({
        where: {
          ...baseWhere,
          orders: { none: { createdAt: { gte: thirtyDaysAgo } } },
        },
        select: { id: true, legacyMongoId: true },
      });
    }

    return prisma.user.findMany({
      where: baseWhere,
      select: { id: true, legacyMongoId: true },
    });
  }

  // Vendors audience
  if (segment === "specific") {
    if (recipientIds.length === 0) return [];
    return prisma.vendor.findMany({
      where: { id: { in: recipientIds }, deletedAt: null },
      select: { id: true, legacyMongoId: true },
    });
  }

  const vendorBaseWhere = {
    deletedAt: null,
    suspended: false,
    active: true,
  };

  if (segment === "approved") {
    return prisma.vendor.findMany({
      where: { ...vendorBaseWhere, isApproved: true },
      select: { id: true, legacyMongoId: true },
    });
  }

  if (segment === "live") {
    return prisma.vendor.findMany({
      where: { ...vendorBaseWhere, isApproved: true, isLive: true },
      select: { id: true, legacyMongoId: true },
    });
  }

  return prisma.vendor.findMany({
    where: vendorBaseWhere,
    select: { id: true, legacyMongoId: true },
  });
}

async function fetchPushSubscriptionsForOwners(ownerModel, ownerIds) {
  if (!ownerIds.length) return [];
  const results = [];
  const CHUNK = 1000;
  for (let i = 0; i < ownerIds.length; i += CHUNK) {
    const slice = ownerIds.slice(i, i + CHUNK);
    const rows = await prisma.pushSubscription.findMany({
      where: {
        ownerModel,
        ownerId: { in: slice },
      },
      select: {
        id: true,
        ownerId: true,
        endpoint: true,
        subscription: true,
      },
    });
    results.push(...rows);
  }
  return results;
}

/**
 * GET /api/admin/notifications/broadcast/audience-preview
 * Returns recipient counts, reachable push devices, and optional search matches
 * for specific customer/vendor targeting.
 */
export const getBroadcastAudiencePreview = async (req, res) => {
  try {
    const audience = String(req.query.audience || "customers").toLowerCase();
    const segment = String(req.query.segment || "all").toLowerCase();
    const search = String(req.query.search || "").trim();
    const recipientIds = parseRecipientIds(req.query.recipientIds);

    if (!ALLOWED_AUDIENCES.has(audience)) {
      return res.status(400).json({ success: false, message: "Invalid audience. Use 'customers' or 'vendors'." });
    }
    if (audience === "customers" && !CUSTOMER_SEGMENTS.has(segment)) {
      return res.status(400).json({ success: false, message: "Invalid customer segment." });
    }
    if (audience === "vendors" && !VENDOR_SEGMENTS.has(segment)) {
      return res.status(400).json({ success: false, message: "Invalid vendor segment." });
    }

    let matches = [];
    if (segment === "specific" && search.length >= 2) {
      if (audience === "customers") {
        const users = await prisma.user.findMany({
          where: {
            OR: [
              { email: { contains: search, mode: "insensitive" } },
              { fullName: { contains: search, mode: "insensitive" } },
              { firstname: { contains: search, mode: "insensitive" } },
              { lastname: { contains: search, mode: "insensitive" } },
              { phone: { contains: search, mode: "insensitive" } },
            ],
          },
          take: 20,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            email: true,
            fullName: true,
            firstname: true,
            lastname: true,
            phone: true,
          },
        });
        matches = users.map((u) => ({
          id: u.id,
          name: u.fullName || [u.firstname, u.lastname].filter(Boolean).join(" ") || u.email,
          email: u.email,
          phone: u.phone || "",
        }));
      } else {
        const vendors = await prisma.vendor.findMany({
          where: {
            deletedAt: null,
            OR: [
              { storeName: { contains: search, mode: "insensitive" } },
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { phone: { contains: search, mode: "insensitive" } },
            ],
          },
          take: 20,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            storeName: true,
            name: true,
            email: true,
            phone: true,
            isApproved: true,
            isLive: true,
          },
        });
        matches = vendors.map((v) => ({
          id: v.id,
          name: v.storeName || v.name || v.email,
          email: v.email,
          phone: v.phone || "",
          isApproved: v.isApproved,
          isLive: v.isLive,
        }));
      }
    }

    const recipients = await resolveTargetRecipients({ audience, segment, recipientIds });
    const ownerIds = recipients.map((r) => r.id);
    const ownerModel = audience === "vendors" ? "Vendor" : "User";
    const subs = await fetchPushSubscriptionsForOwners(ownerModel, ownerIds);

    let nativeFcm = 0;
    let webPush = 0;
    const ownersWithPush = new Set();
    for (const row of subs) {
      if (extractFcmToken(row)) {
        nativeFcm += 1;
        ownersWithPush.add(row.ownerId);
      } else if (isWebPushSubscription(row)) {
        webPush += 1;
        ownersWithPush.add(row.ownerId);
      }
    }

    return res.json({
      success: true,
      audience,
      segment,
      recipientCount: ownerIds.length,
      reachableUsers: ownersWithPush.size,
      reachableDevices: {
        nativeFcm,
        webPush,
        totalDevices: nativeFcm + webPush,
      },
      matches,
    });
  } catch (error) {
    console.error("[Broadcast] Audience preview error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to preview broadcast audience",
      error: error.message,
    });
  }
};

/**
 * POST /api/admin/notifications/broadcast
 * Sends an announcement / promo push notification + in-app notification to Customers or Vendors.
 */
export const sendAdminBroadcast = async (req, res) => {
  try {
    const audience = String(req.body?.audience || "customers").toLowerCase();
    const segment = String(req.body?.segment || "all").toLowerCase();
    const recipientIds = parseRecipientIds(req.body?.recipientIds);
    const title = String(req.body?.title || "").trim();
    const body = String(req.body?.body || "").trim();
    const requestedType = String(req.body?.type || "general").toLowerCase();
    const type = ALLOWED_TYPES.has(requestedType) ? requestedType : "general";
    const url = normalizeUrl(req.body?.url, audience);
    const image = normalizeImageUrl(req.body?.image);

    if (!ALLOWED_AUDIENCES.has(audience)) {
      return res.status(400).json({ success: false, message: "Invalid audience. Use 'customers' or 'vendors'." });
    }
    if (audience === "customers" && !CUSTOMER_SEGMENTS.has(segment)) {
      return res.status(400).json({ success: false, message: "Invalid customer segment." });
    }
    if (audience === "vendors" && !VENDOR_SEGMENTS.has(segment)) {
      return res.status(400).json({ success: false, message: "Invalid vendor segment." });
    }
    if (segment === "specific" && recipientIds.length === 0) {
      return res.status(400).json({ success: false, message: "Select at least one recipient for a targeted announcement." });
    }
    if (!title || title.length > 100) {
      return res.status(400).json({ success: false, message: "Title is required and must be 100 characters or fewer." });
    }
    if (!body || body.length > 500) {
      return res.status(400).json({ success: false, message: "Message body is required and must be 500 characters or fewer." });
    }

    const recipients = await resolveTargetRecipients({ audience, segment, recipientIds });
    if (recipients.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No matching recipients found for the selected audience.",
      });
    }

    const broadcastId = `bcast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ownerModel = audience === "vendors" ? "Vendor" : "User";
    const notifRole = audience === "vendors" ? "vendor" : "user";
    const ownerIds = recipients.map((r) => r.id);

    // 1. Bulk-insert in-app notifications so everyone sees it in their notification bell
    let inAppCreated = 0;
    const NOTIF_CHUNK = 500;
    for (let i = 0; i < recipients.length; i += NOTIF_CHUNK) {
      const slice = recipients.slice(i, i + NOTIF_CHUNK);
      const result = await prisma.notification.createMany({
        data: slice.map((r) => ({
          ...(audience === "vendors" ? { restaurantId: r.id } : { userId: r.id }),
          role: notifRole,
          type,
          title,
          body,
          url,
          image,
          icon: "/icons/icon-192x192.png",
          read: false,
          data: {
            broadcastId,
            audience,
            segment,
            url,
            type,
            ...(image ? { image } : {}),
          },
        })),
      });
      inAppCreated += result.count || 0;
    }

    // 2. Emit live Socket.IO notification to online users/vendors
    const socketPayload = {
      id: broadcastId,
      title,
      body,
      type,
      url,
      image,
      read: false,
      createdAt: new Date().toISOString(),
      data: { broadcastId, url, type },
    };
    for (const r of recipients) {
      const targetId = r.legacyMongoId || r.id;
      try {
        if (audience === "vendors") {
          emitToRestaurant(targetId, "new_notification", socketPayload);
          if (r.id !== targetId) emitToRestaurant(r.id, "new_notification", socketPayload);
        } else {
          emitToUser(targetId, "new_notification", socketPayload);
          if (r.id !== targetId) emitToUser(r.id, "new_notification", socketPayload);
        }
      } catch {
        // Socket emit is best-effort
      }
    }

    // 3. Collect all Push Subscriptions (FCM native + Web Push)
    const subs = await fetchPushSubscriptionsForOwners(ownerModel, ownerIds);
    const fcmTokenToSubIds = new Map();
    const webPushSubs = [];

    for (const row of subs) {
      const token = extractFcmToken(row);
      if (token) {
        if (!fcmTokenToSubIds.has(token)) fcmTokenToSubIds.set(token, []);
        fcmTokenToSubIds.get(token).push(row.id);
      } else if (isWebPushSubscription(row)) {
        webPushSubs.push(row);
      }
    }

    // 4. Send Native FCM Push in batches of 500
    const fcmTokens = [...fcmTokenToSubIds.keys()];
    const fcmResult = await sendFirebaseMulticastPush(fcmTokens, {
      title,
      body,
      image,
      tag: broadcastId,
      data: {
        type,
        url,
        route: url,
        broadcastId,
        audience,
        ...(image ? { image } : {}),
      },
    });

    const staleSubIds = [];
    for (const badToken of fcmResult.invalidTokens || []) {
      const ids = fcmTokenToSubIds.get(badToken) || [];
      staleSubIds.push(...ids);
    }

    // 5. Send Web/PWA Push in concurrent batches of 25
    let webSent = 0;
    let webFailed = 0;
    if (isWebPushConfigured() && webPushSubs.length > 0) {
      const webPayload = JSON.stringify({
        title,
        body,
        icon: "/icons/icon-192x192.png",
        badge: "/icons/icon-192x192.png",
        ...(image ? { image } : {}),
        tag: broadcastId,
        data: {
          url,
          type,
          broadcastId,
        },
      });

      const WEB_CONCURRENCY = 25;
      for (let i = 0; i < webPushSubs.length; i += WEB_CONCURRENCY) {
        const batch = webPushSubs.slice(i, i + WEB_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((row) => webpush.sendNotification(row.subscription, webPayload))
        );
        settled.forEach((outcome, idx) => {
          if (outcome.status === "fulfilled") {
            webSent += 1;
          } else {
            webFailed += 1;
            const statusCode = outcome.reason?.statusCode;
            if (statusCode === 404 || statusCode === 410) {
              staleSubIds.push(batch[idx].id);
            }
          }
        });
      }
    }

    // 6. Auto-prune stale/uninstalled push subscriptions
    let staleTokensRemoved = 0;
    if (staleSubIds.length > 0) {
      const deleted = await prisma.pushSubscription.deleteMany({
        where: { id: { in: [...new Set(staleSubIds)] } },
      });
      staleTokensRemoved = deleted.count || 0;
    }

    // 7. Write Broadcast Audit Log to ActivityLog
    const adminName = req.admin?.name || req.admin?.email || "Admin";
    const adminEmail = req.admin?.email || "";
    const adminRole = req.admin?.role || "admin";

    const stats = {
      recipientCount: recipients.length,
      inAppCreated,
      nativeTargeted: fcmTokens.length,
      nativeSent: fcmResult.successCount,
      nativeFailed: fcmResult.failureCount,
      nativeSkipped: Boolean(fcmResult.skipped),
      webTargeted: webPushSubs.length,
      webSent,
      webFailed,
      totalPushSent: fcmResult.successCount + webSent,
      totalPushFailed: fcmResult.failureCount + webFailed,
      staleTokensRemoved,
    };

    const logRow = await prisma.activityLog.create({
      data: {
        actorId: req.postgresAdminId || null,
        actorModel: "Admin",
        action: "admin_push_broadcast",
        targetModel: ownerModel,
        metadata: {
          broadcastId,
          title,
          body,
          type,
          url,
          image,
          audience,
          segment,
          sentBy: {
            id: req.postgresAdminId || req.admin?.id || null,
            name: adminName,
            email: adminEmail,
            role: adminRole,
          },
          stats,
        },
      },
    });

    return res.status(201).json({
      success: true,
      message: `Announcement sent to ${recipients.length} ${audience === "vendors" ? "vendor(s)" : "customer(s)"}.`,
      broadcast: {
        id: logRow.id,
        broadcastId,
        title,
        body,
        type,
        url,
        image,
        audience,
        segment,
        sentBy: logRow.metadata.sentBy,
        stats,
        createdAt: logRow.createdAt,
      },
    });
  } catch (error) {
    console.error("[Broadcast] Send error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to send announcement broadcast",
      error: error.message,
    });
  }
};

/**
 * GET /api/admin/notifications/broadcast/history
 * Returns paginated history of past Admin Announcements/Broadcasts.
 */
export const getBroadcastHistory = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const where = { action: "admin_push_broadcast" };
    const [rows, total] = await Promise.all([
      prisma.activityLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limit,
        skip,
      }),
      prisma.activityLog.count({ where }),
    ]);

    const broadcasts = rows.map((row) => {
      const m = row.metadata || {};
      return {
        id: row.id,
        broadcastId: m.broadcastId || row.id,
        title: m.title || "",
        body: m.body || "",
        type: m.type || "general",
        url: m.url || "/home",
        image: m.image || null,
        audience: m.audience || "customers",
        segment: m.segment || "all",
        sentBy: m.sentBy || { name: "Admin", email: "", role: "admin" },
        stats: m.stats || {
          recipientCount: 0,
          inAppCreated: 0,
          nativeSent: 0,
          webSent: 0,
          totalPushSent: 0,
          totalPushFailed: 0,
        },
        createdAt: row.createdAt,
      };
    });

    return res.json({
      success: true,
      broadcasts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("[Broadcast] History error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load broadcast history",
      error: error.message,
    });
  }
};
