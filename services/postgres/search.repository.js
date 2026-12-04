import prisma from "../../config/prisma.js";
import { getGlobalDeliveryConfig } from "../deliveryPricing.service.js";
import { nearbyVendorsRepository } from "./nearbyVendors.repository.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hasCoord = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
const isValidLatLng = (lat, lng) =>
  hasCoord(lat) &&
  hasCoord(lng) &&
  Number(lat) >= -90 &&
  Number(lat) <= 90 &&
  Number(lng) >= -180 &&
  Number(lng) <= 180;

const legacyId = (record) => record?.legacyMongoId || record?.id || null;

const resolveLegacyIds = async (model, ids = []) => {
  if (!ids?.length) return [];

  const uniqueIds = [...new Set(ids.map(String).filter(Boolean))];
  const uuidIds = uniqueIds.filter((id) => uuidPattern.test(id));
  const legacyIds = uniqueIds.filter((id) => !uuidPattern.test(id));

  const rows = await model.findMany({
    where: {
      OR: [
        ...(uuidIds.length ? [{ id: { in: uuidIds } }] : []),
        ...(legacyIds.length ? [{ legacyMongoId: { in: legacyIds } }] : []),
      ],
    },
    select: { id: true },
  });

  return rows.map((row) => row.id);
};

const categoryPublicShape = (category) => {
  if (!category) return null;

  return {
    id: legacyId(category),
    name: category.name,
    slug: category.slug,
    parent: category.parent
      ? {
          id: legacyId(category.parent),
          name: category.parent.name,
          slug: category.parent.slug,
        }
      : null,
  };
};

const resolveDeliveryFee = (vendor, config) => {
  const override = vendor?.platformDeliveryFeeOverride;
  const feeKobo = vendor?.deliveryManagedBy === "vendor"
    ? Number(vendor?.flatRateDeliveryFee || 0)
    : Number(override ?? Number(config?.fallbackFlatFeeNaira ?? 400) * 100);
  return feeKobo / 100;
};

const restaurantShape = (vendor, nearbyMeta = null) => ({
  _id: legacyId(vendor),
  storeName: vendor?.storeName,
  logo: vendor?.logo,
  storeSlug: vendor?.storeSlug,
  city: vendor?.address?.city || nearbyMeta?.address?.city,
  state: vendor?.address?.state || nearbyMeta?.address?.state,
  rating: vendor?.rating,
  openingHours: vendor?.openingHours,
  distanceKm: nearbyMeta?.distanceKm ?? null,
  estimatedDeliveryMinutes: nearbyMeta?.estimatedDeliveryMinutes ?? null,
  hasActiveDeliveryPromo: Boolean(nearbyMeta?.hasActiveDeliveryPromo),
  activeDeliveryPromo: nearbyMeta?.activeDeliveryPromo || null,
});

const portionSummaryShape = (portion) => ({
  _id: legacyId(portion),
  label: portion.label,
  price_naira: portion.price / 100,
  is_default: portion.isDefault,
});

const lookupNearbyMeta = (vendorMetaById, vendor) => {
  if (!vendorMetaById || !vendor) return null;
  return (
    vendorMetaById.get(String(vendor.id || "")) ||
    vendorMetaById.get(String(vendor.legacyMongoId || "")) ||
    null
  );
};

const searchItemShape = (item, { includePortions = true, deliveryConfig, vendorMetaById } = {}) => {
  const cheapest = (item.portions || [])[0];
  const nearbyMeta = lookupNearbyMeta(vendorMetaById, item.vendor);

  return {
    _id: legacyId(item),
    name: item.name,
    description: item.description || "",
    image: item.imageUrl || "",
    price: cheapest ? cheapest.price / 100 : null,
    portionLabel: cheapest?.label ?? null,
    deliveryFee: nearbyMeta?.deliveryFee ?? resolveDeliveryFee(item.vendor, deliveryConfig),
    distanceKm: nearbyMeta?.distanceKm ?? null,
    item_type: item.itemType,
    dietary_type: item.dietaryType === "non_veg" ? "non-veg" : item.dietaryType,
    is_available: item.isAvailable ?? true,
    is_in_stock: item.isInStock ?? true,
    rating: item.rating || 0,
    ratingCount: item.ratingCount || 0,
    tags: item.tags || [],
    portions: includePortions ? (item.portions || []).map(portionSummaryShape) : [],
    choiceGroups: [],
    platform_category: categoryPublicShape(item.platformCategory),
    restaurant: restaurantShape(item.vendor, nearbyMeta),
  };
};

const searchComboShape = (combo, deliveryConfig, vendorMetaById = null) => {
  const nearbyMeta = lookupNearbyMeta(vendorMetaById, combo.vendor);
  return {
    _id: legacyId(combo),
    name: combo.name,
    description: combo.description || "",
    image: combo.imageUrl || "",
    price: combo.price / 100,
    portionLabel: "Combo",
    deliveryFee: nearbyMeta?.deliveryFee ?? resolveDeliveryFee(combo.vendor, deliveryConfig),
    distanceKm: nearbyMeta?.distanceKm ?? null,
    item_type: "combo",
    dietary_type: combo.dietaryType === "non_veg" ? "non-veg" : combo.dietaryType,
    is_available: combo.isAvailable ?? true,
    is_in_stock: combo.isInStock ?? true,
    rating: combo.rating || 0,
    ratingCount: combo.ratingCount || 0,
    tags: combo.tags || [],
    portions: [],
    choiceGroups: combo.choiceGroups || [],
    platform_category: categoryPublicShape(combo.platformCategory),
    restaurant: restaurantShape(combo.vendor, nearbyMeta),
  };
};

const vendorSearchShape = (vendor, nearbyMeta = null) => ({
  _id: legacyId(vendor),
  storeName: vendor.storeName,
  logo: vendor.logo,
  coverImage: vendor.coverImage,
  storeSlug: vendor.storeSlug,
  storeDescription: vendor.storeDescription,
  address: vendor.address,
  rating: vendor.rating,
  openingHours: vendor.openingHours,
  distanceKm: nearbyMeta?.distanceKm ?? null,
  estimatedDeliveryMinutes: nearbyMeta?.estimatedDeliveryMinutes ?? null,
  deliveryFee: nearbyMeta?.deliveryFee ?? null,
  platformDeliveryFeeOverride: vendor.platformDeliveryFeeOverride,
  hasActiveDeliveryPromo: Boolean(nearbyMeta?.hasActiveDeliveryPromo ?? vendor.hasActiveDeliveryPromo),
});

const itemInclude = {
  vendor: {
    include: {
      city: {
        select: { platformDeliveryFee: true },
      },
    },
  },
  platformCategory: {
    include: {
      parent: {
        select: {
          id: true,
          legacyMongoId: true,
          name: true,
          slug: true,
        },
      },
    },
  },
  portions: {
    orderBy: { price: "asc" },
  },
  choiceGroups: {
    orderBy: { sortOrder: "asc" },
    include: {
      options: {
        where: { isAvailable: true },
        orderBy: { sortOrder: "asc" },
      },
    },
  },
};

const comboInclude = {
  vendor: {
    include: {
      city: {
        select: { platformDeliveryFee: true },
      },
    },
  },
  platformCategory: {
    include: {
      parent: {
        select: {
          id: true,
          legacyMongoId: true,
          name: true,
          slug: true,
        },
      },
    },
  },
};

const buildTextWhere = (q) => {
  if (!q?.trim()) return [];
  const term = q.trim();

  return [
    { name: { contains: term, mode: "insensitive" } },
    { description: { contains: term, mode: "insensitive" } },
    { tags: { has: term } },
  ];
};

const orderByFor = (sort) => {
  if (sort === "rating_desc") return [{ ratingCount: "desc" }, { rating: "desc" }];
  if (sort === "newest") return [{ createdAt: "desc" }];
  return [{ createdAt: "desc" }];
};

export const searchRepository = {
  async resolveLocationVendors({
    req,
    city: cityOverride,
    state: stateOverride,
    addressId: addressIdOverride,
    lat: latOverride,
    lng: lngOverride,
  } = {}) {
    let cityName = cityOverride || null;
    let stateName = stateOverride || null;
    const addressId = addressIdOverride || req?.query?.addressId || null;
    const lat = latOverride ?? req?.query?.lat ?? null;
    const lng = lngOverride ?? req?.query?.lng ?? null;

    let userId = null;
    let savedAddress = null;
    if (req?.user?._id) {
      const tokenId = String(req.user._id);
      const user = await prisma.user.findFirst({
        where: uuidPattern.test(tokenId) ? { id: tokenId } : { legacyMongoId: tokenId },
        include: { addresses: { orderBy: { createdAt: "asc" }, include: { city: true, state: true } } },
      });
      userId = user?.id || null;
      savedAddress = user?.addresses?.find((item) => item.isDefault) || user?.addresses?.[0] || null;
      cityName ||= savedAddress?.cityText || savedAddress?.city?.name || savedAddress?.cityName || null;
      stateName ||= savedAddress?.stateText || savedAddress?.state?.name || savedAddress?.stateName || null;
    }

    const queryHasCoords = isValidLatLng(lat, lng);
    const savedHasCoords = isValidLatLng(savedAddress?.latitude, savedAddress?.longitude);
    const hasAnyLocationSignal = Boolean(
      queryHasCoords || savedHasCoords || addressId || (cityName && stateName)
    );

    // Truly anonymous user with zero location context
    if (!hasAnyLocationSignal && !cityName && !stateName) {
      return {
        vendorIds: null,
        vendorMetaById: new Map(),
        userCity: null,
        userState: null,
        radiusKm: null,
      };
    }

    // Use the exact same admin-configured km radius + PostGIS/Haversine nearby vendor filter
    // that powers Home ("Nearby Restaurants" / "Top Rated").
    const globalConfig = await getGlobalDeliveryConfig();
    const radiusKm = Number(globalConfig.discoveryDistanceKm || 15);
    const nearbyVendors = await nearbyVendorsRepository.list({
      city: cityName,
      state: stateName,
      addressId,
      userId,
      lat,
      lng,
    });

    const vendorTokens = nearbyVendors.map((v) => String(v._id)).filter(Boolean);
    const vendorMetaById = new Map();
    if (!vendorTokens.length) {
      return {
        vendorIds: [],
        vendorMetaById,
        userCity: cityName,
        userState: stateName,
        radiusKm,
      };
    }

    const uuidTokens = vendorTokens.filter((id) => uuidPattern.test(id));
    const legacyTokens = vendorTokens.filter((id) => !uuidPattern.test(id));
    const vendorRows = await prisma.vendor.findMany({
      where: {
        OR: [
          ...(uuidTokens.length ? [{ id: { in: uuidTokens } }] : []),
          ...(legacyTokens.length ? [{ legacyMongoId: { in: legacyTokens } }] : []),
        ],
      },
      select: { id: true, legacyMongoId: true },
    });

    const nearbyByToken = new Map(nearbyVendors.map((v) => [String(v._id), v]));
    const resolvedIds = [];
    for (const row of vendorRows) {
      const nearby = nearbyByToken.get(String(row.legacyMongoId || "")) || nearbyByToken.get(String(row.id));
      if (nearby) {
        vendorMetaById.set(String(row.id), nearby);
        if (row.legacyMongoId) vendorMetaById.set(String(row.legacyMongoId), nearby);
      }
      resolvedIds.push(row.id);
    }

    return {
      vendorIds: resolvedIds,
      vendorMetaById,
      userCity: cityName,
      userState: stateName,
      radiusKm,
    };
  },

  async recordTrend(keyword, { city = null, state = null } = {}) {
    const normalizedKeyword = String(keyword || "").trim().toLowerCase();
    if (!normalizedKeyword) return;
    const cityRow = city && state
      ? await prisma.city.findFirst({
          where: { name: { equals: String(city).trim(), mode: "insensitive" }, state: { name: { equals: String(state).trim(), mode: "insensitive" } } },
          select: { id: true },
        })
      : null;
    const existing = await prisma.searchTrend.findFirst({
      where: { keyword: { equals: normalizedKeyword, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) {
      await prisma.searchTrend.update({
        where: { id: existing.id },
        data: { count: { increment: 1 }, ...(cityRow ? { cityId: cityRow.id } : {}) },
      });
    } else {
      await prisma.searchTrend.create({ data: { keyword: normalizedKeyword, count: 1, ...(cityRow ? { cityId: cityRow.id } : {}) } });
    }
  },

  async trending({ limit = 10, state = null, vendorIds = null } = {}) {
    const limitNum = Math.max(1, Math.min(20, Number(limit) || 10));
    const resolvedVendorIds = vendorIds !== null ? await this.resolveVendorIds(vendorIds) : null;

    // Customer location resolved but no deliverable restaurants within admin km radius
    if (resolvedVendorIds !== null && resolvedVendorIds.length === 0) {
      return [];
    }

    const trendRows = await prisma.searchTrend.findMany({
      where: {
        keyword: { not: "" },
        ...(state && resolvedVendorIds === null
          ? { city: { state: { name: { equals: String(state).trim(), mode: "insensitive" } } } }
          : {}),
      },
      orderBy: [{ count: "desc" }, { updatedAt: "desc" }],
      take: resolvedVendorIds !== null ? Math.max(50, limitNum * 6) : limitNum,
      select: { id: true, legacyMongoId: true, keyword: true, count: true, updatedAt: true },
    });

    if (resolvedVendorIds === null) {
      return trendRows.map((row) => ({
        _id: legacyId(row),
        keyword: row.keyword,
        count: row.count,
        lastSearchedAt: row.updatedAt,
      }));
    }

    // Scope popular searches strictly to foods/combos/restaurants available within admin's km range
    const [nearbyMenus, nearbyCombos, nearbyVendors] = await Promise.all([
      prisma.menuItem.findMany({
        where: {
          vendorId: { in: resolvedVendorIds },
          isAvailable: true,
          isInStock: true,
          isArchived: false,
        },
        select: { id: true, name: true, description: true, tags: true, ratingCount: true, rating: true, updatedAt: true },
        orderBy: [{ ratingCount: "desc" }, { rating: "desc" }, { createdAt: "desc" }],
        take: 150,
      }),
      prisma.comboItem.findMany({
        where: {
          vendorId: { in: resolvedVendorIds },
          isAvailable: true,
          isInStock: true,
          isArchived: false,
        },
        select: { id: true, name: true, description: true, tags: true, ratingCount: true, rating: true, updatedAt: true },
        orderBy: [{ ratingCount: "desc" }, { rating: "desc" }, { createdAt: "desc" }],
        take: 60,
      }),
      prisma.vendor.findMany({
        where: { id: { in: resolvedVendorIds } },
        select: { id: true, storeName: true, storeDescription: true },
      }),
    ]);

    const searchableHaystacks = [
      ...nearbyMenus.map((m) => `${m.name || ""} ${m.description || ""} ${(m.tags || []).join(" ")}`.toLowerCase()),
      ...nearbyCombos.map((c) => `${c.name || ""} ${c.description || ""} ${(c.tags || []).join(" ")}`.toLowerCase()),
      ...nearbyVendors.map((v) => `${v.storeName || ""} ${v.storeDescription || ""}`.toLowerCase()),
    ];

    const results = [];
    const seen = new Set();

    for (const row of trendRows) {
      const kw = String(row.keyword || "").trim();
      const lower = kw.toLowerCase();
      if (lower.length < 2 || seen.has(lower)) continue;
      if (searchableHaystacks.some((hay) => hay.includes(lower))) {
        seen.add(lower);
        results.push({
          _id: legacyId(row),
          keyword: kw,
          count: row.count,
          lastSearchedAt: row.updatedAt,
        });
        if (results.length >= limitNum) break;
      }
    }

    // Top up with actual popular items from nearby restaurants so popular searches are never empty when restaurants exist nearby
    if (results.length < limitNum) {
      const nearbyCandidates = [...nearbyMenus, ...nearbyCombos].sort(
        (a, b) => (b.ratingCount || 0) - (a.ratingCount || 0) || (b.rating || 0) - (a.rating || 0)
      );
      for (const item of nearbyCandidates) {
        const label = String(item.name || "").trim();
        const lower = label.toLowerCase();
        if (lower.length < 2 || seen.has(lower)) continue;
        seen.add(lower);
        results.push({
          _id: `nearby-${item.id}`,
          keyword: label,
          count: item.ratingCount || 1,
          lastSearchedAt: item.updatedAt || new Date(),
        });
        if (results.length >= limitNum) break;
      }
    }

    return results;
  },

  async analytics(period = "month") {
    const now = new Date();
    const days = period === "day" ? 1 : period === "week" ? 7 : 30;
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const [totalKeywords, recentTrends, allTrends] = await Promise.all([
      prisma.searchTrend.count(),
      prisma.searchTrend.findMany({
        where: { updatedAt: { gte: since } },
        orderBy: { count: "desc" },
        take: 10,
        include: { city: { include: { state: true } } },
      }),
      prisma.searchTrend.findMany({
        where: { updatedAt: { gte: since } },
        include: { city: { include: { state: true } } },
      }),
    ]);
    const stateTotals = new Map();
    const dailyTotals = new Map();
    for (const trend of allTrends) {
      const stateName = trend.city?.state?.name;
      if (stateName) {
        const aggregate = stateTotals.get(stateName) || { _id: stateName, totalSearches: 0, uniqueKeywords: 0 };
        aggregate.totalSearches += trend.count;
        aggregate.uniqueKeywords += 1;
        stateTotals.set(stateName, aggregate);
      }
      const day = trend.updatedAt.toISOString().slice(0, 10);
      dailyTotals.set(day, (dailyTotals.get(day) || 0) + trend.count);
    }
    const topKeywords = recentTrends.map((trend) => ({
      _id: legacyId(trend),
      keyword: trend.keyword,
      count: trend.count,
      state: trend.city?.state?.name?.toLowerCase() || null,
      lastSearchedAt: trend.updatedAt,
    }));
    const stateStats = [...stateTotals.values()]
      .sort((a, b) => b.totalSearches - a.totalSearches)
      .slice(0, 10);
    const dailyTrend = [...dailyTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([_id, totalSearches]) => ({ _id, totalSearches }));
    return {
      success: true,
      message: `Search analytics for the last ${period}`,
      summary: { totalKeywords, totalstates: stateStats.length },
      topKeywords,
      stateStats,
      dailyTrend,
    };
  },

  async resolveVendorIds(vendorIds) {
    if (vendorIds === null) return null;
    return resolveLegacyIds(prisma.vendor, vendorIds);
  },

  async resolveCategoryIds(category) {
    if (!category) return null;

    const where = uuidPattern.test(String(category))
      ? { id: String(category) }
      : {
          OR: [
            { legacyMongoId: String(category) },
            { name: { equals: String(category).trim(), mode: "insensitive" } },
          ],
        };

    const row = await prisma.category.findFirst({
      where,
      select: { id: true, parentId: true },
    });

    if (!row) return null;

    // Home categories can be parents of the menu categories vendors assign.
    // Include the full subtree so selecting a parent returns its menus too.
    const categoryIds = [row.id];
    let parentIds = [row.id];
    while (parentIds.length) {
      const children = await prisma.category.findMany({
        where: { parentId: { in: parentIds } },
        select: { id: true },
      });
      const nextIds = children.map((child) => child.id).filter((id) => !categoryIds.includes(id));
      categoryIds.push(...nextIds);
      parentIds = nextIds;
    }

    return categoryIds;
  },

  async findVendorNameMatches(q, resolvedVendorIds) {
    if (!q?.trim()) return [];
    const term = q.trim();

    return prisma.vendor.findMany({
      where: {
        active: true,
        suspended: false,
        deletedAt: null,
        ...(resolvedVendorIds !== null ? { id: { in: resolvedVendorIds } } : {}),
        OR: [
          { storeName: { contains: term, mode: "insensitive" } },
          { storeSlug: { contains: term, mode: "insensitive" } },
          { storeDescription: { contains: term, mode: "insensitive" } },
        ],
      },
    });
  },

  async autocomplete({
    q,
    limit = 8,
    vendorIds = null,
    vendorMetaById = null,
    userCity = null,
    userState = null,
    radiusKm = null,
  }) {
    const limitNum = Number(limit);
    const resolvedVendorIds = await this.resolveVendorIds(vendorIds);
    if (resolvedVendorIds !== null && resolvedVendorIds.length === 0) {
      return {
        success: true,
        count: 0,
        suggestions: [],
        location: { city: userCity, state: userState, radiusKm },
        message: "No matching foods or restaurants within your delivery radius",
      };
    }

    const vendorMatches = await this.findVendorNameMatches(q, resolvedVendorIds);
    const vendorMatchIds = vendorMatches.map((vendor) => vendor.id);
    const textWhere = buildTextWhere(q);
    const baseWhere = {
      isAvailable: true,
      isInStock: true,
      isArchived: false,
      ...(resolvedVendorIds !== null ? { vendorId: { in: resolvedVendorIds } } : {}),
      OR: [...textWhere, ...(vendorMatchIds.length ? [{ vendorId: { in: vendorMatchIds } }] : [])],
    };

    const [menus, combos] = await Promise.all([
      prisma.menuItem.findMany({
        where: baseWhere,
        orderBy: [{ ratingCount: "desc" }, { rating: "desc" }],
        take: limitNum,
        include: itemInclude,
      }),
      prisma.comboItem.findMany({
        where: baseWhere,
        orderBy: [{ ratingCount: "desc" }, { rating: "desc" }],
        take: limitNum,
        include: comboInclude,
      }),
    ]);

    const deliveryConfig = await getGlobalDeliveryConfig();
    const vendorSuggestions = vendorMatches
      .map((vendor) => {
        const meta = lookupNearbyMeta(vendorMetaById, vendor);
        return {
          _id: legacyId(vendor),
          name: vendor.storeName,
          type: "restaurant",
          logo: vendor.logo || "",
          rating: vendor.rating || 0,
          ratingCount: vendor.ratingCount || 0,
          distanceKm: meta?.distanceKm ?? null,
        };
      })
      .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity))
      .slice(0, 3);

    const foodSuggestions = [
      ...menus.map((item) => searchItemShape(item, { deliveryConfig, vendorMetaById })),
      ...combos.map((combo) => searchComboShape(combo, deliveryConfig, vendorMetaById)),
    ].sort((a, b) => {
      const distA = a.distanceKm ?? Infinity;
      const distB = b.distanceKm ?? Infinity;
      if (distA !== distB) return distA - distB;
      return (b.ratingCount || 0) - (a.ratingCount || 0);
    });

    const suggestions = [...vendorSuggestions, ...foodSuggestions].slice(0, limitNum);

    return {
      success: true,
      count: suggestions.length,
      suggestions,
      location: { city: userCity, state: userState, radiusKm },
    };
  },

  async search({
    q,
    category,
    available,
    sort,
    page = 1,
    limit = 10,
    vendorIds = null,
    vendorMetaById = null,
    userCity = null,
    userState = null,
    radiusKm = null,
  }) {
    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;
    const resolvedVendorIds = await this.resolveVendorIds(vendorIds);

    if (resolvedVendorIds !== null && resolvedVendorIds.length === 0) {
      return {
        success: true,
        message: "No restaurants found within your delivery radius",
        count: 0,
        total: 0,
        data: [],
        vendors: [],
        city: userCity || "Unknown",
        state: userState || "Unknown",
        radiusKm,
      };
    }

    const categoryIds = category ? await this.resolveCategoryIds(category) : null;
    if (category && !categoryIds?.length) {
      return {
        success: true,
        count: 0,
        total: 0,
        data: [],
        vendors: [],
        city: userCity || "Unknown",
        state: userState || "Unknown",
        radiusKm,
      };
    }

    const vendorMatches = await this.findVendorNameMatches(q, resolvedVendorIds);
    const vendorMatchIds = vendorMatches.map((vendor) => vendor.id);
    const textWhere = buildTextWhere(q);
    const baseWhere = {
      isInStock: true,
      isArchived: false,
      ...(available === "false" ? {} : { isAvailable: true }),
      ...(resolvedVendorIds !== null ? { vendorId: { in: resolvedVendorIds } } : {}),
      ...(categoryIds ? { platformCategoryId: { in: categoryIds } } : {}),
      ...(q?.trim() ? { OR: [...textWhere, ...(vendorMatchIds.length ? [{ vendorId: { in: vendorMatchIds } }] : [])] } : {}),
    };
    const sortOption = orderByFor(sort);

    const [menus, combos, menusTotal, combosTotal] = await Promise.all([
      prisma.menuItem.findMany({
        where: baseWhere,
        skip,
        take: limitNum,
        orderBy: sortOption,
        include: itemInclude,
      }),
      prisma.comboItem.findMany({
        where: baseWhere,
        skip,
        take: limitNum,
        orderBy: sortOption,
        include: comboInclude,
      }),
      prisma.menuItem.count({ where: baseWhere }),
      prisma.comboItem.count({ where: baseWhere }),
    ]);

    const total = menusTotal + combosTotal;
    const deliveryConfig = await getGlobalDeliveryConfig();
    const data = [
      ...menus.map((item) => searchItemShape(item, { deliveryConfig, vendorMetaById })),
      ...combos.map((combo) => searchComboShape(combo, deliveryConfig, vendorMetaById)),
    ]
      .sort((a, b) => {
        if (sort === "rating_desc") return (b.rating || 0) - (a.rating || 0) || (b.ratingCount || 0) - (a.ratingCount || 0);
        if (sort !== "newest") {
          const distA = a.distanceKm ?? Infinity;
          const distB = b.distanceKm ?? Infinity;
          if (distA !== distB) return distA - distB;
        }
        return 0;
      })
      .slice(0, limitNum);

    const shapedVendors = vendorMatches
      .map((vendor) => vendorSearchShape(vendor, lookupNearbyMeta(vendorMetaById, vendor)))
      .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) || (b.rating || 0) - (a.rating || 0));

    return {
      success: true,
      city: userCity || "Unknown",
      state: userState || "Unknown",
      radiusKm,
      count: data.length,
      total,
      currentPage: pageNum,
      totalPages: Math.ceil(total / limitNum),
      data,
      vendors: shapedVendors,
    };
  },
};
