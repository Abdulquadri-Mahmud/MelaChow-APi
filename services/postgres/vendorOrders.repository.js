import prisma from "../../config/prisma.js";
import { koboToNaira, orderItemToNaira } from "../../utils/moneyContract.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Vendors must only ever see orders whose payment actually succeeded
// (or paid orders that were subsequently refunded). Unpaid / abandoned /
// failed checkout attempts stay hidden from the kitchen Order Desk.
export const VENDOR_VISIBLE_PAYMENT_STATUSES = ["paid", "refunded"];

export const getVendorOrderAutoCancelMinutes = () => {
  const parsed = Number(process.env.VENDOR_ORDER_AUTO_CANCEL_MINUTES || 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 10;
};

export const isVendorVisiblePaymentStatus = (status) =>
  VENDOR_VISIBLE_PAYMENT_STATUSES.includes(String(status || "").trim().toLowerCase());

const legacyId = (record) => record?.legacyMongoId || record?.id || null;

const compactObject = (value) =>
  Object.fromEntries(Object.entries(value).filter(([, fieldValue]) => fieldValue !== undefined && fieldValue !== null));

const resolveId = async (model, id) => {
  if (!id) return null;
  if (uuidPattern.test(String(id))) return String(id);

  const record = await model.findUnique({
    where: { legacyMongoId: String(id) },
    select: { id: true },
  });

  return record?.id || null;
};

const userShape = (user) => {
  if (!user) return null;
  return compactObject({
    _id: legacyId(user),
    fullName: user.fullName,
    firstname: user.firstname,
    lastname: user.lastname,
    phone: user.phone,
    email: user.email,
    avatar: user.avatar,
  });
};

const dietaryShape = (value) => (value === "non_veg" ? "non-veg" : value);

const orderItemShape = (item) => orderItemToNaira({
  _id: legacyId(item),
  type: item.type,
  foodId: item.menuItem?.legacyMongoId || item.foodId,
  portionId: item.portion?.legacyMongoId || item.portionId,
  variantId: item.comboItem?.legacyMongoId || item.variantId,
  restaurantId: item.restaurant?.legacyMongoId || item.restaurantId,
  storeName: item.storeName,
  variant: item.variant,
  name: item.name,
  image_url: item.imageUrl,
  portion_label: item.portionLabel,
  quantity: item.quantity,
  portion_quantity: item.portionQuantity,
  price: item.price,
  note: item.note,
  meal_group_label: item.mealGroupLabel,
  dietary_type: dietaryShape(item.dietaryType),
  item_type: item.itemType,
  selected_options: item.selectedOptions,
  metadata: item.metadata,
});

const vendorDeliveryFeeShape = (fee) => ({
  restaurantId: fee.restaurant?.legacyMongoId || fee.restaurantId,
  deliveryFee: koboToNaira(fee.deliveryFee),
});

const riderShape = (rider, provider = "melachow") => {
  if (!rider || typeof rider !== "object") return null;
  const fullName =
    rider.fullName ||
    rider.name ||
    `${rider.firstname || ""} ${rider.lastname || ""}`.trim() ||
    null;
  const shaped = compactObject({
    _id: legacyId(rider) || rider.riderId || null,
    id: rider.id || rider.riderId || legacyId(rider) || null,
    name: fullName,
    fullName,
    phone: rider.phone || rider.phoneNumber || null,
    vehicleType: rider.vehicleType || rider.vehicle?.type || null,
    vehiclePlate:
      rider.vehiclePlate ||
      rider.plateNumber ||
      rider.licensePlate ||
      rider.vehicle?.plateNumber ||
      null,
    vehicleOwnership: rider.vehicleOwnership || null,
    avatar: rider.avatar || rider.profileImageUrl || null,
    rating: rider.rating ?? rider.averageRating ?? null,
    status: rider.status || null,
    provider: rider.provider || provider,
  });
  return Object.keys(shaped).length ? shaped : null;
};

const logisticsDeliveryShape = (delivery) => {
  if (!delivery) return null;
  const provider = delivery.provider || "samka";
  return compactObject({
    id: delivery.id,
    provider,
    externalDeliveryId: delivery.externalDeliveryId,
    externalStatus: delivery.externalStatus,
    dispatchStatus: delivery.dispatchStatus,
    assignedRider: riderShape(delivery.assignedRider, provider),
    lastSyncedAt: delivery.lastSyncedAt,
    createdAt: delivery.createdAt,
    updatedAt: delivery.updatedAt,
  });
};

const userOrderShape = (order) => {
  if (!order) return null;
  return {
    _id: legacyId(order),
    userId: userShape(order.user),
    items: (order.items || []).map(orderItemShape),
    vendorDeliveryFees: (order.vendorDeliveryFees || []).map(vendorDeliveryFeeShape),
    deliveryAddress: order.deliveryAddress,
    phone: order.phone,
    restaurantNotes: order.restaurantNotes,
    subtotal: koboToNaira(order.subtotal),
    deliveryFee: koboToNaira(order.deliveryFee),
    serviceFee: koboToNaira(order.serviceFee),
    walletAmount: koboToNaira(order.walletAmountKobo),
    rewardCredit: koboToNaira(order.rewardCreditKobo),
    appliedDiscount: order.appliedDiscount,
    freeDeliveryPromo: order.freeDeliveryPromo,
    vendorDeliveryPromo: order.vendorDeliveryPromo,
    total: koboToNaira(order.total),
    orderId: order.orderCode,
    paymentStatus: order.paymentStatus,
    paymentReference: order.paymentReference,
    idempotencyKey: order.idempotencyKey,
    orderStatus: order.orderStatus,
    riderId: riderShape(order.rider) || order.riderId,
    riderAssignment: order.riderAssignment,
    riderEarnings: koboToNaira(order.riderEarnings),
    statusLog: order.statusLog,
    optionStockReservedAt: order.optionStockReservedAt,
    optionStockRestoredAt: order.optionStockRestoredAt,
    portionStockReservedAt: order.portionStockReservedAt,
    portionStockRestoredAt: order.portionStockRestoredAt,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    moneyUnit: "naira",
    __v: 0,
  };
};

const customerOrderShape = (order) => {
  const result = userOrderShape(order);
  if (["delivered", "completed"].includes(String(order?.orderStatus || "").toLowerCase())) {
    result.riderId = null;
    result.riderAssignment = null;
  }
  return result;
};

const vendorOrderShape = (vendorOrder) => {
  const autoCancelMinutes = getVendorOrderAutoCancelMinutes();
  const baseTimestamp = vendorOrder.userOrder?.createdAt || vendorOrder.createdAt;
  const parsedBaseMs = baseTimestamp ? new Date(baseTimestamp).getTime() : NaN;
  const autoCancelAt = Number.isFinite(parsedBaseMs)
    ? new Date(parsedBaseMs + autoCancelMinutes * 60 * 1000).toISOString()
    : null;

  const acceptedAssignment = Array.isArray(vendorOrder.riderAssignments)
    ? vendorOrder.riderAssignments.find((entry) => entry.status === "accepted" && entry.rider)
    : null;
  const logisticsDelivery = logisticsDeliveryShape(vendorOrder.logisticsDelivery);
  const resolvedRider =
    riderShape(vendorOrder.rider, "melachow") ||
    riderShape(vendorOrder.userOrder?.rider, "melachow") ||
    logisticsDelivery?.assignedRider ||
    riderShape(
      vendorOrder.userOrder?.riderAssignment?.rider,
      vendorOrder.userOrder?.riderAssignment?.provider || "samka",
    ) ||
    riderShape(acceptedAssignment?.rider, "melachow") ||
    null;

  return {
    _id: legacyId(vendorOrder),
    restaurantId: vendorOrder.restaurant?.legacyMongoId || vendorOrder.restaurantId,
    userOrderId: userOrderShape(vendorOrder.userOrder),
    items: (vendorOrder.items || []).map(orderItemToNaira),
    commission: koboToNaira(vendorOrder.commission),
    vendorTotal: koboToNaira(vendorOrder.vendorTotal),
    customerNote: vendorOrder.customerNote,
    deliveryShare: koboToNaira(vendorOrder.deliveryShare),
    escrowAmount: koboToNaira(vendorOrder.escrowAmount),
    escrowReleased: vendorOrder.escrowReleased,
    orderStatus: vendorOrder.orderStatus,
    riderId: resolvedRider || vendorOrder.riderId,
    rider: resolvedRider,
    logisticsDelivery,
    cityId: vendorOrder.cityId,
    stateId: vendorOrder.stateId,
    autoCancelMinutes,
    autoCancelAt,
    createdAt: vendorOrder.createdAt,
    updatedAt: vendorOrder.updatedAt,
    moneyUnit: "naira",
    __v: 0,
  };
};

const vendorOrderInclude = {
  restaurant: {
    select: {
      id: true,
      legacyMongoId: true,
    },
  },
  rider: {
    select: {
      id: true,
      legacyMongoId: true,
      name: true,
      phone: true,
      vehicleType: true,
      vehicleOwnership: true,
      avatar: true,
      status: true,
    },
  },
  logisticsDelivery: {
    select: {
      id: true,
      provider: true,
      externalDeliveryId: true,
      externalStatus: true,
      dispatchStatus: true,
      assignedRider: true,
      lastSyncedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  riderAssignments: {
    orderBy: { createdAt: "desc" },
    take: 5,
    include: {
      rider: {
        select: {
          id: true,
          legacyMongoId: true,
          name: true,
          phone: true,
          vehicleType: true,
          vehicleOwnership: true,
          avatar: true,
          status: true,
        },
      },
    },
  },
  userOrder: {
    include: {
      user: {
        select: {
          id: true,
          legacyMongoId: true,
          fullName: true,
          firstname: true,
          lastname: true,
          phone: true,
          email: true,
          avatar: true,
        },
      },
      rider: {
        select: {
          id: true,
          legacyMongoId: true,
          name: true,
          phone: true,
          vehicleType: true,
          vehicleOwnership: true,
          avatar: true,
          status: true,
        },
      },
      items: {
        include: {
          menuItem: {
            select: {
              id: true,
              legacyMongoId: true,
            },
          },
          portion: {
            select: {
              id: true,
              legacyMongoId: true,
            },
          },
          comboItem: {
            select: {
              id: true,
              legacyMongoId: true,
            },
          },
          restaurant: {
            select: {
              id: true,
              legacyMongoId: true,
            },
          },
        },
      },
      vendorDeliveryFees: {
        include: {
          restaurant: {
            select: {
              id: true,
              legacyMongoId: true,
            },
          },
        },
      },
    },
  },
};

const customerOrderInclude = {
  user: {
    select: { id: true, legacyMongoId: true, fullName: true, firstname: true, lastname: true, phone: true, email: true, avatar: true },
  },
  rider: {
    select: { id: true, legacyMongoId: true, name: true, phone: true, vehicleType: true, vehicleOwnership: true, avatar: true, status: true },
  },
  items: {
    include: {
      menuItem: { select: { id: true, legacyMongoId: true } },
      portion: { select: { id: true, legacyMongoId: true } },
      comboItem: { select: { id: true, legacyMongoId: true } },
      restaurant: { select: { id: true, legacyMongoId: true } },
    },
  },
  vendorDeliveryFees: { include: { restaurant: { select: { id: true, legacyMongoId: true } } } },
};

export const vendorOrdersRepository = {
  async listCustomerOrders(userToken) {
    const userId = await resolveId(prisma.user, userToken);
    if (!userId) return [];
    const [orders, userReviews] = await Promise.all([
      prisma.order.findMany({
        where: { userId },
        include: customerOrderInclude,
        orderBy: { createdAt: "desc" },
      }),
      prisma.review.findMany({
        where: { userId },
        select: { vendorId: true, foodId: true, createdAt: true },
      }),
    ]);

    return orders.map((order) => {
      const shaped = customerOrderShape(order);
      const orderCreatedMs = new Date(order.createdAt || 0).getTime();
      const orderVendorIds = new Set(
        [
          ...(order.vendorOrders || []).map((vo) => vo.restaurantId),
          ...(order.items || []).map((item) => item.restaurantId),
        ]
          .filter(Boolean)
          .map(String)
      );
      const orderFoodIds = new Set(
        (order.items || [])
          .map((item) => item.foodId)
          .filter(Boolean)
          .map(String)
      );

      const isReviewed = userReviews.some((rev) => {
        const revMs = new Date(rev.createdAt || 0).getTime();
        if (orderCreatedMs > 0 && revMs < orderCreatedMs) return false;
        if (rev.foodId && orderFoodIds.has(String(rev.foodId))) return true;
        if (rev.vendorId && orderVendorIds.has(String(rev.vendorId))) return true;
        return false;
      });

      return {
        ...shaped,
        isReviewed,
        hasReview: isReviewed,
      };
    });
  },

  async getCustomerOrder(orderToken, userToken) {
    const userId = await resolveId(prisma.user, userToken);
    if (!userId) return null;
    const order = await prisma.order.findFirst({
      where: {
        userId,
        ...(uuidPattern.test(String(orderToken))
          ? { id: String(orderToken) }
          : /^[0-9a-fA-F]{24}$/.test(String(orderToken))
            ? { legacyMongoId: String(orderToken) }
            : { orderCode: String(orderToken) }),
      },
      include: customerOrderInclude,
    });
    if (!order) return null;
    const vendorOrders = await prisma.vendorOrder.findMany({ where: { userOrderId: order.id }, include: vendorOrderInclude });
    const statuses = vendorOrders.map((entry) => entry.orderStatus);
    const priority = ["refunded", "failed", "cancelled", "completed", "delivered", "out_for_delivery", "rider_assigned", "ready_for_pickup", "preparing", "accepted", "pending"];
    const customerOrder = customerOrderShape(order);
    const customerVendorOrders = vendorOrders.map(vendorOrderShape);
    if (["delivered", "completed"].includes(String(order.orderStatus || "").toLowerCase())) {
      customerVendorOrders.forEach((vendorOrder) => {
        vendorOrder.riderId = null;
        vendorOrder.rider = null;
        vendorOrder.logisticsDelivery = null;
      });
    }
    return {
      order: customerOrder,
      vendorOrders: customerVendorOrders,
      deliveryOtp: null,
      trackingStatus: priority.find((status) => statuses.includes(status)) || order.orderStatus,
    };
  },

  async cancelCustomerOrder(orderToken, userToken, options = {}) {
    const reason = options.reason || "customer_cancel";
    const source = options.source || "postgres_customer_cancel";
    const changedBy = options.changedBy || "customer";
    const userId = await resolveId(prisma.user, userToken);
    if (!userId) return { error: "not_found" };

    const whereOrder = {
      userId,
      ...(uuidPattern.test(String(orderToken))
        ? { id: String(orderToken) }
        : /^[0-9a-fA-F]{24}$/.test(String(orderToken))
          ? { legacyMongoId: String(orderToken) }
          : { orderCode: String(orderToken) }),
    };

    return prisma.$transaction(async (tx) => {
      // Read order & existing refund INSIDE Serializable transaction to eliminate double-refund / cancel-vs-accept races
      const order = await tx.order.findFirst({
        where: whereOrder,
        include: { vendorOrders: { include: { restaurant: { select: { id: true, legacyMongoId: true } } } } },
      });
      if (!order) return { error: "not_found" };

      const refundKey = `order_cancel_refund:${order.id}`;
      const existingRefund = await tx.refund.findFirst({
        where: { OR: [{ idempotencyKey: refundKey }, { orderId: order.id }] },
      });
      if (existingRefund) return { order, refund: existingRefund, vendorOrders: order.vendorOrders };
      if (order.orderStatus !== "pending") return { error: "not_pending" };

      const hasReleasedEscrow = (order.vendorOrders || []).some((vo) => vo.escrowReleased);
      if (hasReleasedEscrow) return { error: "escrow_already_released" };

      // Atomic conditional transition: only transition if still pending
      const statusLog = Array.isArray(order.statusLog) ? order.statusLog : [];
      const orderTransition = await tx.order.updateMany({
        where: { id: order.id, orderStatus: "pending" },
        data: {
          orderStatus: "cancelled",
          statusLog: [...statusLog, { status: "cancelled", changedBy, timestamp: new Date().toISOString() }],
        },
      });
      if (orderTransition.count !== 1) return { error: "not_pending" };

      let credited = order.paymentStatus !== "paid";
      let refund = null;
      if (order.paymentStatus === "paid" && Number(order.total || 0) > 0) {
        const adminWallet = await tx.wallet.findFirst({ where: { ownerModel: "Admin" }, orderBy: { createdAt: "asc" } });
        if (adminWallet) {
          const debit = await tx.wallet.updateMany({
            where: { id: adminWallet.id, balance: { gte: order.total } },
            data: { balance: { decrement: order.total } },
          });
          if (debit.count === 1) {
            const userWallet = await tx.wallet.upsert({
              where: { ownerId_ownerModel: { ownerId: order.userId, ownerModel: "User" } },
              create: { ownerId: order.userId, ownerModel: "User", balance: order.total },
              update: { balance: { increment: order.total } },
            });
            await tx.walletTransaction.createMany({
              data: [
                {
                  walletId: adminWallet.id,
                  type: "debit",
                  amount: order.total,
                  transactionType: "refund",
                  orderId: order.id,
                  reference: order.paymentReference || order.orderCode,
                  idempotencyKey: `${refundKey}:admin_debit`,
                  description: `Cancellation refund for ${order.orderCode}`,
                  metadata: { source, reason },
                },
                {
                  walletId: userWallet.id,
                  type: "credit",
                  amount: order.total,
                  transactionType: "refund",
                  orderId: order.id,
                  reference: order.paymentReference || order.orderCode,
                  idempotencyKey: `${refundKey}:user_credit`,
                  description: `Refund for cancelled Order ${order.orderCode}`,
                  metadata: { source, reason },
                },
              ],
            });
            credited = true;
          }
        }

        if (credited) {
          await tx.order.update({
            where: { id: order.id },
            data: { paymentStatus: "refunded" },
          });
          if (order.paymentReference) {
            await tx.paymentAttempt.updateMany({
              where: { reference: order.paymentReference },
              data: { status: "refunded", recoveryState: "refunded", refundedAt: new Date() },
            });
          }
        }

        refund = await tx.refund.create({
          data: {
            orderId: order.id,
            userId: order.userId,
            amount: BigInt(order.total),
            reason,
            status: credited ? "completed" : "pending",
            idempotencyKey: refundKey,
            paymentReference: order.paymentReference || null,
            refundChannel: "wallet",
            walletAmountKobo: BigInt(order.total),
            externalAmountKobo: 0n,
            reconciliationStatus: credited ? "reconciled" : "requires_review",
            reconciledAt: credited ? new Date() : null,
            completedAt: credited ? new Date() : null,
            metadata: { walletCreditSucceeded: credited, source },
          },
        });
      }

      await tx.vendorOrder.updateMany({
        where: { userOrderId: order.id, orderStatus: { notIn: ["delivered", "completed"] } },
        data: { orderStatus: "cancelled", escrowAmount: 0 },
      });

      return { order, refund: refund || { amount: 0, status: "not_required" }, vendorOrders: order.vendorOrders };
    }, { isolationLevel: "Serializable" });
  },

  async autoCancelStalePendingOrders({ olderThanMinutes = 10, limit = 50 } = {}) {
    const cutoff = new Date(Date.now() - Number(olderThanMinutes || 10) * 60 * 1000);
    const candidates = await prisma.order.findMany({
      where: {
        paymentStatus: "paid",
        orderStatus: "pending",
        // Use updatedAt (updated when paymentStatus transitions to 'paid') rather than createdAt
        // so customers taking several minutes on Paystack do not shorten the vendor accept window.
        updatedAt: { lte: cutoff },
        vendorOrders: { some: {}, every: { orderStatus: "pending" } },
      },
      select: { id: true, legacyMongoId: true, userId: true, orderCode: true, total: true },
      orderBy: { updatedAt: "asc" },
      take: limit,
    });

    const results = [];
    for (const order of candidates) {
      try {
        const result = await this.cancelCustomerOrder(order.id, order.userId, {
          reason: "auto_cancel",
          source: "postgres_vendor_timeout",
          changedBy: "system:vendor_timeout",
        });
        results.push({
          id: order.id,
          orderDatabaseId: order.legacyMongoId || order.id,
          orderId: order.id,
          orderCode: order.orderCode,
          userId: order.userId,
          order: result.order ? { ...result.order, orderId: order.orderCode, moneyUnit: "kobo" } : null,
          refund: result.refund || null,
          refundAmount: result.refund?.amount != null ? Number(result.refund.amount) : Number(order.total || 0),
          vendorOrders: result.vendorOrders || [],
          success: !result.error,
          error: result.error || null,
        });
      } catch (error) {
        results.push({ id: order.id, orderId: order.id, orderCode: order.orderCode, success: false, error: error.message });
      }
    }
    return results;
  },

  async listVendorOrders(vendorId) {
    const resolvedVendorId = await resolveId(prisma.vendor, vendorId);
    if (!resolvedVendorId) return [];

    const vendorOrders = await prisma.vendorOrder.findMany({
      where: {
        restaurantId: resolvedVendorId,
        userOrder: {
          paymentStatus: { in: VENDOR_VISIBLE_PAYMENT_STATUSES },
        },
      },
      orderBy: { createdAt: "desc" },
      include: vendorOrderInclude,
    });

    return vendorOrders.map(vendorOrderShape);
  },

  async getVendorOrder(vendorOrderId, { includeUnpaid = false } = {}) {
    const vendorOrder = await prisma.vendorOrder.findFirst({
      where: uuidPattern.test(String(vendorOrderId)) ? { id: vendorOrderId } : { legacyMongoId: String(vendorOrderId) },
      include: vendorOrderInclude,
    });

    if (!vendorOrder) return null;
    if (!includeUnpaid && !isVendorVisiblePaymentStatus(vendorOrder.userOrder?.paymentStatus)) {
      return null;
    }

    return vendorOrderShape(vendorOrder);
  },
};
