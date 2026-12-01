import prisma from "../../config/prisma.js";
import { calculatePromoBudgetPlan, computeBudgetStatus } from "./promoBudget.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const resolve = async (model, value) =>
  !value
    ? null
    : uuid.test(String(value))
      ? String(value)
      : (await model.findUnique({ where: { legacyMongoId: String(value) }, select: { id: true } }))?.id || null;
const legacy = (row) => row?.legacyMongoId || row?.id;
const toNaira = (v) => (v == null ? null : Number(v) / 100);

const attachBudgetFields = (row) => {
  const totalBudgetKobo = row.totalBudget == null ? null : Number(row.totalBudget);
  const spentAmountKobo = Number(row.spentAmount || 0);
  const perUseKobo = row.estimatedFeePerOrder == null ? null : Number(row.estimatedFeePerOrder);
  const status = computeBudgetStatus({
    totalBudgetKobo,
    spentAmountKobo,
    perUseKobo,
    isActive: row.isActive,
    exhaustedAt: row.exhaustedAt,
  });
  return {
    totalBudget: toNaira(totalBudgetKobo),
    spentAmount: Number(spentAmountKobo) / 100,
    remainingBudget: toNaira(status.remainingBudgetKobo),
    estimatedFeePerOrder: toNaira(perUseKobo),
    utilizationPercent: status.utilizationPercent,
    isExhausted: status.isExhausted,
    statusLabel: status.statusLabel,
  };
};

const platformShape = (row) =>
  row
    ? {
        ...row,
        ...attachBudgetFields(row),
        _id: legacy(row),
        name: row.metadata?.name || "first_order_free_delivery",
        totalSlots: row.maxOrders,
        usedSlots: row.usedOrders,
      }
    : null;

const vendorShape = (row) =>
  row
    ? {
        ...row,
        ...attachBudgetFields(row),
        _id: legacy(row),
        vendorId: row.vendor
          ? { _id: legacy(row.vendor), storeName: row.vendor.storeName, logo: row.vendor.logo, address: row.vendor.address }
          : row.vendorId,
        adminNote: row.metadata?.adminNote || "",
        remaining: row.maxOrders == null ? null : Math.max(0, row.maxOrders - row.usedOrders),
      }
    : null;

export const promoRepository = {
  async listPlatform() {
    return (await prisma.freeDeliveryPromo.findMany({ orderBy: { createdAt: "desc" } })).map(platformShape);
  },
  async getPlatform(id) {
    const resolved = await resolve(prisma.freeDeliveryPromo, id);
    return resolved ? platformShape(await prisma.freeDeliveryPromo.findUnique({ where: { id: resolved } })) : null;
  },
  async createPlatform({ name, totalSlots, totalBudget, estimatedFeePerOrder, startsAt, endsAt, createdByAdminId }) {
    const plan = calculatePromoBudgetPlan({
      totalBudgetNaira: totalBudget,
      perUseNaira: estimatedFeePerOrder ?? 1000,
      explicitLimit: totalSlots,
    });
    const maxOrders = plan.effectiveUsageLimit ?? (totalSlots != null ? Number(totalSlots) : null);

    return prisma.$transaction(
      async (tx) => {
        if (await tx.freeDeliveryPromo.findFirst({ where: { isActive: true } })) return { error: "active_exists" };
        return {
          promo: platformShape(
            await tx.freeDeliveryPromo.create({
              data: {
                maxOrders,
                usedOrders: 0,
                totalBudget: plan.totalBudgetKobo == null ? null : BigInt(plan.totalBudgetKobo),
                estimatedFeePerOrder: plan.totalBudgetKobo != null ? plan.perUseKobo : null,
                createdByAdminId: createdByAdminId && uuid.test(String(createdByAdminId)) ? String(createdByAdminId) : null,
                startsAt,
                endsAt,
                isActive: true,
                metadata: { name: name || "first_order_free_delivery" },
              },
            })
          ),
        };
      },
      { isolationLevel: "Serializable" }
    );
  },
  async updatePlatform(id, changes) {
    const resolved = await resolve(prisma.freeDeliveryPromo, id);
    if (!resolved) return { error: "not_found" };
    return prisma.$transaction(async (tx) => {
      const row = await tx.freeDeliveryPromo.findUnique({ where: { id: resolved } });
      if (!row) return { error: "not_found" };
      if (!row.isActive) return { error: "inactive" };
      if (changes.totalSlots != null && Number(changes.totalSlots) < row.usedOrders) {
        return { error: "below_used", usedSlots: row.usedOrders };
      }
      const plan =
        changes.totalBudget !== undefined
          ? calculatePromoBudgetPlan({
              totalBudgetNaira: changes.totalBudget,
              perUseNaira: changes.estimatedFeePerOrder ?? toNaira(row.estimatedFeePerOrder) ?? 1000,
              explicitLimit: changes.totalSlots ?? row.maxOrders,
            })
          : null;
      const metadata = { ...(row.metadata || {}), ...(changes.name ? { name: String(changes.name).trim() } : {}) };
      const promo = await tx.freeDeliveryPromo.update({
        where: { id: resolved },
        data: {
          ...(changes.totalSlots != null && { maxOrders: Number(changes.totalSlots) }),
          ...(plan && {
            totalBudget: plan.totalBudgetKobo == null ? null : BigInt(plan.totalBudgetKobo),
            estimatedFeePerOrder: plan.totalBudgetKobo != null ? plan.perUseKobo : null,
            ...(changes.totalSlots == null && plan.effectiveUsageLimit != null ? { maxOrders: plan.effectiveUsageLimit } : {}),
          }),
          ...(changes.startsAt && { startsAt: new Date(changes.startsAt) }),
          ...(changes.endsAt && { endsAt: new Date(changes.endsAt) }),
          metadata,
        },
      });
      return { promo: platformShape(promo) };
    });
  },
  async setPlatformActive(id, active, resetSlots = false) {
    const resolved = await resolve(prisma.freeDeliveryPromo, id);
    if (!resolved) return { error: "not_found" };
    return prisma.$transaction(
      async (tx) => {
        const row = await tx.freeDeliveryPromo.findUnique({ where: { id: resolved } });
        if (!row) return { error: "not_found" };
        if (active && (await tx.freeDeliveryPromo.findFirst({ where: { isActive: true, id: { not: resolved } } }))) {
          return { error: "active_exists" };
        }
        return {
          promo: platformShape(
            await tx.freeDeliveryPromo.update({
              where: { id: resolved },
              data: {
                isActive: active,
                ...(active ? { exhaustedAt: null } : {}),
                ...(resetSlots && { usedOrders: 0, spentAmount: BigInt(0) }),
              },
            })
          ),
        };
      },
      { isolationLevel: "Serializable" }
    );
  },
  async platformStats(id) {
    const resolved = await resolve(prisma.freeDeliveryPromo, id);
    if (!resolved) return null;
    const [promo, claims] = await Promise.all([
      prisma.freeDeliveryPromo.findUnique({ where: { id: resolved } }),
      prisma.freeDeliveryClaim.findMany({
        where: { promoId: resolved },
        include: { user: { select: { legacyMongoId: true, firstname: true, lastname: true, fullName: true, email: true, avatar: true, phone: true } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    if (!promo) return null;
    const shapedClaims = claims.map((c) => ({
      ...c,
      _id: legacy(c),
      userId: c.user ? { ...c.user, _id: legacy(c.user) } : null,
      deliveryFeeWaived: c.waivedAmount > 0 ? c.waivedAmount / 100 : Number(c.metadata?.deliveryFeeWaived || 0),
    }));
    const daily = new Map();
    for (const c of shapedClaims) {
      const day = c.createdAt.toISOString().slice(0, 10);
      const cur = daily.get(day) || { _id: day, count: 0, savings: 0 };
      cur.count++;
      cur.savings += c.deliveryFeeWaived;
      daily.set(day, cur);
    }
    return {
      promo: platformShape(promo),
      claims: shapedClaims,
      statsOverTime: [...daily.values()],
      totalSavings: shapedClaims.reduce((s, c) => s + c.deliveryFeeWaived, 0),
      totalClaims: claims.length,
    };
  },
  async listVendor() {
    return (
      await prisma.vendorDeliveryPromo.findMany({
        include: { vendor: { select: { legacyMongoId: true, storeName: true, logo: true, address: true } } },
        orderBy: { createdAt: "desc" },
      })
    ).map(vendorShape);
  },
  async getVendorPromo(id) {
    const resolved = await resolve(prisma.vendorDeliveryPromo, id);
    return resolved
      ? vendorShape(
          await prisma.vendorDeliveryPromo.findUnique({
            where: { id: resolved },
            include: { vendor: { select: { legacyMongoId: true, storeName: true, logo: true, address: true } } },
          })
        )
      : null;
  },
  async getVendorActive(vendorToken) {
    const vendorId = await resolve(prisma.vendor, vendorToken);
    if (!vendorId) return null;
    return vendorShape(
      await prisma.vendorDeliveryPromo.findFirst({
        where: { vendorId, isActive: true },
        include: { vendor: { select: { legacyMongoId: true, storeName: true, logo: true, address: true } } },
      })
    );
  },
  async createVendor({ vendorId: token, startsAt, endsAt, maxOrders, totalBudget, estimatedFeePerOrder, adminNote, createdByAdminId }) {
    const vendorId = await resolve(prisma.vendor, token);
    if (!vendorId) return { error: "vendor_not_found" };
    const plan = calculatePromoBudgetPlan({
      totalBudgetNaira: totalBudget,
      perUseNaira: estimatedFeePerOrder ?? 1000,
      explicitLimit: maxOrders,
    });
    const effectiveMaxOrders = plan.effectiveUsageLimit ?? (maxOrders == null || maxOrders === "" ? null : Number(maxOrders));

    return prisma.$transaction(
      async (tx) => {
        if (await tx.vendorDeliveryPromo.findFirst({ where: { vendorId, isActive: true } })) return { error: "active_exists" };
        const promo = await tx.vendorDeliveryPromo.create({
          data: {
            vendorId,
            startsAt,
            endsAt,
            maxOrders: effectiveMaxOrders,
            usedOrders: 0,
            totalBudget: plan.totalBudgetKobo == null ? null : BigInt(plan.totalBudgetKobo),
            estimatedFeePerOrder: plan.totalBudgetKobo != null ? plan.perUseKobo : null,
            createdByAdminId: createdByAdminId && uuid.test(String(createdByAdminId)) ? String(createdByAdminId) : null,
            isActive: true,
            metadata: { adminNote: adminNote || "" },
          },
          include: { vendor: { select: { legacyMongoId: true, storeName: true, logo: true, address: true } } },
        });
        await tx.vendor.update({ where: { id: vendorId }, data: { hasActiveDeliveryPromo: true } });
        return { promo: vendorShape(promo) };
      },
      { isolationLevel: "Serializable" }
    );
  },
  async deactivateVendor(id) {
    const resolved = await resolve(prisma.vendorDeliveryPromo, id);
    if (!resolved) return null;
    return prisma.$transaction(async (tx) => {
      const row = await tx.vendorDeliveryPromo.update({
        where: { id: resolved },
        data: { isActive: false },
        include: { vendor: { select: { legacyMongoId: true, storeName: true, logo: true, address: true } } },
      });
      const other = await tx.vendorDeliveryPromo.count({ where: { vendorId: row.vendorId, isActive: true } });
      if (!other) await tx.vendor.update({ where: { id: row.vendorId }, data: { hasActiveDeliveryPromo: false } });
      return vendorShape(row);
    });
  },
};
