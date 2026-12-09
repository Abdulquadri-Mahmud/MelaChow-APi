import { calculateDeliveryRevenueSplitKobo } from "../postgres/riderPayout.js";

export const calculateSamkaNetFeeSplit = (grossFeeKobo, platformConfig = {}) => {
  const safeFeeKobo = Math.max(0, Math.round(Number(grossFeeKobo) || 0));
  const split = calculateDeliveryRevenueSplitKobo(safeFeeKobo, platformConfig || {}, "own");
  const melachowCommissionKobo = Math.max(0, Math.min(safeFeeKobo, Number(split.platformDeliveryTotalKobo || 0)));
  const riderFeeKobo = Math.max(0, safeFeeKobo - melachowCommissionKobo);
  return {
    grossFeeKobo: safeFeeKobo,
    melachowCommissionKobo,
    riderFeeKobo,
    riderFeeNaira: Number((riderFeeKobo / 100).toFixed(2)),
    melachowCommissionNaira: Number((melachowCommissionKobo / 100).toFixed(2)),
    commissionPct: split.riderCommissionPct,
  };
};
