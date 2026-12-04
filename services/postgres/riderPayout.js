export const DEFAULT_RIDER_PAYOUT_CONFIG = Object.freeze({
  riderSplitMode: "ownership_tiers",
  companyFleetUsageSharePct: 20,
  companyFleetRiderCommissionPct: 10,
  independentRiderCommissionPct: 10,
  riderPayoutType: "flat",
  riderPayoutValue: 600,
  riderFixedPayout: 600,
});

const clampPct = (value, fallback) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(100, Math.max(0, num));
};

export const normalizeVehicleOwnership = (ownership) => {
  const normalized = String(ownership || "own").trim().toLowerCase();
  return normalized === "platform" || normalized === "company" ? "platform" : "own";
};

export const normalizeRiderPayoutConfig = (config = {}) => {
  const hasExplicitLegacyMode =
    config.riderSplitMode === "legacy" ||
    (!config.riderSplitMode &&
      config.companyFleetUsageSharePct === undefined &&
      config.companyFleetRiderCommissionPct === undefined &&
      config.independentRiderCommissionPct === undefined &&
      (config.riderPayoutType !== undefined || config.riderPayoutValue !== undefined || config.riderFixedPayout !== undefined));

  const riderSplitMode = hasExplicitLegacyMode ? "legacy" : "ownership_tiers";
  const riderPayoutType = config.riderPayoutType === "percentage" ? "percentage" : "flat";
  const fallback = DEFAULT_RIDER_PAYOUT_CONFIG.riderPayoutValue;
  const rawValue = config.riderPayoutValue ?? config.riderFixedPayout ?? fallback;
  const numericValue = Number(rawValue);
  const riderPayoutValue = Number.isFinite(numericValue) ? Math.max(0, numericValue) : fallback;

  const companyFleetUsageSharePct = clampPct(
    config.companyFleetUsageSharePct,
    DEFAULT_RIDER_PAYOUT_CONFIG.companyFleetUsageSharePct
  );
  const companyFleetRiderCommissionPct = clampPct(
    config.companyFleetRiderCommissionPct,
    DEFAULT_RIDER_PAYOUT_CONFIG.companyFleetRiderCommissionPct
  );
  const totalCompanyPlatformPct = Math.min(100, companyFleetUsageSharePct + companyFleetRiderCommissionPct);
  const effectiveCompanyCommissionPct = Math.max(0, totalCompanyPlatformPct - companyFleetUsageSharePct);
  const independentRiderCommissionPct = clampPct(
    config.independentRiderCommissionPct,
    DEFAULT_RIDER_PAYOUT_CONFIG.independentRiderCommissionPct
  );

  return {
    riderSplitMode,
    companyFleetUsageSharePct,
    companyFleetRiderCommissionPct: effectiveCompanyCommissionPct,
    companyFleetPlatformTotalPct: totalCompanyPlatformPct,
    companyFleetRiderPayoutPct: Number((100 - totalCompanyPlatformPct).toFixed(2)),
    independentRiderCommissionPct,
    independentRiderPayoutPct: Number((100 - independentRiderCommissionPct).toFixed(2)),
    riderPayoutType,
    riderPayoutValue: riderPayoutType === "percentage" ? Math.min(100, riderPayoutValue) : riderPayoutValue,
  };
};

/**
 * Computes exact kobo delivery revenue split for a completed delivery.
 * Guarantees: riderPayoutKobo + fleetUsageShareKobo + riderCommissionKobo === fee (no rounding drift).
 *
 * Ownership Tiers (default):
 *   - platform (company-owned motorcycle/bicycle): 20% fleet usage + 10% commission = 30% platform / 70% rider
 *   - own (independent rider): 0% fleet usage + 10% commission = 10% platform / 90% rider
 */
export const calculateDeliveryRevenueSplitKobo = (deliveryFeeKobo, config = {}, vehicleOwnership = "own") => {
  const fee = Math.max(0, Math.round(Number(deliveryFeeKobo) || 0));
  const ownership = normalizeVehicleOwnership(vehicleOwnership);
  const normalized = normalizeRiderPayoutConfig(config);

  if (fee === 0) {
    return {
      deliveryFeeKobo: 0,
      vehicleOwnership: ownership,
      splitMode: normalized.riderSplitMode,
      riderPayoutKobo: 0,
      fleetUsageShareKobo: 0,
      riderCommissionKobo: 0,
      platformDeliveryTotalKobo: 0,
      fleetUsageSharePct: ownership === "platform" ? normalized.companyFleetUsageSharePct : 0,
      riderCommissionPct: ownership === "platform"
        ? normalized.companyFleetRiderCommissionPct
        : normalized.independentRiderCommissionPct,
      riderPayoutPct: ownership === "platform"
        ? normalized.companyFleetRiderPayoutPct
        : normalized.independentRiderPayoutPct,
    };
  }

  if (normalized.riderSplitMode === "legacy") {
    const configuredPayout = normalized.riderPayoutType === "percentage"
      ? Math.round((fee * normalized.riderPayoutValue) / 100)
      : Math.round(normalized.riderPayoutValue * 100);
    const riderPayoutKobo = Math.max(0, Math.min(fee, configuredPayout));
    const platformDeliveryTotalKobo = fee - riderPayoutKobo;
    return {
      deliveryFeeKobo: fee,
      vehicleOwnership: ownership,
      splitMode: "legacy",
      riderPayoutKobo,
      fleetUsageShareKobo: 0,
      riderCommissionKobo: platformDeliveryTotalKobo,
      platformDeliveryTotalKobo,
      fleetUsageSharePct: 0,
      riderCommissionPct: Number(((platformDeliveryTotalKobo / fee) * 100).toFixed(2)),
      riderPayoutPct: Number(((riderPayoutKobo / fee) * 100).toFixed(2)),
    };
  }

  if (ownership === "platform") {
    const fleetUsageShareKobo = Math.min(fee, Math.round((fee * normalized.companyFleetUsageSharePct) / 100));
    const maxRemainingForComm = fee - fleetUsageShareKobo;
    const riderCommissionKobo = Math.min(
      maxRemainingForComm,
      Math.round((fee * normalized.companyFleetRiderCommissionPct) / 100)
    );
    const platformDeliveryTotalKobo = fleetUsageShareKobo + riderCommissionKobo;
    const riderPayoutKobo = fee - platformDeliveryTotalKobo;
    return {
      deliveryFeeKobo: fee,
      vehicleOwnership: "platform",
      splitMode: "ownership_tiers",
      riderPayoutKobo,
      fleetUsageShareKobo,
      riderCommissionKobo,
      platformDeliveryTotalKobo,
      fleetUsageSharePct: normalized.companyFleetUsageSharePct,
      riderCommissionPct: normalized.companyFleetRiderCommissionPct,
      riderPayoutPct: normalized.companyFleetRiderPayoutPct,
    };
  }

  const riderCommissionKobo = Math.min(fee, Math.round((fee * normalized.independentRiderCommissionPct) / 100));
  const riderPayoutKobo = fee - riderCommissionKobo;
  return {
    deliveryFeeKobo: fee,
    vehicleOwnership: "own",
    splitMode: "ownership_tiers",
    riderPayoutKobo,
    fleetUsageShareKobo: 0,
    riderCommissionKobo,
    platformDeliveryTotalKobo: riderCommissionKobo,
    fleetUsageSharePct: 0,
    riderCommissionPct: normalized.independentRiderCommissionPct,
    riderPayoutPct: normalized.independentRiderPayoutPct,
  };
};

// PostgreSQL monetary columns are kobo; admin configuration is entered in naira
// for legacy flat payouts and as percentage values for ownership tiers.
export const calculateRiderPayoutKobo = (deliveryFeeKobo, config = {}, vehicleOwnership = "own") =>
  calculateDeliveryRevenueSplitKobo(deliveryFeeKobo, config, vehicleOwnership).riderPayoutKobo;

export const calculateRiderPayoutNaira = (deliveryFeeKobo, config = {}, vehicleOwnership = "own") =>
  calculateRiderPayoutKobo(deliveryFeeKobo, config, vehicleOwnership) / 100;

export const describeRiderPayout = (config = {}) => {
  const normalized = normalizeRiderPayoutConfig(config);
  if (normalized.riderSplitMode === "ownership_tiers") {
    return `Company Fleet: ${normalized.companyFleetRiderPayoutPct}% Rider / ${normalized.companyFleetUsageSharePct}% Fleet + ${normalized.companyFleetRiderCommissionPct}% Comm. | Independent: ${normalized.independentRiderPayoutPct}% Rider / ${normalized.independentRiderCommissionPct}% Comm.`;
  }
  return normalized.riderPayoutType === "percentage"
    ? `${normalized.riderPayoutValue}% of collected delivery fee`
    : `₦${normalized.riderPayoutValue} flat per platform delivery`;
};
