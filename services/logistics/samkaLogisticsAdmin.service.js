const SOURCE = "MelaChow";

const config = () => {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  const adminKey = String(process.env.SAMKA_LOGISTICS_SOURCE_ADMIN_KEY || "");
  if (!baseUrl || !adminKey) throw new Error("Samka source-admin integration is not configured");
  return { baseUrl, adminKey };
};

const extractUpstreamMessage = (payload) => {
  if (!payload || typeof payload !== "object") return null;
  if (payload.detail) return String(payload.detail);
  if (payload.message) return String(payload.message);
  if (payload.error && typeof payload.error === "string") return payload.error;
  if (payload.errors && typeof payload.errors === "object") {
    const first = Object.values(payload.errors).flat().find(Boolean);
    if (first) return String(first);
  }
  return payload.title ? String(payload.title) : null;
};

const send = async (method, path, adminId, body) => {
  const { baseUrl, adminKey } = config();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.SAMKA_LOGISTICS_TIMEOUT_MS || 10000));
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Logistics-Source-Admin-Key": adminKey,
        "X-Source-Admin-Id": String(adminId),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text || null; }
    if (!response.ok) {
      const upstreamMessage = extractUpstreamMessage(payload);
      const error = new Error(
        upstreamMessage
          ? `Samka Logistics admin request failed (${response.status}): ${upstreamMessage}`
          : `Samka Logistics admin request failed with status ${response.status}`
      );
      error.status = response.status;
      error.responseBody = payload;
      throw error;
    }
    return payload;
  } finally { clearTimeout(timeout); }
};

const query = (params = {}) => {
  const values = new URLSearchParams({ source: SOURCE });
  Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== null && value !== "") values.set(key, String(value)); });
  return values.toString();
};

const normalizeCommissionMode = (mode) => {
  const value = String(mode || "").trim().toLowerCase();
  if (value === "fixed") return "Fixed";
  if (value === "percentage") return "Percentage";
  const error = new Error("commissionMode must be 'Fixed' or 'Percentage'");
  error.status = 400;
  throw error;
};

const normalizeCommissionValue = (mode, rawValue) => {
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value < 0) {
    const error = new Error("commissionValue must be a non-negative number");
    error.status = 400;
    throw error;
  }
  if (mode === "Percentage" && value > 100) {
    const error = new Error("Percentage commissionValue cannot exceed 100");
    error.status = 400;
    throw error;
  }
  return value;
};

const sendPublic = async (method, path, body) => {
  const baseUrl = String(process.env.SAMKA_LOGISTICS_BASE_URL || "").replace(/\/$/, "");
  if (!baseUrl) throw new Error("Samka Logistics base URL is not configured");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.SAMKA_LOGISTICS_TIMEOUT_MS || 10000));
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text || null; }
    if (!response.ok) {
      const upstreamMessage = extractUpstreamMessage(payload);
      const error = new Error(
        upstreamMessage
          ? `Samka Logistics request failed (${response.status}): ${upstreamMessage}`
          : `Samka Logistics request failed with status ${response.status}`
      );
      error.status = response.status;
      error.responseBody = payload;
      throw error;
    }
    return payload;
  } finally { clearTimeout(timeout); }
};

export const samkaLogisticsAdmin = {
  getBanks: () => sendPublic("GET", "/api/rider-auth/banks"),
  resolveBankAccount: ({ accountNumber, bankCode } = {}) => {
    const cleanAccount = String(accountNumber || "").trim();
    const cleanBankCode = String(bankCode || "").trim();
    if (!/^[0-9]{10}$/.test(cleanAccount)) {
      const error = new Error("Account number must be exactly 10 digits");
      error.status = 400;
      throw error;
    }
    if (!cleanBankCode) {
      const error = new Error("Bank code is required");
      error.status = 400;
      throw error;
    }
    return sendPublic("POST", "/api/rider-auth/bank-account/resolve", {
      accountNumber: cleanAccount,
      bankCode: cleanBankCode,
    });
  },
  verifyRiderEmail: async ({ email, code } = {}) => {
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanCode = String(code || "").replace(/\D/g, "");
    if (!cleanEmail || !cleanEmail.includes("@")) {
      const error = new Error("A valid rider email is required");
      error.status = 400;
      throw error;
    }
    if (!/^[0-9]{6}$/.test(cleanCode)) {
      const error = new Error("Verification code must be 6 digits");
      error.status = 400;
      throw error;
    }
    await sendPublic("POST", "/api/rider-auth/verify-email", {
      email: cleanEmail,
      code: cleanCode,
    });
    return { verified: true, email: cleanEmail };
  },
  resendRiderVerification: async ({ email } = {}) => {
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      const error = new Error("A valid rider email is required");
      error.status = 400;
      throw error;
    }
    await sendPublic("POST", "/api/rider-auth/resend-email-verification", {
      email: cleanEmail,
      code: "",
    });
    return { sent: true, email: cleanEmail };
  },
  listRiders: (adminId, params) => send("GET", `/api/source-admin/riders?${query(params)}`, adminId),
  createRider: (adminId, payload = {}) => {
    const rider = payload?.rider && typeof payload.rider === "object" ? payload.rider : null;
    if (!rider) {
      const error = new Error("A rider registration object is required");
      error.status = 400;
      throw error;
    }
    const commissionMode = normalizeCommissionMode(payload.commissionMode);
    const commissionValue = normalizeCommissionValue(commissionMode, payload.commissionValue);
    return send("POST", `/api/source-admin/riders?${query()}`, adminId, {
      rider,
      commissionMode,
      commissionValue,
    });
  },
  getFleetRevenue: (adminId, params) => send("GET", `/api/source-admin/fleet-revenue?${query(params)}`, adminId),
  getRider: (adminId, riderId) => send("GET", `/api/source-admin/riders/${encodeURIComponent(riderId)}?${query()}`, adminId),
  getRiderDeliveries: (adminId, riderId, params) => send("GET", `/api/source-admin/riders/${encodeURIComponent(riderId)}/deliveries?${query(params)}`, adminId),
  getRiderWallet: (adminId, riderId) => send("GET", `/api/source-admin/riders/${encodeURIComponent(riderId)}/wallet?${query()}`, adminId),
  getRiderLedger: (adminId, riderId, params) => send("GET", `/api/source-admin/riders/${encodeURIComponent(riderId)}/ledger?${query(params)}`, adminId),
  getRiderWithdrawals: (adminId, riderId, params) => send("GET", `/api/source-admin/riders/${encodeURIComponent(riderId)}/withdrawals?${query(params)}`, adminId),
  approveRider: (adminId, riderId) => send("POST", `/api/source-admin/riders/${encodeURIComponent(riderId)}/approve?${query()}`, adminId),
  rejectRider: (adminId, riderId, reason) => send("POST", `/api/source-admin/riders/${encodeURIComponent(riderId)}/reject?${query()}`, adminId, { reason }),
  suspendRider: (adminId, riderId, reason) => send("POST", `/api/source-admin/riders/${encodeURIComponent(riderId)}/suspend?${query()}`, adminId, reason ? { reason } : undefined),
  getDelivery: (adminId, deliveryId) => send("GET", `/api/source-admin/deliveries/${encodeURIComponent(deliveryId)}?${query()}`, adminId),
  cancelDelivery: (adminId, deliveryId, reason) => send("POST", `/api/source-admin/deliveries/${encodeURIComponent(deliveryId)}/cancel?${query()}`, adminId, String(reason || "Cancelled by MelaChow admin")),
  reassignDelivery: (adminId, deliveryId, riderId, reason) => send("POST", `/api/source-admin/deliveries/${encodeURIComponent(deliveryId)}/reassign?${query()}`, adminId, { riderId, reason }),
};
