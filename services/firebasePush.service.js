import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";

const APP_NAME = "melachow-staging-fcm";
let messagingClient;
let warnedMissingCredentials = false;

function getMessagingClient() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    if (!warnedMissingCredentials) {
      console.warn("[FCM] Firebase service-account credentials are not configured; native push is disabled.");
      warnedMissingCredentials = true;
    }
    return null;
  }

  if (messagingClient) return messagingClient;
  const existing = getApps().find((app) => app.name === APP_NAME);
  const credential = serviceAccountJson ? cert(JSON.parse(serviceAccountJson)) : applicationDefault();
  const app = existing || initializeApp({ credential }, APP_NAME);
  messagingClient = getMessaging(app);
  return messagingClient;
}

export async function sendFirebasePush(token, payload) {
  const messaging = getMessagingClient();
  if (!messaging) return false;

  const data = Object.fromEntries(Object.entries(payload.data || {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]));

  await messaging.send({
    token,
    notification: { title: payload.title || "MelaChow", body: payload.body || "" },
    data,
    android: { priority: "high", notification: { channelId: "melachow_order_updates_v1", tag: payload.tag } },
  });
  return true;
}

/**
 * Send a high-priority data-only FCM message for vendor incoming orders.
 * Data-only payloads wake VendorAlarmFirebaseMessagingService.onMessageReceived()
 * even when the Android app is backgrounded, locked, or terminated so the kitchen
 * alarm rings loudly on USAGE_ALARM until accepted or silenced.
 */
export async function sendVendorOrderAlarmFirebasePush(token, payload = {}) {
  const messaging = getMessagingClient();
  if (!messaging || !token) return false;

  const rawData = {
    ...(payload.data || {}),
    type: payload.type || payload.data?.type || "vendor_new_order",
    title: payload.title || "New Order Received!",
    body: payload.body || "A customer just placed an order. Open MelaChow Vendor now to accept.",
    url: payload.url || payload.data?.url || "/vendors/order",
    route: payload.url || payload.data?.url || "/vendors/order",
    alarm: "true",
    channelId: "melachow_vendor_order_alarm_v1",
    durationMs: String(Number(payload.durationMs) || 60000),
  };

  const data = Object.fromEntries(
    Object.entries(rawData)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
  );

  await messaging.send({
    token,
    data,
    android: {
      priority: "high",
      ttl: 120000,
    },
    apns: {
      headers: { "apns-priority": "10" },
      payload: {
        aps: {
          alert: { title: rawData.title, body: rawData.body },
          sound: "vendor_order_alarm.wav",
          "content-available": 1,
        },
      },
    },
  });
  return true;
}

/**
 * Send a high-priority data-only FCM message to stop an active vendor order alarm
 * (e.g. when a pending order is cancelled before acceptance).
 */
export async function sendVendorOrderDismissFirebasePush(token, payload = {}) {
  const messaging = getMessagingClient();
  if (!messaging || !token) return false;

  const rawData = {
    ...(payload.data || {}),
    type: payload.type || payload.data?.type || "vendor_order_cancelled",
    title: payload.title || "Order Cancelled",
    body: payload.body || "A pending order was cancelled.",
    url: payload.url || payload.data?.url || "/vendors/order",
    dismissAlarm: "true",
  };

  const data = Object.fromEntries(
    Object.entries(rawData)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
  );

  await messaging.send({
    token,
    data,
    android: {
      priority: "high",
      ttl: 60000,
    },
  });
  return true;
}

/**
 * Send a high-priority data-only FCM message for incoming/cancelled VoIP calls.
 * Data-only payloads invoke FirebaseMessagingService.onMessageReceived() even
 * when the Android app is backgrounded or terminated, allowing native full-screen
 * incoming call UI and CallStyle notifications without duplicate system banners.
 */
export async function sendIncomingCallFirebasePush(token, payload = {}) {
  const messaging = getMessagingClient();
  if (!messaging || !token) return false;

  const data = Object.fromEntries(
    Object.entries(payload)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : String(value)])
  );

  const ttlMs = Math.max(5000, Math.min(60000, Number(payload.ttlMs) || 35000));

  await messaging.send({
    token,
    data,
    android: {
      priority: "high",
      ttl: ttlMs,
    },
    apns: {
      headers: {
        "apns-priority": "10",
        "apns-expiration": String(Math.floor((Date.now() + ttlMs) / 1000)),
      },
      payload: {
        aps: {
          "content-available": 1,
          sound: "default",
        },
      },
    },
  });
  return true;
}

const INVALID_FCM_ERROR_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
  "messaging/mismatched-credential",
]);

/**
 * Send an announcement / broadcast push notification to many FCM tokens in batches of 500.
 * Returns { successCount, failureCount, invalidTokens, skipped }.
 */
export async function sendFirebaseMulticastPush(tokens = [], payload = {}) {
  const uniqueTokens = [...new Set((tokens || []).map((t) => String(t || "").trim()).filter(Boolean))];
  if (uniqueTokens.length === 0) {
    return { successCount: 0, failureCount: 0, invalidTokens: [], skipped: false };
  }

  const messaging = getMessagingClient();
  if (!messaging) {
    return { successCount: 0, failureCount: 0, invalidTokens: [], skipped: true };
  }

  const data = Object.fromEntries(
    Object.entries(payload.data || {})
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
  );

  const notification = {
    title: payload.title || "MelaChow",
    body: payload.body || "",
    ...(payload.image ? { imageUrl: payload.image } : {}),
  };

  let successCount = 0;
  let failureCount = 0;
  const invalidTokens = [];
  const BATCH_SIZE = 500;

  for (let i = 0; i < uniqueTokens.length; i += BATCH_SIZE) {
    const batch = uniqueTokens.slice(i, i + BATCH_SIZE);
    try {
      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification,
        data,
        android: {
          priority: "high",
          notification: {
            channelId: "melachow_order_updates_v1",
            ...(payload.tag ? { tag: payload.tag } : {}),
            ...(payload.image ? { imageUrl: payload.image } : {}),
          },
        },
        apns: {
          headers: { "apns-priority": "10" },
          payload: {
            aps: {
              sound: "default",
              "mutable-content": 1,
            },
          },
          ...(payload.image ? { fcmOptions: { imageUrl: payload.image } } : {}),
        },
      });

      successCount += response.successCount || 0;
      failureCount += response.failureCount || 0;

      (response.responses || []).forEach((res, idx) => {
        if (!res.success) {
          const code = res.error?.code || "";
          if (INVALID_FCM_ERROR_CODES.has(code)) {
            invalidTokens.push(batch[idx]);
          }
        }
      });
    } catch (err) {
      console.error("[FCM] sendEachForMulticast batch failed:", err?.message || err);
      failureCount += batch.length;
    }
  }

  return { successCount, failureCount, invalidTokens, skipped: false };
}
