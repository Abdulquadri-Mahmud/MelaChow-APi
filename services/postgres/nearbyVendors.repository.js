import prisma from "../../config/prisma.js";
import { getGlobalDeliveryConfig, quoteVendorDelivery } from "../deliveryPricing.service.js";
import { getPostgisDistancesFromAddress, getPostgisNearbyVendorIds } from "./geography.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const idOf = (row) => row?.legacyMongoId || row?.id;
const hasCoord = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
const isValidLatLng = (lat, lng) => hasCoord(lat) && hasCoord(lng) && Number(lat) >= -90 && Number(lat) <= 90 && Number(lng) >= -180 && Number(lng) <= 180;
const stateNames = (value) => {
  const raw = String(value || "").trim();
  const short = raw.replace(/\s+state$/i, "").trim();
  return [...new Set([raw, short, short ? `${short} State` : ""].filter(Boolean))];
};

export const nearbyVendorsRepository = {
  async list({ city, state, addressId, userId, lat, lng }) {
    const now = new Date();
    const addressToken = addressId ? String(addressId).trim() : "";
    const savedAddress = addressToken
      ? await prisma.userAddress.findFirst({
          where: {
            ...(uuidPattern.test(addressToken) ? { id: addressToken } : { legacyMongoId: addressToken }),
            ...(userId ? { userId } : {}),
          },
        })
      : userId ? await prisma.userAddress.findFirst({ where: { userId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }) : null;
    const savedHasCoords = isValidLatLng(savedAddress?.latitude, savedAddress?.longitude);
    const queryHasCoords = isValidLatLng(lat, lng);
    const address = savedHasCoords
      ? savedAddress
      : queryHasCoords
        ? { ...(savedAddress || {}), id: savedAddress?.id || null, latitude: Number(lat), longitude: Number(lng) }
        : savedAddress;
    const targetCity = city || address?.cityName || address?.cityText;
    const targetState = state || address?.stateName || address?.stateText;
    const addressHasCoordinates = savedHasCoords || queryHasCoords;
    if (!addressHasCoordinates && (!targetCity || !targetState)) return [];

    const baseVendorWhere = {
      verified: true,
      isApproved: true,
      isLive: true,
      active: true,
      suspended: false,
      deletedAt: null,
    };
    const vendorInclude = {
      city: true,
      state: true,
      vendorDeliveryPromos: {
        where: {
          isActive: true,
          OR: [{ startsAt: null }, { startsAt: { lte: now } }],
          AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
        },
        orderBy: { createdAt: "desc" },
      },
    };

    const globalConfig = await getGlobalDeliveryConfig();
    let vendors = [];
    let precomputedDistances = new Map();
    if (addressHasCoordinates) {
      const discoveryMeters = Number(globalConfig.discoveryDistanceKm || 15) * 1000;
      const postgisNearby = await getPostgisNearbyVendorIds({
        addressId: savedHasCoords ? savedAddress?.id : null,
        lat: address?.latitude,
        lng: address?.longitude,
        radiusMeters: discoveryMeters,
      });
      if (postgisNearby) {
        precomputedDistances = postgisNearby.distanceMap;
        vendors = postgisNearby.vendorIds.length > 0
          ? await prisma.vendor.findMany({
              where: { ...baseVendorWhere, id: { in: postgisNearby.vendorIds } },
              include: vendorInclude,
              orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
            })
          : [];
      } else {
        vendors = await prisma.vendor.findMany({
          where: baseVendorWhere,
          include: vendorInclude,
          orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
        });
      }
    } else {
      const trimmedCity = String(targetCity).trim();
      const normalizedStates = stateNames(targetState);
      const stateOr = normalizedStates.flatMap((name) => [
        { state: { is: { name: { equals: name, mode: "insensitive" }, isActive: true } } },
        { requestedState: { equals: name, mode: "insensitive" } },
      ]);
      const cityOr = [
        { city: { is: { name: { equals: trimmedCity, mode: "insensitive" }, isActive: true } } },
        { city: { is: { name: { contains: trimmedCity, mode: "insensitive" }, isActive: true } } },
        { requestedCity: { contains: trimmedCity, mode: "insensitive" } },
        { address: { path: ["city"], string_contains: trimmedCity } },
      ];

      vendors = await prisma.vendor.findMany({
        where: {
          ...baseVendorWhere,
          AND: [{ OR: cityOr }, { OR: stateOr }],
        },
        include: vendorInclude,
        orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
      });

      // Fallback to same-state live vendors if the guest's suburb/LGA string had no exact city match
      if (vendors.length === 0 && stateOr.length > 0) {
        vendors = await prisma.vendor.findMany({
          where: {
            ...baseVendorWhere,
            OR: stateOr,
          },
          include: vendorInclude,
          orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
        });
      }
    }
    const postgisDistances = precomputedDistances.size > 0
      ? precomputedDistances
      : savedHasCoords && savedAddress?.id
        ? await getPostgisDistancesFromAddress({ addressId: savedAddress.id, vendorIds: vendors.map((vendor) => vendor.id) })
        : new Map();
    const quotes = address ? await Promise.all(vendors.map((vendor) => quoteVendorDelivery({ vendor, address, checkout: false, globalConfig, estimatedDistanceMeters: postgisDistances.get(vendor.id) }))) : [];
    const quoteByVendor = new Map(quotes.map((quote) => [String(quote.vendorId), quote]));
    return vendors.map((vendor) => {
      const promo = vendor.vendorDeliveryPromos.find((row) => row.maxOrders == null || row.usedOrders < row.maxOrders) || null;
      const quote = quoteByVendor.get(String(idOf(vendor)));
      const address = vendor.address && typeof vendor.address === "object" ? vendor.address : {};
      return {
        _id: idOf(vendor), storeName: vendor.storeName, storeSlug: vendor.storeSlug,
        storeDescription: vendor.storeDescription, logo: vendor.logo,
        address: { ...address, city: vendor.city?.name || vendor.requestedCity || "", state: vendor.state?.name || vendor.requestedState || "" },
        fullAddress: address.street || address.addressLine || "", rating: vendor.rating,
        ratingCount: vendor.ratingCount, cuisineTypes: vendor.cuisineTypes,
        openingHours: vendor.openingHours, deliveryRadiusKm: vendor.deliveryRadiusKm,
        acceptsDelivery: vendor.acceptsDelivery,
        deliveryFee: promo ? 0 : Math.round(Number(quote?.deliveryFeeKobo ?? vendor.platformDeliveryFeeOverride ?? Number(globalConfig.fallbackFlatFeeNaira || 400) * 100) / 100),
        deliveryQuote: quote ? { ...quote, deliveryFee: quote.deliveryFeeKobo / 100, deliveryFeeKobo: undefined } : null,
        distanceKm: quote?.distanceKm ?? null,
        estimatedDeliveryMinutes: quote?.estimatedDurationMinutes ?? null,
        deliverable: quote?.deliverable !== false,
        hasActiveDeliveryPromo: Boolean(promo),
        activeDeliveryPromo: promo ? { promoId: idOf(promo), maxOrders: promo.maxOrders, usedOrders: promo.usedOrders, remainingOrders: promo.maxOrders == null ? null : Math.max(0, promo.maxOrders - promo.usedOrders), startsAt: promo.startsAt, endsAt: promo.endsAt } : null,
        locationStatus: vendor.locationStatus, createdAt: vendor.createdAt,
      };
    }).filter((vendor) => vendor.deliverable && (addressHasCoordinates ? vendor.distanceKm != null && vendor.distanceKm <= Number(globalConfig.discoveryDistanceKm || 15) : true)).sort((a, b) => {
      if (a.distanceKm == null && b.distanceKm == null) return Number(b.rating || 0) - Number(a.rating || 0);
      if (a.distanceKm == null) return 1;
      if (b.distanceKm == null) return -1;
      return a.distanceKm - b.distanceKm || Number(b.rating || 0) - Number(a.rating || 0);
    });
  },
};

