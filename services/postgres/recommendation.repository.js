import prisma from "../../config/prisma.js";
import { getGlobalDeliveryConfig, quoteVendorDelivery } from "../deliveryPricing.service.js";
import { getPostgisDistancesFromAddress } from "./geography.js";
import { safeRedisGet, safeRedisSet } from "../../config/redis.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const legacyId = (record) => record?.legacyMongoId || record?.id || null;

const dietaryShape = (value) => (value === "non_veg" ? "non-veg" : value);

const tagMatches = (record, tags) => {
  const wanted = tags.map((tag) => String(tag).toLowerCase());
  return (record.tags || []).some((tag) => {
    const value = String(tag).toLowerCase();
    return wanted.some((wantedTag) => value.includes(wantedTag));
  });
};

const getTimeOfDayContext = () => {
  const hour = new Date().getHours();

  if (hour >= 5 && hour < 11) {
    return { label: "Breakfast", tags: ["Breakfast", "Coffee", "Egg", "Pancakes", "Tea", "Bread"] };
  }
  if (hour >= 11 && hour < 16) {
    return { label: "Lunch", tags: ["Rice", "Pasta", "Sandwich", "Salad", "Amala", "Swallow"] };
  }
  if (hour >= 16 && hour < 22) {
    return { label: "Dinner", tags: ["Soup", "Grill", "Steak", "Dinner", "Suya", "Fish"] };
  }

  return { label: "Late Night", tags: ["Snacks", "Fast Food", "Noodles", "Burger", "Pizza"] };
};

const getWeatherTags = (condition) => {
  const map = {
    rain: ["Soup", "Hot", "Tea", "Coffee", "Pepper soup", "Ramen"],
    cold: ["Soup", "Spicy", "Hot", "Tea"],
    hot: ["Ice cream", "Cold drink", "Salad", "Juice", "Smoothie", "Parfait"],
    cloudy: ["Coffee", "Tea", "Bakery"],
    clear: ["Grill", "Barbecue", "Picnic"],
  };
  return map[condition?.toLowerCase()] || [];
};

const vendorSelect = {
  id: true,
  legacyMongoId: true,
  storeName: true,
  logo: true,
  address: true,
  openingHours: true,
  pickupLatitude: true,
  pickupLongitude: true,
  deliveryManagedBy: true,
  flatRateDeliveryFee: true,
  platformDeliveryFeeOverride: true,
  deliveryRadiusOverrideKm: true,
  deliveryRadiusKm: true,
  city: {
    select: {
      name: true,
      platformDeliveryFee: true,
    },
  },
  state: {
    select: {
      name: true,
    },
  },
};

const menuInclude = {
  vendor: {
    select: vendorSelect,
  },
  portions: {
    where: { isAvailable: true },
    orderBy: { price: "asc" },
  },
};

const comboInclude = {
  vendor: {
    select: vendorSelect,
  },
};

const baseMenuWhere = (vendorIds = []) => ({
  isAvailable: true,
  isInStock: true,
  isArchived: false,
  ...(vendorIds.length > 0 ? { vendorId: { in: vendorIds } } : {}),
});

const baseComboWhere = (vendorIds = []) => ({
  isAvailable: true,
  isInStock: true,
  isArchived: false,
  ...(vendorIds.length > 0 ? { vendorId: { in: vendorIds } } : {}),
});

const resolveDeliveryFee = (vendor, config) => {
  if (!vendor) return 0;
  const feeKobo = vendor.deliveryManagedBy === "vendor"
    ? Number(vendor.flatRateDeliveryFee || 0)
    : Number(vendor.platformDeliveryFeeOverride ?? Number(config?.fallbackFlatFeeNaira ?? 400) * 100);
  return Math.round(feeKobo / 100);
};

const resolveCustomerAddress = async ({ addressId, userId, lat, lng }) => {
  if (addressId) {
    const token = String(addressId).trim();
    if (token) {
      const found = await prisma.userAddress.findFirst({
        where: {
          ...(uuidPattern.test(token) ? { id: token } : { legacyMongoId: token }),
          ...(userId ? { userId } : {}),
        },
      });
      if (found) return found;
    }
  }

  if (userId) {
    const found = await prisma.userAddress.findFirst({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
    if (found) return found;
  }

  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (
    lat != null &&
    lng != null &&
    String(lat).trim() !== "" &&
    String(lng).trim() !== "" &&
    Number.isFinite(parsedLat) &&
    Number.isFinite(parsedLng) &&
    parsedLat >= -90 &&
    parsedLat <= 90 &&
    parsedLng >= -180 &&
    parsedLng <= 180
  ) {
    return {
      id: null,
      latitude: parsedLat,
      longitude: parsedLng,
    };
  }

  return null;
};

const buildVendorDeliveryContext = async ({ itemsLists = [], address, deliveryConfig }) => {
  const vendorById = new Map();
  for (const list of itemsLists) {
    for (const item of list || []) {
      if (item?.vendor?.id && !vendorById.has(item.vendor.id)) {
        vendorById.set(item.vendor.id, item.vendor);
      }
    }
  }

  const vendors = [...vendorById.values()];
  if (!vendors.length) {
    return { quoteByVendorId: new Map(), promoByVendorId: new Map() };
  }

  const vendorIds = vendors.map((vendor) => vendor.id);
  const now = new Date();

  const [promos, postgisDistances] = await Promise.all([
    prisma.vendorDeliveryPromo.findMany({
      where: {
        vendorId: { in: vendorIds },
        isActive: true,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
      },
      orderBy: { createdAt: "desc" },
    }),
    address?.id
      ? getPostgisDistancesFromAddress({ addressId: address.id, vendorIds })
      : Promise.resolve(new Map()),
  ]);

  const promoByVendorId = new Map();
  for (const promo of promos) {
    if (promoByVendorId.has(promo.vendorId)) continue;
    if (promo.maxOrders == null || promo.usedOrders < promo.maxOrders) {
      promoByVendorId.set(promo.vendorId, promo);
    }
  }

  const quoteByVendorId = new Map();
  if (address) {
    const quotes = await Promise.all(
      vendors.map((vendor) =>
        quoteVendorDelivery({
          vendor,
          address,
          checkout: false,
          globalConfig: deliveryConfig,
          estimatedDistanceMeters: postgisDistances.get(vendor.id),
        })
      )
    );
    quotes.forEach((quote) => {
      if (quote?.vendorUuid) {
        quoteByVendorId.set(quote.vendorUuid, quote);
      }
    });
  }

  return { quoteByVendorId, promoByVendorId };
};

const recommendationItemShape = (item, { deliveryConfig, quoteByVendorId, promoByVendorId }) => {
  const isCombo = item.item_type === "combo";
  const vendor = item.vendor || {};
  const cheapest = item.portions?.[0];
  const promo = vendor.id ? promoByVendorId?.get(vendor.id) || null : null;
  const quote = vendor.id ? quoteByVendorId?.get(vendor.id) || null : null;
  const deliveryFee = promo
    ? 0
    : quote
      ? Math.round(Number(quote.deliveryFeeKobo || 0) / 100)
      : resolveDeliveryFee(vendor, deliveryConfig);

  return {
    _id: legacyId(item),
    name: item.name,
    image: item.imageUrl || "",
    price: isCombo ? item.price / 100 : cheapest ? cheapest.price / 100 : null,
    portionLabel: isCombo ? "Combo" : cheapest?.label || null,
    item_type: isCombo ? "combo" : item.itemType,
    dietary_type: dietaryShape(item.dietaryType) || "mixed",
    tags: item.tags || [],
    rating: item.rating || 0,
    ratingCount: item.ratingCount || 0,
    deliveryFee,
    hasActiveDeliveryPromo: Boolean(promo),
    distanceKm: quote?.distanceKm ?? null,
    deliveryQuote: quote
      ? {
          ...quote,
          deliveryFee: Number(quote.deliveryFeeKobo || 0) / 100,
          deliveryFeeKobo: undefined,
        }
      : null,
    restaurant: {
      _id: legacyId(vendor),
      storeName: vendor.storeName,
      logo: vendor.logo,
      city: vendor.city?.name || vendor.address?.city,
      state: vendor.state?.name || vendor.address?.state,
      coordinates: vendor.address?.coordinates,
      latitude: vendor.pickupLatitude ?? vendor.address?.latitude ?? vendor.address?.coordinates?.lat,
      longitude: vendor.pickupLongitude ?? vendor.address?.longitude ?? vendor.address?.coordinates?.lng,
      deliveryFee,
      hasActiveDeliveryPromo: Boolean(promo),
      estimatedDeliveryTime: quote?.estimatedDurationMinutes ?? 30,
      openingHours: vendor.openingHours,
    },
  };
};

const findLocationVendorIds = async ({ city, state }) => {
  const and = [{ active: true }, { suspended: false }, { deletedAt: null }];
  const or = [];
  const trimmedCity = city?.trim();
  const trimmedState = state?.trim();

  if (trimmedCity && trimmedState) {
    or.push({
      AND: [
        { address: { path: ["city"], string_contains: trimmedCity } },
        { address: { path: ["state"], string_contains: trimmedState } },
      ],
    });
  }

  let stateRecord = null;
  let cityRecord = null;
  if (trimmedState) {
    stateRecord = await prisma.state.findFirst({
      where: {
        name: { equals: trimmedState, mode: "insensitive" },
        isActive: true,
      },
      select: { id: true },
    });
  }

  if (stateRecord && trimmedCity) {
    cityRecord = await prisma.city.findFirst({
      where: {
        stateId: stateRecord.id,
        name: { equals: trimmedCity, mode: "insensitive" },
        isActive: true,
      },
      select: { id: true },
    });
  }

  if (stateRecord && cityRecord) {
    or.push({ stateId: stateRecord.id, cityId: cityRecord.id });
  }

  const vendors = await prisma.vendor.findMany({
    where: {
      AND: and,
      ...(or.length > 0 ? { OR: or } : {}),
    },
    select: { id: true },
  });

  return vendors.map((vendor) => vendor.id);
};

const listTaggedRecommendations = async ({ tags, vendorIds, sortField, limit }) => {
  const [menuItems, combos] = await Promise.all([
    prisma.menuItem.findMany({
      where: baseMenuWhere(vendorIds),
      orderBy: { [sortField]: "desc" },
      take: 30,
      include: menuInclude,
    }),
    prisma.comboItem.findMany({
      where: baseComboWhere(vendorIds),
      orderBy: { [sortField]: "desc" },
      take: 20,
      include: comboInclude,
    }),
  ]);

  return [
    ...menuItems.filter((item) => tagMatches(item, tags)),
    ...combos.filter((combo) => tagMatches(combo, tags)).map((combo) => ({ ...combo, item_type: "combo" })),
  ]
    .sort((left, right) => (right[sortField] || 0) - (left[sortField] || 0))
    .slice(0, limit);
};

const listUnderratedRecommendations = async ({ vendorIds }) => {
  const [menuItems, combos] = await Promise.all([
    prisma.menuItem.findMany({
      where: {
        ...baseMenuWhere(vendorIds),
        rating: { gte: 4 },
        ratingCount: { lt: 50 },
      },
      orderBy: { rating: "desc" },
      take: 6,
      include: menuInclude,
    }),
    prisma.comboItem.findMany({
      where: {
        ...baseComboWhere(vendorIds),
        rating: { gte: 4 },
        ratingCount: { lt: 50 },
      },
      orderBy: { rating: "desc" },
      take: 6,
      include: comboInclude,
    }),
  ]);

  return [...menuItems, ...combos.map((combo) => ({ ...combo, item_type: "combo" }))]
    .sort((left, right) => (right.rating || 0) - (left.rating || 0))
    .slice(0, 6);
};

const listTrendingNearby = async ({ city, vendorIds = [] }) => {
  const orderedIds = [];

  if (city?.trim() || vendorIds.length > 0) {
    const orderWhere = {
      orderStatus: "delivered",
      ...(city?.trim()
        ? {
            deliveryAddress: {
              path: ["city"],
              string_contains: city.trim(),
            },
          }
        : {}),
    };

    const orders = await prisma.order.findMany({
      where: orderWhere,
      orderBy: { createdAt: "desc" },
      take: 60,
      select: {
        items: {
          select: {
            foodId: true,
          },
        },
      },
    });

    const counts = new Map();
    for (const order of orders) {
      for (const item of order.items || []) {
        if (!item.foodId) continue;
        counts.set(item.foodId, (counts.get(item.foodId) || 0) + 1);
      }
    }

    orderedIds.push(
      ...[...counts.entries()]
        .sort((left, right) => right[1] - left[1])
        .slice(0, 8)
        .map(([id]) => id)
    );
  }

  let items = [];
  if (orderedIds.length > 0) {
    const found = await prisma.menuItem.findMany({
      where: {
        id: { in: orderedIds },
        ...baseMenuWhere(vendorIds),
      },
      include: menuInclude,
    });
    const orderMap = {};
    orderedIds.forEach((id, index) => {
      orderMap[id] = index;
    });
    items = found.sort((left, right) => (orderMap[left.id] ?? 99) - (orderMap[right.id] ?? 99));
  }

  // Always keep Popular Near You populated even if there are fewer than 8 recent delivered items
  if (items.length < 8) {
    const existingIds = items.map((item) => item.id);
    const fallbackItems = await prisma.menuItem.findMany({
      where: {
        ...baseMenuWhere(vendorIds),
        ...(existingIds.length > 0 ? { id: { notIn: existingIds } } : {}),
      },
      orderBy: [
        { ratingCount: "desc" },
        { rating: "desc" },
        { createdAt: "desc" },
      ],
      take: 8 - items.length,
      include: menuInclude,
    });
    items = [...items, ...fallbackItems];
  }

  return items.slice(0, 8);
};

const listBudgetFriendly = async ({ vendorIds }) => {
  const [menuItems, combos] = await Promise.all([
    prisma.menuItem.findMany({
      where: {
        ...baseMenuWhere(vendorIds),
        portions: {
          some: {
            price: { lte: 250000 },
            isAvailable: true,
          },
        },
      },
      take: 20,
      include: menuInclude,
    }),
    prisma.comboItem.findMany({
      where: {
        ...baseComboWhere(vendorIds),
        price: { lte: 250000 },
      },
      take: 20,
      include: comboInclude,
    }),
  ]);

  return [
    ...menuItems.map((item) => ({ ...item, finalPrice: item.portions?.[0]?.price ?? Infinity })),
    ...combos.map((combo) => ({ ...combo, item_type: "combo", finalPrice: combo.price })),
  ]
    .sort((left, right) => left.finalPrice - right.finalPrice)
    .slice(0, 8);
};

export const recommendationRepository = {
  async getRecommendations({ city, state, weather, addressId, userId, lat, lng } = {}) {
    const timeContext = getTimeOfDayContext();
    const [address, deliveryConfig] = await Promise.all([
      resolveCustomerAddress({ addressId, userId, lat, lng }),
      getGlobalDeliveryConfig(),
    ]);

    const targetCity = city || address?.cityName || address?.cityText;
    const targetState = state || address?.stateName || address?.stateText;
    const vendorIds = await findLocationVendorIds({ city: targetCity, state: targetState });

    if (vendorIds.length === 0 && (targetCity || targetState)) {
      return {
        success: true,
        meta: {
          timeOfDayLabel: timeContext.label,
          weatherCondition: weather || null,
          location: { city: targetCity, state: targetState },
        },
        data: {
          timeOfDay: [],
          underrated: [],
          weatherBased: [],
          trendingNearby: [],
          budgetFriendly: [],
        },
      };
    }

    const weatherTags = getWeatherTags(weather);
    const cacheKey = `rec:raw:v1:${String(targetCity || "").toLowerCase()}:${String(targetState || "").toLowerCase()}:${timeContext.label}:${String(weather || "none").toLowerCase()}`;
    let timeOfDayRaw = [];
    let underratedRaw = [];
    let weatherBasedRaw = [];
    let trendingNearbyRaw = [];
    let budgetFriendlyRaw = [];

    const cachedRaw = await safeRedisGet(cacheKey);
    let cacheHit = false;
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw);
        if (parsed && Array.isArray(parsed.trendingNearbyRaw)) {
          ({ timeOfDayRaw, underratedRaw, weatherBasedRaw, trendingNearbyRaw, budgetFriendlyRaw } = parsed);
          cacheHit = true;
        }
      } catch {}
    }

    if (!cacheHit) {
      [timeOfDayRaw, underratedRaw, weatherBasedRaw, trendingNearbyRaw, budgetFriendlyRaw] = await Promise.all([
        listTaggedRecommendations({ tags: timeContext.tags, vendorIds, sortField: "ratingCount", limit: 6 }),
        listUnderratedRecommendations({ vendorIds }),
        weatherTags.length
          ? listTaggedRecommendations({ tags: weatherTags, vendorIds, sortField: "ratingCount", limit: 6 })
          : Promise.resolve([]),
        listTrendingNearby({ city: targetCity, vendorIds }),
        listBudgetFriendly({ vendorIds }),
      ]);
      void safeRedisSet(
        cacheKey,
        { timeOfDayRaw, underratedRaw, weatherBasedRaw, trendingNearbyRaw, budgetFriendlyRaw },
        { EX: 180 }
      );
    }

    const deliveryContext = await buildVendorDeliveryContext({
      itemsLists: [timeOfDayRaw, underratedRaw, weatherBasedRaw, trendingNearbyRaw, budgetFriendlyRaw],
      address,
      deliveryConfig,
    });
    const shapeOptions = { deliveryConfig, ...deliveryContext };

    return {
      success: true,
      meta: {
        timeOfDayLabel: timeContext.label,
        weatherCondition: weather || null,
        location: { city: targetCity, state: targetState },
      },
      data: {
        timeOfDay: timeOfDayRaw.map((item) => recommendationItemShape(item, shapeOptions)),
        underrated: underratedRaw.map((item) => recommendationItemShape(item, shapeOptions)),
        weatherBased: weatherBasedRaw.map((item) => recommendationItemShape(item, shapeOptions)),
        trendingNearby: trendingNearbyRaw.map((item) => recommendationItemShape(item, shapeOptions)),
        budgetFriendly: budgetFriendlyRaw.map((item) => recommendationItemShape(item, shapeOptions)),
      },
    };
  },
};
