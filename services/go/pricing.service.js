import prisma from "../../config/prisma.js";
import { getPostgisDistanceBetweenPoints } from "../postgres/geography.js";
import {
  calculateDistanceDeliveryFee,
  getGlobalDeliveryConfig,
} from "../deliveryPricing.service.js";
import { evaluateStoreOpenStatus } from "./fulfillmentSource.service.js";
import { ensureGoPricingSchema } from "./goSchemaEnsure.js";

const requiredPolicyFields = ["baseFee", "includedDistanceMeters", "perKilometerFee", "minimumFee", "maximumFee", "serviceFee"];
const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function evaluateGoSendOpenStatus(policy) {
  const openTime = HHMM_REGEX.test(String(policy?.openTime || "")) ? String(policy.openTime) : "08:00";
  const closeTime = HHMM_REGEX.test(String(policy?.closeTime || "")) ? String(policy.closeTime) : "19:00";
  const scheduleType = policy?.scheduleType === "weekly" ? "weekly" : "daily";
  const openDays = Array.isArray(policy?.openDays)
    ? policy.openDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [0, 1, 2, 3, 4, 5, 6];
  const normalizedDays = openDays.length > 0 ? openDays : [0, 1, 2, 3, 4, 5, 6];
  const enforceOperatingHours = policy?.enforceOperatingHours !== false;
  const isManuallyClosed = Boolean(policy?.isManuallyClosed);
  const isEnabled = Boolean(policy?.isEnabled);

  if (!isEnabled) {
    return {
      isOpen: false,
      isEnabled: false,
      statusLabel: "Unavailable",
      nextOpenText: "MelaChow Go Send is temporarily unavailable right now.",
      openTime,
      closeTime,
      scheduleType,
      openDays: normalizedDays,
      enforceOperatingHours,
      isManuallyClosed,
    };
  }

  if (!enforceOperatingHours && !isManuallyClosed) {
    return {
      isOpen: true,
      isEnabled: true,
      statusLabel: "Open 24/7",
      nextOpenText: "Available anytime",
      openTime,
      closeTime,
      scheduleType,
      openDays: normalizedDays,
      enforceOperatingHours: false,
      isManuallyClosed: false,
    };
  }

  const evaluated = evaluateStoreOpenStatus({
    openTime,
    closeTime,
    scheduleType,
    openDays: normalizedDays,
    isManuallyClosed,
  });

  return {
    ...evaluated,
    isEnabled: true,
    openDays: normalizedDays,
    enforceOperatingHours,
    isManuallyClosed,
  };
}

export async function getGoPricingPolicy(service) {
  await ensureGoPricingSchema();
  const policy = await prisma.goPricingPolicy.findUnique({ where: { service } });
  if (!policy?.isEnabled || requiredPolicyFields.some((key) => policy[key] === null || policy[key] === undefined)) {
    const error = new Error(
      `MelaChow Go ${service === "SEND" ? "Send" : "Shop"} is temporarily unavailable right now. Please check back shortly.`
    );
    error.statusCode = 503;
    error.reasonCode = "pricing_policy_disabled";
    throw error;
  }
  if (policy.maximumFee < policy.minimumFee || policy.perKilometerFee < 0n || policy.serviceFee < 0n) {
    const error = new Error("The Go pricing policy is invalid. Contact support.");
    error.statusCode = 503;
    throw error;
  }
  return policy;
}

/**
 * Calculates Go Shop & Go Send delivery fees using the exact same
 * distance pricing engine as Food Service (`calculateDistanceDeliveryFee`
 * in services/deliveryPricing.service.js): 0.5 km step rounding,
 * included-distance boundary rule, and min/max clamping.
 */
export async function quoteGoDelivery({ service, origin, destination }) {
  const [policy, foodDeliveryConfig] = await Promise.all([
    getGoPricingPolicy(service),
    getGlobalDeliveryConfig().catch(() => ({})),
  ]);
  const distanceMeters = await getPostgisDistanceBetweenPoints(origin, destination);
  if (!Number.isInteger(distanceMeters) || distanceMeters < 0) {
    const error = new Error("A route distance could not be calculated. Please try again later.");
    error.statusCode = 503;
    throw error;
  }

  const includedMeters = Number(policy.includedDistanceMeters || 0);
  const includedDistanceKm = includedMeters / 1000;
  const baseFeeNaira = Number(policy.baseFee || 0n) / 100;
  const additionalFeePerKmNaira = Number(policy.perKilometerFee || 0n) / 100;
  const minimumFeeNaira = Number(policy.minimumFee || 0n) / 100;
  const maximumFeeNaira = Number(policy.maximumFee || 0n) / 100;

  const calculated = calculateDistanceDeliveryFee(distanceMeters, {
    baseFeeNaira,
    includedDistanceKm,
    additionalFeePerKmNaira,
    minimumFeeNaira,
    maximumFeeNaira,
    roundingMode: foodDeliveryConfig?.roundingMode || "nearest",
    roundingStepKm: Number(foodDeliveryConfig?.roundingStepKm) > 0 ? Number(foodDeliveryConfig.roundingStepKm) : 0.5,
  });

  const deliveryFee = BigInt(Math.max(0, Math.round(Number(calculated.deliveryFeeKobo || 0))));
  const extraKm = Math.max(0, Number(calculated.billableDistanceKm || 0) - includedDistanceKm);
  const distanceCharge = BigInt(Math.max(0, Math.round(extraKm * additionalFeePerKmNaira * 100)));

  return {
    service,
    distanceMeters,
    distanceKm: calculated.distanceKm,
    billableDistanceKm: calculated.billableDistanceKm,
    deliveryFeeKobo: deliveryFee,
    serviceFeeKobo: policy.serviceFee,
    totalKobo: deliveryFee + policy.serviceFee,
    policyVersion: policy.updatedAt.toISOString(),
    breakdown: {
      baseFeeKobo: String(policy.baseFee),
      includedDistanceMeters: includedMeters,
      billableKilometers: calculated.billableDistanceKm,
      perKilometerFeeKobo: String(policy.perKilometerFee),
      distanceChargeKobo: String(distanceCharge),
      deliveryFeeKobo: String(deliveryFee),
      serviceFeeKobo: String(policy.serviceFee),
      totalKobo: String(deliveryFee + policy.serviceFee),
    },
  };
}
