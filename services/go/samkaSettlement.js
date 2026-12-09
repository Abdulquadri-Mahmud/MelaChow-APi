const moneyToKobo = (value, label) => {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > Number.MAX_SAFE_INTEGER / 100) {
    throw new Error(`Samka completion callback contains an invalid ${label}.`);
  }
  return BigInt(Math.round(parsed * 100));
};

const firstPresent = (...values) => values.find((value) => value != null && value !== "");

export const normalizeGoSamkaSettlement = (data = {}) => {
  const rawFinalFee = firstPresent(data.finalFee, data.final_fee);
  const dispatchCostKobo = moneyToKobo(rawFinalFee, "finalFee");
  const riderEarningKobo = moneyToKobo(
    firstPresent(data.riderEarning, data.estimatedEarning),
    "riderEarning"
  );
  const riderCommissionKobo = moneyToKobo(data.riderCommission, "riderCommission");
  const fleetCommissionKobo = moneyToKobo(
    firstPresent(data.fleetCommissionAmount, data.fleetCommission),
    "fleetCommissionAmount"
  );

  const confirmedDispatchCostKobo =
    dispatchCostKobo ??
    (riderEarningKobo != null && riderCommissionKobo != null && fleetCommissionKobo != null
      ? riderEarningKobo + riderCommissionKobo + fleetCommissionKobo
      : null);

  return {
    ...(confirmedDispatchCostKobo != null
      ? { dispatchCostKobo: confirmedDispatchCostKobo, costConfirmedAt: new Date() }
      : {}),
    ...(riderEarningKobo != null ? { riderEarningKobo } : {}),
    ...(riderCommissionKobo != null ? { riderCommissionKobo } : {}),
    ...(fleetCommissionKobo != null ? { fleetCommissionKobo } : {}),
  };
};

export const calculateGoDeliveryMarginKobo = ({
  deliveryFeeKobo,
  dispatchCostKobo,
  riderEarningKobo,
  riderCommissionKobo,
  fleetCommissionKobo,
}) => {
  if (dispatchCostKobo == null) return null;
  if (riderEarningKobo != null && riderCommissionKobo != null) {
    return deliveryFeeKobo - riderEarningKobo - riderCommissionKobo;
  }
  return deliveryFeeKobo - dispatchCostKobo + (fleetCommissionKobo ?? 0n);
};
