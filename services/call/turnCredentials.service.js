import crypto from "crypto";
import logger from "../../config/logger.js";

const turnLogger = logger.child({ component: "voice-call-turn" });

const DEFAULT_STUN_URLS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
  "stun:stun2.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
];

let meteredCache = {
  iceServers: null,
  expiresAt: 0,
};

let cloudflareCache = {
  iceServers: null,
  expiresAt: 0,
};

let warnedNoTurnInProd = false;

function parseCsvUrls(raw, fallback = []) {
  if (!raw || typeof raw !== "string") return fallback;
  const parsed = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : fallback;
}

function filterValidIceUrls(urls, allowedPrefixes) {
  return urls.filter((url) => {
    if (typeof url !== "string") return false;
    const normalized = url.trim().toLowerCase();
    return allowedPrefixes.some((prefix) => normalized.startsWith(prefix));
  });
}

function classifyRelayCapabilities(iceServers) {
  let hasTurn = false;
  let hasTcpTurn = false;
  let hasTlsTurn = false;

  for (const server of iceServers) {
    const rawUrls = Array.isArray(server?.urls)
      ? server.urls
      : typeof server?.urls === "string"
        ? [server.urls]
        : [];
    for (const rawUrl of rawUrls) {
      const url = String(rawUrl || "").trim().toLowerCase();
      if (url.startsWith("turns:")) {
        hasTurn = true;
        hasTlsTurn = true;
        hasTcpTurn = true;
      } else if (url.startsWith("turn:")) {
        hasTurn = true;
        if (url.includes("transport=tcp")) {
          hasTcpTurn = true;
        }
      }
    }
  }

  return { hasTurn, hasTcpTurn, hasTlsTurn };
}

function generateCoturnEphemeralCredentials(actorId, ttlSeconds) {
  const secret = String(process.env.TURN_SHARED_SECRET || "").trim();
  const urls = filterValidIceUrls(parseCsvUrls(process.env.TURN_URLS), [
    "turn:",
    "turns:",
  ]);
  if (!secret || urls.length === 0) return null;

  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const opaqueActor = crypto
    .createHash("sha256")
    .update(String(actorId || "anon"))
    .digest("hex")
    .slice(0, 16);
  const username = `${expiry}:${opaqueActor}`;
  const credential = crypto
    .createHmac("sha1", secret)
    .update(username)
    .digest("base64");

  return [
    {
      urls,
      username,
      credential,
    },
  ];
}

async function fetchMeteredTurnCredentials() {
  const domain = String(process.env.METERED_DOMAIN || "").trim();
  const apiKey = String(process.env.METERED_API_KEY || "").trim();
  if (!domain || !apiKey) return null;

  const now = Date.now();
  if (meteredCache.iceServers && meteredCache.expiresAt > now) {
    return meteredCache.iceServers;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const cleanDomain = domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const response = await fetch(
      `https://${cleanDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`,
      { signal: controller.signal }
    );
    if (!response.ok) {
      throw new Error(`Metered TURN API returned HTTP ${response.status}`);
    }
    const servers = await response.json();
    if (!Array.isArray(servers) || servers.length === 0) {
      return null;
    }
    const sanitized = servers.filter(
      (entry) =>
        entry &&
        (typeof entry.urls === "string" ||
          (Array.isArray(entry.urls) && entry.urls.length > 0))
    );
    if (sanitized.length === 0) {
      return null;
    }
    meteredCache = {
      iceServers: sanitized,
      expiresAt: now + 5 * 60 * 1000, // Cache for 5 minutes
    };
    return sanitized;
  } catch (err) {
    turnLogger.warn(
      { err: err?.message },
      "Failed to fetch Metered TURN credentials"
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchCloudflareTurnCredentials(ttlSeconds) {
  const tokenId = String(process.env.CLOUDFLARE_TURN_TOKEN_ID || "").trim();
  const apiToken = String(process.env.CLOUDFLARE_TURN_API_TOKEN || "").trim();
  if (!tokenId || !apiToken) return null;

  const now = Date.now();
  if (cloudflareCache.iceServers && cloudflareCache.expiresAt > now) {
    return cloudflareCache.iceServers;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: ttlSeconds }),
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      throw new Error(`Cloudflare TURN API returned HTTP ${response.status}`);
    }
    const payload = await response.json();
    const rawList = Array.isArray(payload?.iceServers)
      ? payload.iceServers
      : payload?.iceServers && typeof payload.iceServers === "object"
        ? [payload.iceServers]
        : [];
    const sanitized = rawList.filter(
      (entry) =>
        entry &&
        (typeof entry.urls === "string" ||
          (Array.isArray(entry.urls) && entry.urls.length > 0))
    );
    if (sanitized.length === 0) return null;

    cloudflareCache = {
      iceServers: sanitized,
      expiresAt: now + Math.min(5 * 60 * 1000, Math.max(60_000, (ttlSeconds - 60) * 1000)),
    };
    return sanitized;
  } catch (err) {
    turnLogger.warn(
      { err: err?.message },
      "Failed to fetch Cloudflare TURN credentials"
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function getStaticTurnCredentials() {
  const urls = filterValidIceUrls(parseCsvUrls(process.env.TURN_URLS), [
    "turn:",
    "turns:",
  ]);
  const username = String(process.env.TURN_USERNAME || "").trim();
  const credential = String(process.env.TURN_CREDENTIAL || "").trim();
  if (urls.length === 0 || !username || !credential) return null;

  return [
    {
      urls,
      username,
      credential,
    },
  ];
}

/**
 * Returns short-lived ICE server configuration (STUN + TURN) for an authenticated caller/callee.
 * Never hardcodes TURN secrets in frontend bundles or logs sensitive credentials.
 */
export async function getIceServersForActor(actorId) {
  const ttlSeconds = Math.max(
    120,
    Math.min(3600, Number(process.env.TURN_TTL_SECONDS) || 1800)
  );
  const rawStunUrls = parseCsvUrls(process.env.STUN_URLS, DEFAULT_STUN_URLS);
  const stunUrls = filterValidIceUrls(rawStunUrls, ["stun:", "stuns:"]);
  const iceServers = [{ urls: stunUrls.length > 0 ? stunUrls : DEFAULT_STUN_URLS }];
  let provider = "stun_only";

  // Priority 1: Coturn HMAC ephemeral credentials (recommended self-hosted open-source)
  const coturn = generateCoturnEphemeralCredentials(actorId, ttlSeconds);
  if (coturn) {
    iceServers.push(...coturn);
    provider = "coturn";
  } else {
    // Priority 2: Cloudflare Realtime TURN (1 TB/month free tier, global anycast)
    const cloudflare = await fetchCloudflareTurnCredentials(ttlSeconds);
    if (cloudflare) {
      iceServers.push(...cloudflare);
      provider = "cloudflare";
    } else {
      // Priority 3: Metered.ca managed TURN API
      const metered = await fetchMeteredTurnCredentials();
      if (metered) {
        iceServers.push(...metered);
        provider = "metered";
      } else {
        // Priority 4: Static TURN credentials via server env vars
        const staticTurn = getStaticTurnCredentials();
        if (staticTurn) {
          iceServers.push(...staticTurn);
          provider = "static";
        }
      }
    }
  }

  const { hasTurn, hasTcpTurn, hasTlsTurn } = classifyRelayCapabilities(iceServers);

  if (!hasTurn && process.env.NODE_ENV === "production" && !warnedNoTurnInProd) {
    warnedNoTurnInProd = true;
    turnLogger.warn(
      "No TURN relay servers configured; calls behind restrictive mobile NATs/firewalls may fail to connect"
    );
  }

  const configuredPolicy = String(process.env.ICE_TRANSPORT_POLICY || "all")
    .trim()
    .toLowerCase();
  const iceTransportPolicy =
    hasTurn && configuredPolicy === "relay" ? "relay" : "all";

  return {
    iceServers,
    ttlSeconds,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    hasTurn,
    hasTcpTurn,
    hasTlsTurn,
    provider,
    iceTransportPolicy,
  };
}
