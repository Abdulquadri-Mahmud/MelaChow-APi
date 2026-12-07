import prisma from "../../config/prisma.js";
import { getPostgisDistanceBetweenPoints } from "../postgres/geography.js";

const requiredPolicyFields = ["baseFee", "includedDistanceMeters", "perKilometerFee", "minimumFee", "maximumFee", "serviceFee"];

export async function getGoPricingPolicy(service) {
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

export async function quoteGoDelivery({ service, origin, destination }) {
  const policy = await getGoPricingPolicy(service);
  const distanceMeters = await getPostgisDistanceBetweenPoints(origin, destination);
  if (!Number.isInteger(distanceMeters) || distanceMeters < 0) {
    const error = new Error("A route distance could not be calculated. Please try again later.");
    error.statusCode = 503;
    throw error;
  }

  const included = Number(policy.includedDistanceMeters);
  const additionalMeters = Math.max(0, distanceMeters - included);
  const billableKilometers = Math.ceil(additionalMeters / 1000);
  const base = policy.baseFee;
  const distanceCharge = BigInt(billableKilometers) * policy.perKilometerFee;
  let deliveryFee = base + distanceCharge;
  if (deliveryFee < policy.minimumFee) deliveryFee = policy.minimumFee;
  if (deliveryFee > policy.maximumFee) deliveryFee = policy.maximumFee;

  return {
    service,
    distanceMeters,
    deliveryFeeKobo: deliveryFee,
    serviceFeeKobo: policy.serviceFee,
    totalKobo: deliveryFee + policy.serviceFee,
    policyVersion: policy.updatedAt.toISOString(),
    breakdown: {
      baseFeeKobo: String(base),
      includedDistanceMeters: included,
      billableKilometers,
      perKilometerFeeKobo: String(policy.perKilometerFee),
      distanceChargeKobo: String(distanceCharge),
      deliveryFeeKobo: String(deliveryFee),
      serviceFeeKobo: String(policy.serviceFee),
      totalKobo: String(deliveryFee + policy.serviceFee),
    },
  };
}
