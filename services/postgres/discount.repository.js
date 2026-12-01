import prisma from "../../config/prisma.js";
import { calculatePromoBudgetPlan, computeBudgetStatus } from "./promoBudget.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const resolve = async (model, value) =>
  !value
    ? null
    : uuid.test(String(value))
      ? String(value)
      : (await model.findUnique({ where: { legacyMongoId: String(value) }, select: { id: true } }))?.id || null;
const moneyIn = (value) => Math.round(Number(value || 0) * 100);
const optionalMoneyIn = (value) => (value == null || value === "" ? null : moneyIn(value));
const moneyOut = (value) => (value == null ? null : Number(value) / 100);

const shape = (row) => {
  if (!row) return null;
  const totalBudgetKobo = row.totalBudget == null ? null : Number(row.totalBudget);
  const spentAmountKobo = Number(row.spentAmount || 0);
  const perUseKobo =
    row.perUseAmount != null
      ? Number(row.perUseAmount)
      : row.type === "FIXED"
        ? Number(row.value || 0)
        : row.maxDiscountAmount != null
          ? Number(row.maxDiscountAmount)
          : null;
  const budgetStatus = computeBudgetStatus({
    totalBudgetKobo,
    spentAmountKobo,
    perUseKobo,
    isActive: row.isActive,
    exhaustedAt: row.exhaustedAt,
  });

  return {
    ...row,
    _id: row.legacyMongoId || row.id,
    campaignType: row.campaignType || "COUPON",
    vendorId: row.vendor?.legacyMongoId || row.vendorId,
    targetFoodIds: row.targetFoodIds || [],
    value: row.type === "FIXED" ? row.value / 100 : row.value,
    minOrderAmount: row.minOrderAmount / 100,
    maxDiscountAmount: moneyOut(row.maxDiscountAmount),
    totalBudget: moneyOut(totalBudgetKobo),
    spentAmount: Number(spentAmountKobo) / 100,
    remainingBudget: moneyOut(budgetStatus.remainingBudgetKobo),
    perUseAmount: moneyOut(perUseKobo),
    utilizationPercent: budgetStatus.utilizationPercent,
    isExhausted: budgetStatus.isExhausted,
    statusLabel: budgetStatus.statusLabel,
    targetAcquisitions:
      totalBudgetKobo != null && perUseKobo != null && perUseKobo > 0
        ? Math.floor(totalBudgetKobo / perUseKobo)
        : row.usageLimit,
  };
};

const dataFrom = async (payload) => {
  const campaignType = String(payload.campaignType || "COUPON").toUpperCase() === "REFERRAL" ? "REFERRAL" : "COUPON";
  const perUseNaira =
    payload.perUseAmount != null && payload.perUseAmount !== ""
      ? Number(payload.perUseAmount)
      : payload.type === "FIXED"
        ? Number(payload.value || 0)
        : payload.maxDiscountAmount != null && payload.maxDiscountAmount !== ""
          ? Number(payload.maxDiscountAmount)
          : null;

  const plan = calculatePromoBudgetPlan({
    totalBudgetNaira: payload.totalBudget,
    perUseNaira,
    explicitLimit: payload.usageLimit,
  });

  return {
    code: String(payload.code || "").trim().toUpperCase(),
    description: payload.description || "",
    campaignType,
    type: payload.type,
    value: payload.type === "FIXED" ? moneyIn(payload.value) : Math.round(Number(payload.value)),
    scope: payload.scope,
    vendorId: payload.vendorId ? await resolve(prisma.vendor, payload.vendorId) : null,
    targetFoodIds: await Promise.all((payload.targetFoodIds || []).map((id) => resolve(prisma.menuItem, id))).then((ids) => ids.filter(Boolean)),
    minOrderAmount: moneyIn(payload.minOrderAmount),
    maxDiscountAmount: optionalMoneyIn(payload.maxDiscountAmount),
    totalBudget: plan.totalBudgetKobo == null ? null : BigInt(plan.totalBudgetKobo),
    perUseAmount: plan.perUseKobo,
    createdByAdminId: payload.createdByAdminId && uuid.test(String(payload.createdByAdminId)) ? String(payload.createdByAdminId) : undefined,
    startDate: new Date(payload.startDate || Date.now()),
    endDate: payload.endDate ? new Date(payload.endDate) : null,
    usageLimit: plan.effectiveUsageLimit,
    userUsageLimit: payload.userUsageLimit == null ? 1 : Number(payload.userUsageLimit),
    fundedBy: campaignType === "REFERRAL" ? "PLATFORM" : payload.fundedBy,
    isActive: payload.isActive !== false,
  };
};

export const discountRepository = {
  async byCode(code) {
    return shape(
      await prisma.discount.findUnique({
        where: { code: String(code).toUpperCase() },
        include: { vendor: { select: { legacyMongoId: true } } },
      })
    );
  },
  async get(id) {
    const resolved = await resolve(prisma.discount, id);
    return resolved
      ? shape(await prisma.discount.findUnique({ where: { id: resolved }, include: { vendor: { select: { legacyMongoId: true } } } }))
      : null;
  },
  async list(vendorId) {
    const id = vendorId ? await resolve(prisma.vendor, vendorId) : null;
    const where = vendorId ? { OR: [{ vendorId: id || undefined }, { scope: { in: ["GLOBAL_ORDER", "DELIVERY_FEE"] } }] } : {};
    return (
      await prisma.discount.findMany({
        where,
        include: { vendor: { select: { legacyMongoId: true } } },
        orderBy: { createdAt: "desc" },
      })
    ).map(shape);
  },
  async create(payload) {
    return shape(
      await prisma.discount.create({
        data: await dataFrom(payload),
        include: { vendor: { select: { legacyMongoId: true } } },
      })
    );
  },
  async update(id, payload) {
    const resolved = await resolve(prisma.discount, id);
    if (!resolved) return null;
    const updateData = await dataFrom(payload);
    delete updateData.createdByAdminId;
    return shape(
      await prisma.discount.update({
        where: { id: resolved },
        data: updateData,
        include: { vendor: { select: { legacyMongoId: true } } },
      })
    );
  },
  async setActive(id, isActive) {
    const resolved = await resolve(prisma.discount, id);
    return resolved
      ? shape(
          await prisma.discount.update({
            where: { id: resolved },
            data: { isActive, ...(isActive ? { exhaustedAt: null } : {}) },
          })
        )
      : null;
  },
  async remove(id) {
    const resolved = await resolve(prisma.discount, id);
    return resolved ? shape(await prisma.discount.delete({ where: { id: resolved } })) : null;
  },
  async usageCounts(discountId, { userId, hashedDeviceId, phoneHash }) {
    const id = await resolve(prisma.discount, discountId);
    const resolvedUser = await resolve(prisma.user, userId);
    if (!id) return { total: 0, identity: 0 };
    const [total, identity] = await Promise.all([
      prisma.discountUsage.count({ where: { discountId: id } }),
      prisma.discountUsage.count({
        where: {
          discountId: id,
          OR: [
            { userId: resolvedUser || undefined },
            { hashedDeviceId: hashedDeviceId || undefined },
            { phoneHash: phoneHash || undefined },
          ].filter((x) => Object.values(x)[0]),
        },
      }),
    ]);
    return { total, identity };
  },
  async recordUsage(discountId, usage) {
    const id = await resolve(prisma.discount, discountId);
    const userId = await resolve(prisma.user, usage.userId);
    const orderId = await resolve(prisma.order, usage.orderId);
    if (!id) return { modifiedCount: 0 };
    const discountAmountKobo = Math.max(0, Math.round(Number(usage.discountAmountKobo ?? Number(usage.discountAmountNaira || 0) * 100)));
    const orderTotalKobo = Math.max(0, Math.round(Number(usage.orderTotalKobo ?? Number(usage.orderTotalNaira || 0) * 100)));

    try {
      await prisma.$transaction(
        async (tx) => {
          const d = await tx.discount.findUnique({ where: { id } });
          if (!d || !d.isActive) throw new Error("LIMIT");
          if (d.usageLimit != null && d.usageCount >= d.usageLimit) throw new Error("LIMIT");
          if (d.totalBudget != null && Number(d.spentAmount) + discountAmountKobo > Number(d.totalBudget)) {
            throw new Error("BUDGET_EXHAUSTED");
          }

          const priorPaidOrders = userId
            ? await tx.order.count({
                where: {
                  userId,
                  paymentStatus: "paid",
                  ...(orderId ? { id: { not: orderId } } : {}),
                },
              })
            : 0;
          const isNewCustomer = Boolean(userId && priorPaidOrders === 0);

          const nextSpent = Number(d.spentAmount) + discountAmountKobo;
          const nextUsageCount = d.usageCount + 1;
          const perUseFloor = d.perUseAmount ?? (d.type === "FIXED" ? d.value : 0);
          const budgetExhausted =
            d.totalBudget != null &&
            (nextSpent >= Number(d.totalBudget) || (perUseFloor > 0 && Number(d.totalBudget) - nextSpent < perUseFloor));
          const limitExhausted = d.usageLimit != null && nextUsageCount >= d.usageLimit;

          await tx.discount.update({
            where: { id },
            data: {
              usageCount: { increment: 1 },
              spentAmount: BigInt(nextSpent),
              ...(budgetExhausted || limitExhausted ? { isActive: false, exhaustedAt: new Date() } : {}),
            },
          });

          await tx.discountUsage.create({
            data: {
              discountId: id,
              userId,
              orderId,
              hashedDeviceId: usage.hashedDeviceId || null,
              phoneHash: usage.phoneHash || null,
              discountAmount: discountAmountKobo,
              orderTotal: orderTotalKobo,
              isNewCustomer,
            },
          });
        },
        { isolationLevel: "Serializable" }
      );
      return { modifiedCount: 1 };
    } catch (error) {
      if (["LIMIT", "BUDGET_EXHAUSTED"].includes(error.message) || error.code === "P2034") return { modifiedCount: 0 };
      throw error;
    }
  },
};
