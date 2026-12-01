import prisma from "../../config/prisma.js";
import { koboToNaira } from "../../utils/moneyContract.js";

const legacyId = (row) => row?.legacyMongoId || row?.id || null;
const sanitizePayoutDetails = (payoutDetails) => {
  if (!payoutDetails || typeof payoutDetails !== "object") return null;
  const { recipientCode, bankCode, ...safe } = payoutDetails;
  return safe;
};

const publicRow = (row) => {
  if (!row) return null;
  const { password, resetPasswordToken, resetPasswordExpires, passwordSetupToken, passwordSetupExpires, otp, otpExpires, loginOtpHash, loginOtpExpires, ...safe } = row;
  if (safe.payoutDetails && typeof safe.payoutDetails === "object") {
    safe.payoutDetails = sanitizePayoutDetails(safe.payoutDetails);
  }
  return { ...safe, _id: legacyId(row), id: legacyId(row), __v: 0 };
};
const walletShape = (wallet) => wallet ? {
  ...wallet,
  _id: legacyId(wallet),
  id: legacyId(wallet),
  balance: koboToNaira(wallet.balance),
  totalEarned: koboToNaira(wallet.totalEarned),
  totalWithdrawn: koboToNaira(wallet.totalWithdrawn),
moneyUnit: "naira",
  ...(Array.isArray(wallet.transactions) ? {
    transactions: wallet.transactions.map((tx) => ({
      ...tx,
      _id: legacyId(tx),
      id: legacyId(tx),
      amount: koboToNaira(tx.amount),
      reportingAmount: tx.reportingAmount == null ? null : koboToNaira(tx.reportingAmount),
      moneyUnit: "naira",
    })),
  } : {}),
} : null;
const walletsByOwner = async (ownerModel, ownerIds) => {
  if (!ownerIds.length) return new Map();
  const wallets = await prisma.wallet.findMany({ where: { ownerModel, ownerId: { in: ownerIds } } });
  return new Map(wallets.map((wallet) => [wallet.ownerId, walletShape(wallet)]));
};
const resolve = async (model, token) => {
  const value = String(token || "");
  if (!value) return null;
  return model.findFirst({ where: { OR: [{ legacyMongoId: value }, ...(value.length === 36 ? [{ id: value }] : [])] } });
};

export const adminDirectoryRepository = {
  async listUsers(query = {}) {
    const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 5), 100);
    const where = {};
    if (query.verified !== undefined) where.isVerified = query.verified === "true";
    if (query.suspended !== undefined) where.suspended = query.suspended === "true";
    if (query.banned !== undefined) where.banned = query.banned === "true";
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    if (query.customerAge === "today") { const today = new Date(); today.setHours(0, 0, 0, 0); where.createdAt = { gte: today }; }
    else if (query.customerAge === "new") where.createdAt = { gte: thirtyDaysAgo };
    else if (query.customerAge === "existing") where.createdAt = { lt: thirtyDaysAgo };
    if (query.search) where.OR = ["firstname", "lastname", "fullName", "email", "phone"].map((field) => ({ [field]: { contains: String(query.search).trim(), mode: "insensitive" } }));
    const [rows, total] = await Promise.all([
      prisma.user.findMany({ where, include: { _count: { select: { orders: true } } }, orderBy: [{ createdAt: query.sort === "oldest" ? "asc" : "desc" }, { id: query.sort === "oldest" ? "asc" : "desc" }], skip: (page - 1) * limit, take: limit }),
      prisma.user.count({ where }),
    ]);
    const wallets = await walletsByOwner("User", rows.map((row) => row.id));
    const users = rows.map((row) => { const shaped = publicRow(row); delete shaped._count; return { ...shaped, wallet: wallets.get(row.id) || null, walletBalance: koboToNaira(row.walletBalance), orderCount: row._count.orders, moneyUnit: "naira" }; });
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    return { success: true, count: users.length, total, page, limit, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1, users };
  },

  async getUser(token) {
    const row = await resolve(prisma.user, token);
    if (!row) return null;
    const [wallet, orderCount, refunds] = await Promise.all([
      prisma.wallet.findUnique({
        where: { ownerId_ownerModel: { ownerId: row.id, ownerModel: "User" } },
        include: { transactions: { orderBy: { date: "desc" }, take: 25 } },
      }),
      prisma.order.count({ where: { userId: row.id } }),
      prisma.refund.findMany({
        where: { userId: row.id },
        orderBy: { createdAt: "desc" },
        take: 10,
        include: {
          order: { select: { id: true, legacyMongoId: true, orderCode: true, total: true } },
        },
      }),
    ]);
    return {
      ...publicRow(row),
      wallet: walletShape(wallet),
      walletBalance: wallet ? koboToNaira(wallet.balance) : koboToNaira(row.walletBalance),
      orderCount,
      refunds: refunds.map((r) => ({
        _id: legacyId(r),
        orderCode: r.order?.orderCode || null,
        amount: koboToNaira(Number(r.amount || 0)),
        walletAmount: koboToNaira(Number(r.walletAmountKobo || 0)),
        externalAmount: koboToNaira(Number(r.externalAmountKobo || 0)),
        refundChannel: r.refundChannel || "wallet",
        status: r.status,
        reason: r.reason || "",
        externalRefundId: r.externalRefundId || null,
        externalSettlement: r.metadata?.externalSettlement || null,
        createdAt: r.createdAt,
      })),
      moneyUnit: "naira",
    };
  },

  async userStats() {
    const [totalUsers, verifiedUsers, suspendedUsers, bannedUsers] = await Promise.all([prisma.user.count(), prisma.user.count({ where: { isVerified: true } }), prisma.user.count({ where: { suspended: true } }), prisma.user.count({ where: { banned: true } })]);
    return { success: true, stats: { totalUsers, verifiedUsers, suspendedUsers, bannedUsers } };
  },

  async listVendors(query = {}) {
    const where = { deletedAt: null };
    if (query.verified !== undefined) where.verified = query.verified === "true";
    if (query.suspended !== undefined) where.suspended = query.suspended === "true";
    if (query.active !== undefined) where.active = query.active === "true";
    if (query.isApproved !== undefined) where.isApproved = query.isApproved === "true";
    if (query.search) where.OR = ["storeName", "email", "phone"].map((field) => ({ [field]: { contains: String(query.search).trim(), mode: "insensitive" } }));
    const rows = await prisma.vendor.findMany({
      where,
      include: {
        _count: {
          select: {
            menuItems: true,
            legacyFoods: true,
            comboItems: true,
            vendorOrders: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const wallets = await walletsByOwner("Vendor", rows.map((row) => row.id));
    const vendors = rows.map((row) => {
      const shaped = publicRow(row);
      delete shaped._count;
      const wallet = wallets.get(row.id) || null;
      const menuItemCount =
        Number(row._count?.menuItems || 0) +
        Number(row._count?.legacyFoods || 0) +
        Number(row._count?.comboItems || 0);
      const orderCount = Math.max(Number(row.totalOrders || 0), Number(row._count?.vendorOrders || 0));
      const payoutEnabled = Boolean(row.payoutDetails?.payoutEnabled && row.payoutDetails?.accountNumber);
      return {
        ...shaped,
        wallet,
        walletBalance: wallet ? Number(wallet.balance || 0) : 0,
        menuItemCount,
        totalOrders: orderCount,
        payoutEnabled,
        payoutFeeOverride: row.payoutFeeOverride || null,
        totalSales: koboToNaira(row.totalSales),
        flatRateDeliveryFee: koboToNaira(row.flatRateDeliveryFee),
        platformDeliveryFeeOverride: row.platformDeliveryFeeOverride == null ? null : koboToNaira(row.platformDeliveryFeeOverride),
        foods: Array(menuItemCount).fill(null),
        moneyUnit: "naira",
      };
    });
    return { success: true, count: vendors.length, vendors };
  },
  async getVendor(token) {
    const vendor = await resolve(prisma.vendor, token);
    if (!vendor || vendor.deletedAt) return null;
    const [wallet, menuItems, foods, comboItems, menuSections, vendorOrders, withdrawals, vendorDeliveryPromos, vendorDiscounts] = await Promise.all([
      prisma.wallet.findUnique({ where: { ownerId_ownerModel: { ownerId: vendor.id, ownerModel: "Vendor" } }, include: { transactions: { orderBy: { date: "desc" } } } }),
      prisma.menuItem.findMany({
        where: { vendorId: vendor.id },
        include: {
          portions: { orderBy: [{ sortOrder: "asc" }, { price: "asc" }] },
          choiceGroups: {
            orderBy: { sortOrder: "asc" },
            include: { options: { orderBy: { sortOrder: "asc" } } },
          },
          vendorSection: { select: { id: true, name: true, sortOrder: true } },
          platformCategory: { select: { id: true, name: true } },
        },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
      }),
      prisma.food.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" } }),
      prisma.comboItem.findMany({
        where: { vendorId: vendor.id },
        include: {
          vendorSection: { select: { id: true, name: true, sortOrder: true } },
          platformCategory: { select: { id: true, name: true } },
        },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
      }),
      prisma.vendorMenuSection.findMany({
        where: { vendorId: vendor.id, deletedAt: null },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.vendorOrder.findMany({ where: { restaurantId: vendor.id }, include: { userOrder: { select: { id: true, legacyMongoId: true, orderCode: true, paymentStatus: true, total: true, createdAt: true } } }, orderBy: { updatedAt: "desc" } }),
      prisma.withdrawal.findMany({ where: { vendorId: vendor.id }, orderBy: { initiatedAt: "desc" }, take: 50 }),
      prisma.vendorDeliveryPromo.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" }, take: 10 }),
      prisma.discount.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" }, take: 10 }),
    ]);
    const completedStatuses = new Set(["delivered", "completed"]), activeStatuses = new Set(["accepted", "preparing", "ready_for_pickup", "rider_assigned", "out_for_delivery"]);
    const completed = vendorOrders.filter((row) => completedStatuses.has(row.orderStatus));
    const active = vendorOrders.filter((row) => activeStatuses.has(row.orderStatus));
    const cancelled = vendorOrders.filter((row) => row.orderStatus === "cancelled");
    const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field] || 0), 0);
    const paidWithdrawals = withdrawals.filter((row) => row.status === "completed"), pendingWithdrawals = withdrawals.filter((row) => ["pending", "processing"].includes(row.status));
    const shaped = publicRow(vendor);
    return {
      ...shaped,
      hasPassword: Boolean(vendor.password),
      payoutDetails: sanitizePayoutDetails(vendor.payoutDetails),
      payoutFeeOverride: vendor.payoutFeeOverride || null,
      wallet: walletShape(wallet),
      totalSales: koboToNaira(vendor.totalSales),
      flatRateDeliveryFee: koboToNaira(vendor.flatRateDeliveryFee),
      platformDeliveryFeeOverride: vendor.platformDeliveryFeeOverride == null ? null : koboToNaira(vendor.platformDeliveryFeeOverride),
      menuSections: menuSections.map((s) => ({
        _id: s.legacyMongoId || s.id,
        id: s.id,
        name: s.name,
        isVisible: Boolean(s.isVisible),
        sortOrder: s.sortOrder,
      })),
      foods: foods.map((food) => ({
        ...publicRow(food),
        dbId: food.id,
        image_url: Array.isArray(food.images) ? food.images[0] : null,
        price: koboToNaira(food.price),
        packagingFee: koboToNaira(food.packagingFee),
        sectionName: food.category || "Legacy Menu",
        categoryName: food.category || "Legacy",
        moneyUnit: "naira",
      })),
      menuItems: menuItems.map((item) => {
        const shapedPortions = (item.portions || []).map((portion) => ({
          ...publicRow(portion),
          id: portion.id,
          label: portion.label,
          price: koboToNaira(portion.price),
          isDefault: Boolean(portion.isDefault),
          isAvailable: Boolean(portion.isAvailable),
          isInStock: Boolean(portion.isInStock),
          trackStock: Boolean(portion.trackStock),
          stockQuantity: Number(portion.stockQuantity || 0),
        }));
        const defaultPortion = shapedPortions.find((p) => p.isDefault) || shapedPortions[0];
        const minPortionPrice = shapedPortions.length
          ? Math.min(...shapedPortions.map((p) => Number(p.price || 0)))
          : 0;
        const shapedChoiceGroups = (item.choiceGroups || []).map((group) => ({
          _id: group.legacyMongoId || group.id,
          name: group.name,
          min: Number(group.minSelections || 0),
          max: Number(group.maxSelections || 1),
          isRequired: Boolean(group.isRequired),
          options: (group.options || []).map((opt) => ({
            _id: opt.legacyMongoId || opt.id,
            name: opt.label,
            price: koboToNaira(opt.priceModifier || 0),
            isAvailable: Boolean(opt.isAvailable),
            stock: opt.trackStock ? Number(opt.stockQuantity || 0) : "Infinity",
            imageUrl: opt.imageUrl || null,
          })),
        }));
        return {
          ...publicRow(item),
          dbId: item.id,
          image_url: item.imageUrl,
          price: defaultPortion ? defaultPortion.price : minPortionPrice,
          minPrice: minPortionPrice,
          is_available: Boolean(item.isAvailable && item.isInStock),
          isAvailable: Boolean(item.isAvailable),
          isInStock: Boolean(item.isInStock),
          isArchived: Boolean(item.isArchived),
          sectionName: item.vendorSection?.name || item.platformCategory?.name || "Menu",
          categoryName: item.platformCategory?.name || "General",
          portions: shapedPortions,
          choiceGroups: shapedChoiceGroups,
          moneyUnit: "naira",
        };
      }),
      comboItems: comboItems.map((item) => ({
        ...publicRow(item),
        dbId: item.id,
        image_url: item.imageUrl,
        is_available: Boolean(item.isAvailable && item.isInStock),
        isAvailable: Boolean(item.isAvailable),
        isInStock: Boolean(item.isInStock),
        isArchived: Boolean(item.isArchived),
        price: koboToNaira(item.price),
        contents: Array.isArray(item.contents) ? item.contents : [],
        sectionName: item.vendorSection?.name || "Combos",
        categoryName: item.platformCategory?.name || "Combos",
        moneyUnit: "naira",
      })),
      activePromos: {
        deliveryPromos: vendorDeliveryPromos.map((p) => ({
          _id: p.legacyMongoId || p.id,
          isActive: Boolean(p.isActive),
          usedOrders: Number(p.usedOrders || 0),
          maxOrders: p.maxOrders ?? null,
          totalBudget: p.totalBudget == null ? null : koboToNaira(Number(p.totalBudget)),
          spentAmount: koboToNaira(Number(p.spentAmount || 0)),
          startsAt: p.startsAt,
          endsAt: p.endsAt,
        })),
        coupons: vendorDiscounts.map((d) => ({
          _id: d.legacyMongoId || d.id,
          code: d.code,
          description: d.description,
          type: d.type,
          value: d.type === "PERCENTAGE" ? Number(d.value || 0) : koboToNaira(d.value),
          fundedBy: d.fundedBy,
          isActive: Boolean(d.isActive),
          usageCount: Number(d.usageCount || 0),
          usageLimit: d.usageLimit ?? null,
          totalBudget: d.totalBudget == null ? null : koboToNaira(Number(d.totalBudget)),
          spentAmount: koboToNaira(Number(d.spentAmount || 0)),
        })),
      },
      adminOverview: {
        totalOrders: vendorOrders.length,
        completedOrders: completed.length,
        activeOrders: active.length,
        cancelledOrders: cancelled.length,
        grossSales: koboToNaira(vendorOrders.reduce((total, row) => total + Number(row.vendorTotal || 0) + Number(row.commission || 0), 0)),
        commission: koboToNaira(sum(vendorOrders, "commission")),
        escrowHeld: koboToNaira(sum(vendorOrders.filter((row) => !row.escrowReleased), "escrowAmount")),
        escrowReleased: koboToNaira(sum(vendorOrders.filter((row) => row.escrowReleased), "escrowAmount")),
        walletBalance: koboToNaira(wallet?.balance),
        paidOut: koboToNaira(sum(paidWithdrawals, "netAmount")),
        grossWithdrawn: koboToNaira(sum(paidWithdrawals, "requestedAmount")),
        totalTransferFees: koboToNaira(sum(paidWithdrawals, "transferFee")),
        pendingPayout: koboToNaira(Number(wallet?.balance || 0) + sum(pendingWithdrawals, "requestedAmount")),
        inFlightPayout: koboToNaira(sum(pendingWithdrawals, "requestedAmount")),
        payoutCount: paidWithdrawals.length,
        recentOrders: vendorOrders.slice(0, 15).map((row) => ({
          ...publicRow(row),
          parentOrderId: row.userOrder?.legacyMongoId || row.userOrder?.id || null,
          vendorTotal: koboToNaira(row.vendorTotal),
          commission: koboToNaira(row.commission),
          escrowAmount: koboToNaira(row.escrowAmount),
          userOrderId: row.userOrder ? { ...publicRow(row.userOrder), orderId: row.userOrder.orderCode, total: koboToNaira(row.userOrder.total) } : null,
          moneyUnit: "naira",
        })),
        recentWithdrawals: withdrawals.map((w) => ({
          _id: w.legacyMongoId || w.id,
          requestedAmount: koboToNaira(w.requestedAmount),
          transferFee: koboToNaira(w.transferFee),
          netAmount: koboToNaira(w.netAmount),
          status: w.status,
          bankName: w.bankName,
          accountNumber: w.accountNumber,
          accountName: w.accountName,
          reference: w.paystackReference,
          failureReason: w.failureReason || w.providerFailureReason || null,
          initiatedAt: w.initiatedAt,
          settledAt: w.settledAt,
        })),
        historySource: "vendor_orders",
      },
      moneyUnit: "naira",
    };
  },
};