import prisma from "../../config/prisma.js";
import { usesSamkaLogistics } from "../logistics/samkaLogistics.service.js";
import { koboToNaira, orderItemToNaira } from "../../utils/moneyContract.js";
import {
  calculateDeliveryRevenueSplitKobo,
  calculateRiderPayoutKobo,
  normalizeVehicleOwnership,
} from "./riderPayout.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const mongoIdPattern = /^[0-9a-fA-F]{24}$/;

const defaultPlatformConfig = {
  riderSplitMode: "ownership_tiers",
  companyFleetUsageSharePct: 20,
  companyFleetRiderCommissionPct: 10,
  independentRiderCommissionPct: 10,
  riderFixedPayout: 600,
  riderAssignmentMode: "manual",
  riderPayoutHour: 10,
  commissionEnabled: false,
  commissionRate: 0,
  serviceFeeEnabled: false,
  serviceFeeType: "fixed",
  serviceFeeValue: 0,
  serviceFeeCap: 500,
  paystackFeeBearer: "customer",
  targetContributionPerOrder: 530,
};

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

const userShape = (user) =>
  user
    ? compactObject({
        _id: legacyId(user),
        firstname: user.firstname,
        lastname: user.lastname,
        email: user.email,
        phone: user.phone,
      })
    : null;

const riderShape = (rider) =>
  rider
    ? compactObject({
        _id: legacyId(rider),
        name: rider.name,
        phone: rider.phone,
        avatar: rider.avatar,
        status: rider.status,
        vehicleType: rider.vehicleType,
        vehicleOwnership: rider.vehicleOwnership,
        provider: "melachow",
      })
    : null;

const externalRiderShape = (raw, provider = "samka") => {
  if (!raw || typeof raw !== "object") return null;
  const name =
    raw.name ||
    raw.fullName ||
    [raw.firstName, raw.lastName].filter(Boolean).join(" ").trim() ||
    null;
  const phone = raw.phone || raw.phoneNumber || raw.mobile || null;
  const id = raw.id || raw.riderId || raw._id || null;
  if (!name && !phone && !id) return null;
  return compactObject({
    _id: id ? String(id) : null,
    name: name || "Samka Rider",
    phone,
    avatar: raw.avatar || raw.avatarUrl || raw.photoUrl || null,
    status: raw.status || "assigned",
    vehicleType: raw.vehicleType || raw.vehicle || null,
    plateNumber: raw.plateNumber || raw.vehiclePlate || null,
    provider,
  });
};

const resolveEffectiveRider = (order, vendorOrders = []) => {
  if (order?.rider) return riderShape(order.rider);
  const rows = Array.isArray(vendorOrders) && vendorOrders.length ? vendorOrders : order?.vendorOrders || [];
  for (const vo of rows) {
    if (vo?.rider) return riderShape(vo.rider);
  }
  for (const vo of rows) {
    const ext = externalRiderShape(vo?.logisticsDelivery?.assignedRider, vo?.logisticsDelivery?.provider || "samka");
    if (ext) return ext;
  }
  if (order?.riderAssignment && typeof order.riderAssignment === "object") {
    const ext = externalRiderShape(order.riderAssignment.rider, order.riderAssignment.provider || "samka");
    if (ext) return ext;
  }
  return null;
};

const restaurantShape = (vendor) =>
  vendor
    ? compactObject({
        _id: legacyId(vendor),
        storeName: vendor.storeName,
        logo: vendor.logo,
        deliveryManagedBy: vendor.deliveryManagedBy,
      })
    : null;

const foodShape = (food) =>
  food
    ? compactObject({
        _id: legacyId(food),
        name: food.name,
        image_url: food.imageUrl,
        item_type: food.itemType,
      })
    : null;

const dietaryShape = (value) => (value === "non_veg" ? "non-veg" : value);

const orderItemShape = (item) => orderItemToNaira({
  _id: legacyId(item),
  type: item.type,
  foodId: foodShape(item.menuItem),
  portionId: item.portion?.legacyMongoId || item.portionId,
  variantId: item.comboItem?.legacyMongoId || item.variantId,
  restaurantId: restaurantShape(item.restaurant),
  storeName: item.storeName,
  variant: item.variant,
  name: item.name,
  image_url: item.imageUrl,
  portion_label: item.portionLabel,
  quantity: item.quantity,
  portion_quantity: item.portionQuantity,
  price: item.price,
  note: item.note,
  dietary_type: dietaryShape(item.dietaryType),
  item_type: item.itemType,
  selected_options: item.selectedOptions,
  metadata: item.metadata,
});

const rawOrderItemShape = (item) => orderItemToNaira({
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
  dietary_type: dietaryShape(item.dietaryType),
  item_type: item.itemType,
  selected_options: item.selectedOptions,
  metadata: item.metadata,
});

const vendorDeliveryFeeShape = (fee) => ({
  restaurantId: fee.restaurant?.legacyMongoId || fee.restaurantId,
  deliveryFee: koboToNaira(fee.deliveryFee),
});

const orderShape = (order, { deliveryType = false, activeAssignments = false, vendorOrders = null, financialSummary = null } = {}) => {
  const effectiveVendorOrders = Array.isArray(vendorOrders) ? vendorOrders : order.vendorOrders || [];
  const resolvedRider = resolveEffectiveRider(order, effectiveVendorOrders);
  return {
    _id: legacyId(order),
    userId: userShape(order.user),
    items: (order.items || []).map(orderItemShape),
    vendorDeliveryFees: (order.vendorDeliveryFees || []).map(vendorDeliveryFeeShape),
    deliveryAddress: order.deliveryAddress,
    phone: order.phone,
    subtotal: koboToNaira(order.subtotal),
    deliveryFee: koboToNaira(order.deliveryFee),
    serviceFee: koboToNaira(order.serviceFee),
    appliedDiscount: order.appliedDiscount,
    freeDeliveryPromo: order.freeDeliveryPromo,
    vendorDeliveryPromo: order.vendorDeliveryPromo,
    total: koboToNaira(order.total),
    orderId: order.orderCode,
    paymentStatus: order.paymentStatus,
    paymentReference: order.paymentReference,
    idempotencyKey: order.idempotencyKey,
    orderStatus: order.orderStatus,
    riderId: resolvedRider,
    riderAssignment: order.riderAssignment,
    riderEarnings: koboToNaira(order.riderEarnings),
    statusLog: order.statusLog,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    moneyUnit: "naira",
    __v: 0,
    ...(effectiveVendorOrders.length ? { vendorOrders: effectiveVendorOrders.map(vendorOrderShape) } : {}),
    ...(financialSummary ? { financialSummary } : {}),
    ...(deliveryType ? { deliveryType: "platform_managed" } : {}),
    ...(activeAssignments ? { activeAssignments: [] } : {}),
  };
};

const vendorSummaryShape = (vendor) =>
  vendor
    ? compactObject({
        _id: legacyId(vendor),
        storeName: vendor.storeName,
        logo: vendor.logo,
      })
    : null;

const platformVendorSummaryShape = (vendor) =>
  vendor
    ? compactObject({
        _id: legacyId(vendor),
        storeName: vendor.storeName,
        logo: vendor.logo,
        cityId: vendor.city?.legacyMongoId || vendor.cityId,
        stateId: vendor.state?.legacyMongoId || vendor.stateId,
      })
    : null;

const vendorOrderShape = (vendorOrder) => {
  const assignedRider =
    riderShape(vendorOrder.rider) ||
    externalRiderShape(
      vendorOrder.logisticsDelivery?.assignedRider,
      vendorOrder.logisticsDelivery?.provider || "samka"
    );
  return {
    _id: legacyId(vendorOrder),
    restaurantId: vendorSummaryShape(vendorOrder.restaurant),
    userOrderId: vendorOrder.userOrder?.legacyMongoId || vendorOrder.userOrderId,
    items: (vendorOrder.items || []).map(orderItemToNaira),
    commission: koboToNaira(vendorOrder.commission),
    vendorTotal: koboToNaira(vendorOrder.vendorTotal),
    deliveryShare: koboToNaira(vendorOrder.deliveryShare),
    escrowAmount: koboToNaira(vendorOrder.escrowAmount),
    escrowReleased: vendorOrder.escrowReleased,
    orderStatus: vendorOrder.orderStatus,
    riderId: assignedRider || vendorOrder.riderId || null,
    rider: assignedRider,
    logisticsDelivery: vendorOrder.logisticsDelivery
      ? compactObject({
          provider: vendorOrder.logisticsDelivery.provider,
          dispatchStatus: vendorOrder.logisticsDelivery.dispatchStatus,
          externalDeliveryId: vendorOrder.logisticsDelivery.externalDeliveryId,
          externalStatus: vendorOrder.logisticsDelivery.externalStatus,
          assignedRider: externalRiderShape(
            vendorOrder.logisticsDelivery.assignedRider,
            vendorOrder.logisticsDelivery.provider || "samka"
          ),
        })
      : null,
    createdAt: vendorOrder.createdAt,
    updatedAt: vendorOrder.updatedAt,
    moneyUnit: "naira",
    __v: 0,
  };
};

const platformVendorOrderShape = (vendorOrder) => ({
  _id: legacyId(vendorOrder),
  restaurantId: platformVendorSummaryShape(vendorOrder.restaurant),
  userOrderId: vendorOrder.userOrder?.legacyMongoId || vendorOrder.userOrderId,
  items: (vendorOrder.items || []).map(orderItemToNaira),
  commission: koboToNaira(vendorOrder.commission),
  vendorTotal: koboToNaira(vendorOrder.vendorTotal),
  deliveryShare: koboToNaira(vendorOrder.deliveryShare),
  escrowAmount: koboToNaira(vendorOrder.escrowAmount),
  escrowReleased: vendorOrder.escrowReleased,
  orderStatus: vendorOrder.orderStatus,
  riderId: vendorOrder.rider?.legacyMongoId || vendorOrder.riderId,
  createdAt: vendorOrder.createdAt,
  updatedAt: vendorOrder.updatedAt,
  moneyUnit: "naira",
  __v: 0,
});

const platformOrderShape = (order) => ({
  _id: legacyId(order),
  userId: userShape(order.user),
  items: (order.items || []).map(rawOrderItemShape),
  vendorDeliveryFees: (order.vendorDeliveryFees || []).map(vendorDeliveryFeeShape),
  deliveryAddress: order.deliveryAddress,
  phone: order.phone,
  subtotal: koboToNaira(order.subtotal),
  deliveryFee: koboToNaira(order.deliveryFee),
  serviceFee: koboToNaira(order.serviceFee),
  appliedDiscount: order.appliedDiscount,
  freeDeliveryPromo: order.freeDeliveryPromo,
  vendorDeliveryPromo: order.vendorDeliveryPromo,
  total: koboToNaira(order.total),
  orderId: order.orderCode,
  paymentStatus: order.paymentStatus,
  paymentReference: order.paymentReference,
  idempotencyKey: order.idempotencyKey,
  orderStatus: order.orderStatus,
  riderId: riderShape(order.rider),
  riderAssignment: order.riderAssignment,
  riderEarnings: koboToNaira(order.riderEarnings),
  statusLog: order.statusLog,
  createdAt: order.createdAt,
  updatedAt: order.updatedAt,
  moneyUnit: "naira",
  __v: 0,
  vendorOrders: (order.vendorOrders || []).map(platformVendorOrderShape),
});

const riderSelect = {
  id: true,
  legacyMongoId: true,
  name: true,
  phone: true,
  avatar: true,
  status: true,
  vehicleType: true,
  vehicleOwnership: true,
};

const logisticsDeliverySelect = {
  provider: true,
  dispatchStatus: true,
  externalDeliveryId: true,
  externalStatus: true,
  assignedRider: true,
};

const orderInclude = {
  user: {
    select: {
      id: true,
      legacyMongoId: true,
      firstname: true,
      lastname: true,
      email: true,
      phone: true,
    },
  },
  rider: {
    select: riderSelect,
  },
  items: {
    include: {
      menuItem: {
        select: {
          id: true,
          legacyMongoId: true,
          name: true,
          imageUrl: true,
          itemType: true,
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
          storeName: true,
          logo: true,
          deliveryManagedBy: true,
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
  vendorOrders: {
    include: {
      restaurant: {
        select: {
          id: true,
          legacyMongoId: true,
          storeName: true,
          logo: true,
        },
      },
      rider: {
        select: riderSelect,
      },
      logisticsDelivery: {
        select: logisticsDeliverySelect,
      },
    },
  },
};

const platformOrderInclude = {
  user: orderInclude.user,
  rider: orderInclude.rider,
  items: {
    include: {
      menuItem: {
        select: {
          legacyMongoId: true,
        },
      },
      portion: {
        select: {
          legacyMongoId: true,
        },
      },
      comboItem: {
        select: {
          legacyMongoId: true,
        },
      },
      restaurant: {
        select: {
          legacyMongoId: true,
        },
      },
    },
  },
  vendorDeliveryFees: orderInclude.vendorDeliveryFees,
  vendorOrders: {
    include: {
      restaurant: {
        select: {
          id: true,
          legacyMongoId: true,
          storeName: true,
          logo: true,
          cityId: true,
          stateId: true,
          city: {
            select: {
              legacyMongoId: true,
            },
          },
          state: {
            select: {
              legacyMongoId: true,
            },
          },
        },
      },
      userOrder: {
        select: {
          legacyMongoId: true,
        },
      },
      rider: {
        select: {
          legacyMongoId: true,
        },
      },
    },
  },
};

const vendorOrderInclude = {
  restaurant: {
    select: {
      id: true,
      legacyMongoId: true,
      storeName: true,
      logo: true,
    },
  },
  userOrder: {
    select: {
      id: true,
      legacyMongoId: true,
    },
  },
  rider: {
    select: riderSelect,
  },
  logisticsDelivery: {
    select: logisticsDeliverySelect,
  },
};

const buildPlatformOrderWhere = ({ status, statusGroup } = {}) => {
  const where = {};

  if (status) {
    where.orderStatus = status.includes(",") ? { in: status.split(",") } : status;
  } else if (statusGroup === "logistics") {
    where.orderStatus = { in: ["ready_for_pickup", "rider_assigned"] };
  }

  return where;
};

const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

const parseLedgerBoundaryDate = (value, isEnd = false) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (dateOnlyPattern.test(raw)) {
    return new Date(`${raw}T${isEnd ? "23:59:59.999" : "00:00:00.000"}+01:00`);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const buildCommissionLedgerWhere = ({ startDate, endDate } = {}) => {
  // Keep parity with the Mongo ledger: revenue from delivery can only be
  // recognised once the delivery itself is complete. This also keeps paid but
  // later-cancelled/refunded orders out of delivery-profit reporting.
  const where = {
    paymentStatus: "paid",
    orderStatus: { in: ["delivered", "completed"] },
  };

  const gte = parseLedgerBoundaryDate(startDate, false);
  const lte = parseLedgerBoundaryDate(endDate, true);
  if (gte || lte) {
    where.createdAt = {};
    if (gte) where.createdAt.gte = gte;
    if (lte) where.createdAt.lte = lte;
  }

  return where;
};

const buildOrderWhere = async ({ status, paymentStatus, vendorId, startDate, endDate, search } = {}) => {
  const where = {};

  if (status) {
    where.orderStatus = status.includes(",") ? { in: status.split(",") } : status;
  }
  if (paymentStatus) where.paymentStatus = paymentStatus;
  if (vendorId) {
    const resolvedVendorId = await resolveId(prisma.vendor, vendorId);
    where.items = {
      some: {
        restaurantId: resolvedVendorId || "__missing_vendor__",
      },
    };
  }
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }
  if (search) {
    where.OR = [
      { orderCode: { contains: String(search), mode: "insensitive" } },
      { phone: { contains: String(search), mode: "insensitive" } },
      { deliveryAddress: { path: ["name"], string_contains: String(search) } },
    ];
  }

  return where;
};

const parentStatusFromVendorStatuses = (statuses) => {
  if (statuses.length === 1) return statuses[0];
  if (statuses.every((status) => status === "completed")) return "completed";
  if (statuses.every((status) => status === "delivered")) return "delivered";
  if (statuses.includes("out_for_delivery")) return "out_for_delivery";
  if (statuses.includes("rider_assigned")) return "rider_assigned";
  if (statuses.includes("ready_for_pickup")) return "ready_for_pickup";
  if (statuses.includes("preparing")) return "preparing";
  if (statuses.includes("accepted")) return "accepted";
  if (statuses.every((status) => status === "cancelled")) return "cancelled";
  if (statuses.includes("pending")) return "pending";
  return "pending";
};

const liveJobBoardExpiry = () => new Date("9999-12-31T23:59:59.999Z");

const locationLegacyId = async (model, uuid) => {
  if (!uuid) return null;
  const record = await model.findUnique({ where: { id: uuid }, select: { legacyMongoId: true } });
  return record?.legacyMongoId || null;
};

const getPostgresPlatformConfig = async () => {
  const config = await prisma.platformConfig.findUnique({
    where: { type: "singleton" },
    select: { value: true },
  });

  return {
    ...defaultPlatformConfig,
    ...(config?.value && typeof config.value === "object" && !Array.isArray(config.value) ? config.value : {}),
  };
};

export const commissionLedgerOrderShape = (order, platformConfig) => {
  const subtotalKobo = Math.max(0, Number(order.subtotal || 0));
  const customerDeliveryFeeKobo = Math.max(0, Number(order.deliveryFee || 0));
  const serviceFeeKobo = Math.max(0, Number(order.serviceFee || 0));
  const totalPaidKobo = Math.max(0, Number(order.total || 0));
  const referralCreditKobo = Math.max(0, Number(order.rewardCreditKobo || 0));
  const walletAmountKobo = Math.max(0, Number(order.walletAmountKobo || 0));

  // Extract promo breakdowns (discount & free delivery JSON fields store Naira amounts)
  const discount =
    order.appliedDiscount && typeof order.appliedDiscount === "object" ? order.appliedDiscount : null;
  const discountAmountKobo =
    discount && Number(discount.amount) > 0 ? Math.round(Number(discount.amount) * 100) : 0;
  const isVendorFundedCoupon = String(discount?.fundedBy || "PLATFORM").toUpperCase() === "VENDOR";
  const platformCouponKobo = isVendorFundedCoupon ? 0 : discountAmountKobo;
  const vendorCouponKobo = isVendorFundedCoupon ? discountAmountKobo : 0;

  const freeDelivery =
    order.freeDeliveryPromo && typeof order.freeDeliveryPromo === "object" ? order.freeDeliveryPromo : null;
  const platformFreeDeliveryKobo =
    freeDelivery && (freeDelivery.claimed || freeDelivery.eligible) && Number(freeDelivery.originalDeliveryFee) > 0
      ? Math.round(Number(freeDelivery.originalDeliveryFee) * 100)
      : 0;

  const vendorDelivery =
    order.vendorDeliveryPromo && typeof order.vendorDeliveryPromo === "object" ? order.vendorDeliveryPromo : null;
  const vendorFreeDeliveryKobo =
    vendorDelivery && (vendorDelivery.applied || vendorDelivery.claimed) && Number(vendorDelivery.originalDeliveryFee) > 0
      ? Math.round(Number(vendorDelivery.originalDeliveryFee) * 100)
      : 0;

  const grossDeliveryFeeKobo =
    customerDeliveryFeeKobo > 0
      ? customerDeliveryFeeKobo
      : platformFreeDeliveryKobo || vendorFreeDeliveryKobo;

  // Rider ownership & exact delivery split (prefer actual Admin wallet ledger metadata or Samka settlement if recorded)
  const assignment =
    order.riderAssignment && typeof order.riderAssignment === "object" ? order.riderAssignment : null;
  const externalRider = assignment?.rider && typeof assignment.rider === "object" ? assignment.rider : null;
  const externalSettlement =
    assignment?.settlement && typeof assignment.settlement === "object" ? assignment.settlement : null;
  const adminDeliveryTx = (order.walletTransactions || []).find(
    (tx) => tx.transactionType === "delivery_spread"
  );
  const txMeta =
    adminDeliveryTx?.metadata && typeof adminDeliveryTx.metadata === "object"
      ? adminDeliveryTx.metadata
      : null;
  const ownership = normalizeVehicleOwnership(
    order.rider?.vehicleOwnership || txMeta?.ownershipType || externalSettlement?.ownershipType
  );
  const split = calculateDeliveryRevenueSplitKobo(grossDeliveryFeeKobo, platformConfig, ownership);

  let riderPayoutKobo;
  let fleetUsageShareKobo;
  let riderCommissionKobo;
  let deliveryMarginKobo;

  if (txMeta && (txMeta.fleetUsageShareKobo != null || txMeta.riderCommissionKobo != null)) {
    fleetUsageShareKobo = Number(txMeta.fleetUsageShareKobo || 0);
    riderCommissionKobo = Number(txMeta.riderCommissionKobo || 0);
    deliveryMarginKobo = fleetUsageShareKobo + riderCommissionKobo;
    riderPayoutKobo =
      txMeta.riderPayoutKobo != null
        ? Number(txMeta.riderPayoutKobo)
        : order.riderEarnings != null
          ? Number(order.riderEarnings)
          : Math.max(0, grossDeliveryFeeKobo - deliveryMarginKobo);
  } else if (
    externalSettlement &&
    (externalSettlement.fleetUsageShareKobo != null || externalSettlement.melachowCommissionKobo != null)
  ) {
    fleetUsageShareKobo = Number(externalSettlement.fleetUsageShareKobo || 0);
    riderCommissionKobo = Number(externalSettlement.melachowCommissionKobo || 0);
    deliveryMarginKobo = fleetUsageShareKobo + riderCommissionKobo;
    riderPayoutKobo =
      externalSettlement.riderEarningKobo != null
        ? Number(externalSettlement.riderEarningKobo)
        : order.riderEarnings != null
          ? Number(order.riderEarnings)
          : Math.max(0, grossDeliveryFeeKobo - deliveryMarginKobo);
  } else if (order.riderEarnings != null && Number(order.riderEarnings) !== split.riderPayoutKobo) {
    riderPayoutKobo = Math.max(0, Number(order.riderEarnings));
    deliveryMarginKobo = grossDeliveryFeeKobo - riderPayoutKobo;
    if (deliveryMarginKobo > 0 && ownership === "platform" && split.platformDeliveryTotalKobo > 0) {
      const fleetRatio = split.fleetUsageShareKobo / split.platformDeliveryTotalKobo;
      fleetUsageShareKobo = Math.round(deliveryMarginKobo * fleetRatio);
      riderCommissionKobo = deliveryMarginKobo - fleetUsageShareKobo;
    } else {
      fleetUsageShareKobo = 0;
      riderCommissionKobo = Math.max(0, deliveryMarginKobo);
    }
  } else {
    riderPayoutKobo = split.riderPayoutKobo;
    fleetUsageShareKobo = split.fleetUsageShareKobo;
    riderCommissionKobo = split.riderCommissionKobo;
    deliveryMarginKobo = split.platformDeliveryTotalKobo;
  }

  const totalCommissionKobo = (order.vendorOrders || []).reduce(
    (sum, vendorOrder) => sum + Number(vendorOrder.commission || 0),
    0
  );

  const platformPromoTotalKobo = platformCouponKobo + platformFreeDeliveryKobo + referralCreditKobo;
  const vendorPromoTotalKobo = vendorCouponKobo + vendorFreeDeliveryKobo;
  const vendorPayoutKobo = Math.max(0, subtotalKobo - totalCommissionKobo - vendorPromoTotalKobo);

  const corePlatformRevenueKobo = totalCommissionKobo + serviceFeeKobo + deliveryMarginKobo;
  const netPlatformRevenueKobo = corePlatformRevenueKobo - platformPromoTotalKobo;
  const grossOrderValueKobo = subtotalKobo + grossDeliveryFeeKobo + serviceFeeKobo;

  const coreTakeRatePct =
    grossOrderValueKobo > 0 ? Number(((corePlatformRevenueKobo / grossOrderValueKobo) * 100).toFixed(1)) : 0;
  const netMarginPct =
    grossOrderValueKobo > 0 ? Number(((netPlatformRevenueKobo / grossOrderValueKobo) * 100).toFixed(1)) : 0;

  const vendorNames = [
    ...new Set(
      [
        ...(order.vendorOrders || []).map((vo) => vo.restaurant?.storeName),
        ...(order.items || []).map((item) => item.restaurant?.storeName),
      ].filter(Boolean)
    ),
  ];

  const vendorBreakdown = (order.vendorOrders || []).map((vo) => ({
    vendorOrderId: legacyId(vo),
    restaurantName: vo.restaurant?.storeName || "Unknown Restaurant",
    vendorTotal: koboToNaira(vo.vendorTotal || 0),
    commission: koboToNaira(vo.commission || 0),
    escrowAmount: koboToNaira(vo.escrowAmount || 0),
    escrowReleased: Boolean(vo.escrowReleased),
    orderStatus: vo.orderStatus,
  }));

  const customerName =
    [order.user?.firstname, order.user?.lastname].filter(Boolean).join(" ").trim() ||
    order.user?.email ||
    "Customer";

  return {
    _id: legacyId(order),
    orderId: order.orderCode,
    createdAt: order.createdAt,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    paymentReference: order.paymentReference || null,
    customer: {
      name: customerName,
      email: order.user?.email || "",
      phone: order.user?.phone || order.phone || "",
    },
    rider: order.rider
      ? {
          name: order.rider.name || "Rider",
          phone: order.rider.phone || "",
          vehicleOwnership: ownership,
          ownershipLabel: ownership === "platform" ? "Company Fleet" : "Independent",
          vehicleType: order.rider.vehicleType || "bicycle",
          payoutPct: split.riderPayoutPct,
        }
      : externalRider
        ? {
            name: externalRider.name || externalRider.fullName || "Samka Rider",
            phone: externalRider.phone || externalRider.phoneNumber || "",
            vehicleOwnership: ownership,
            ownershipLabel: ownership === "platform" ? "Company Fleet (Samka)" : "Samka Independent",
            vehicleType: externalRider.vehicleType || "motorcycle",
            payoutPct:
              grossDeliveryFeeKobo > 0
                ? Number(((riderPayoutKobo / grossDeliveryFeeKobo) * 100).toFixed(1))
                : split.riderPayoutPct,
          }
        : null,
    subtotal: koboToNaira(subtotalKobo),
    deliveryFee: koboToNaira(customerDeliveryFeeKobo),
    grossDeliveryFee: koboToNaira(grossDeliveryFeeKobo),
    serviceFee: koboToNaira(serviceFeeKobo),
    riderEarnings: koboToNaira(riderPayoutKobo),
    vendorPayout: koboToNaira(vendorPayoutKobo),
    walletAmountUsed: koboToNaira(walletAmountKobo),
    total: koboToNaira(totalPaidKobo),
    grossOrderValue: koboToNaira(grossOrderValueKobo),
    numberOfVendors: (order.vendorOrders || []).length || vendorNames.length,
    vendorNames,
    vendorBreakdown,
    totalCommission: koboToNaira(totalCommissionKobo),
    deliveryFeeHeld: 0,
    deliverySpread: koboToNaira(deliveryMarginKobo),
    fleetUsageShare: koboToNaira(fleetUsageShareKobo),
    riderCommission: koboToNaira(riderCommissionKobo),
    promos: {
      platformCoupon: koboToNaira(platformCouponKobo),
      platformCouponCode: !isVendorFundedCoupon && discount?.code ? discount.code : null,
      platformCouponType: !isVendorFundedCoupon && discount?.campaignType ? discount.campaignType : null,
      vendorCoupon: koboToNaira(vendorCouponKobo),
      vendorCouponCode: isVendorFundedCoupon && discount?.code ? discount.code : null,
      platformFreeDelivery: koboToNaira(platformFreeDeliveryKobo),
      vendorFreeDelivery: koboToNaira(vendorFreeDeliveryKobo),
      referralCredit: koboToNaira(referralCreditKobo),
      platformPromoTotal: koboToNaira(platformPromoTotalKobo),
      vendorPromoTotal: koboToNaira(vendorPromoTotalKobo),
    },
    platformRevenue: koboToNaira(corePlatformRevenueKobo),
    corePlatformRevenue: koboToNaira(corePlatformRevenueKobo),
    platformPromoCost: koboToNaira(platformPromoTotalKobo),
    vendorPromoCost: koboToNaira(vendorPromoTotalKobo),
    netPlatformRevenue: koboToNaira(netPlatformRevenueKobo),
    coreTakeRatePct,
    netMarginPct,
    paystackFeeBearer: platformConfig.paystackFeeBearer || "customer",
    moneyUnit: "naira",
  };
};

export const adminOrdersRepository = {
  async listOrders(query = {}) {
    const page = parseInt(query.page || 1, 10);
    const limit = parseInt(query.limit || 20, 10);
    const skip = (page - 1) * limit;
    const where = await buildOrderWhere(query);

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: orderInclude,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    return {
      success: true,
      data: {
        orders: orders.map((order) => orderShape(order, { activeAssignments: true })),
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
    };
  },

  async listPlatformManagedOrders(query = {}) {
    const page = parseInt(query.page || 1, 10);
    const limit = parseInt(query.limit || 20, 10);
    const skip = (page - 1) * limit;
    const where = buildPlatformOrderWhere(query);

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: platformOrderInclude,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    return {
      success: true,
      data: {
        orders: orders.map(platformOrderShape),
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
    };
  },

  async getOrder(orderId) {
    let order = await prisma.order.findFirst({
      where: mongoIdPattern.test(String(orderId))
        ? { legacyMongoId: String(orderId) }
        : uuidPattern.test(String(orderId))
          ? { id: String(orderId) }
          : { orderCode: String(orderId) },
      include: orderInclude,
    });

    if (!order && (mongoIdPattern.test(String(orderId)) || uuidPattern.test(String(orderId)))) {
      const vendorOrder = await prisma.vendorOrder.findFirst({
        where: uuidPattern.test(String(orderId)) ? { id: String(orderId) } : { legacyMongoId: String(orderId) },
        select: { userOrderId: true },
      });
      if (vendorOrder) {
        order = await prisma.order.findUnique({
          where: { id: vendorOrder.userOrderId },
          include: orderInclude,
        });
      }
    }

    if (!order) return null;

    const vendorOrders = await prisma.vendorOrder.findMany({
      where: { userOrderId: order.id },
      include: vendorOrderInclude,
    });
    const vendorIds = [...new Set((order.items || []).map((item) => item.restaurantId).filter(Boolean))];
    const wallets = vendorIds.length
      ? await prisma.wallet.findMany({
          where: {
            ownerId: { in: vendorIds },
            ownerModel: "Vendor",
          },
          select: {
            ownerId: true,
            balance: true,
          },
        })
      : [];
    const vendorWallets = {};
    for (const wallet of wallets) {
      const vendor = await prisma.vendor.findUnique({
        where: { id: wallet.ownerId },
        select: { legacyMongoId: true, id: true },
      });
      vendorWallets[vendor?.legacyMongoId || vendor?.id || wallet.ownerId] = koboToNaira(wallet.balance);
    }

    const financialSummary = {
      subtotal: koboToNaira(order.subtotal),
      totalDeliveryFee: koboToNaira(order.deliveryFee),
      discountAmount: koboToNaira(order.appliedDiscount?.amount),
      totalCommission: koboToNaira(vendorOrders.reduce((sum, vendorOrder) => sum + (vendorOrder.commission || 0), 0)),
      totalVendorEarnings: koboToNaira(vendorOrders.reduce((sum, vendorOrder) => sum + (vendorOrder.vendorTotal || 0), 0)),
      total: koboToNaira(order.total),
      moneyUnit: "naira",
    };

    return {
      success: true,
      data: {
        order: orderShape(order, { deliveryType: true, vendorOrders, financialSummary }),
        vendorOrders: vendorOrders.map(vendorOrderShape),
        financialSummary,
        vendorWallets,
      },
    };
  },

  async getCommissionLedger(query = {}) {
    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    const limit = Math.min(10000, Math.max(1, parseInt(query.limit || 25, 10) || 25));
    const skip = (page - 1) * limit;
    const searchTerm = String(query.search || "").trim().toLowerCase();
    const profitability = String(query.profitability || "all").trim().toLowerCase();
    const where = buildCommissionLedgerWhere(query);
    const platformConfig = await getPostgresPlatformConfig();

    const orders = await prisma.order.findMany({
      where,
      select: {
        id: true,
        legacyMongoId: true,
        orderCode: true,
        orderStatus: true,
        paymentStatus: true,
        paymentReference: true,
        phone: true,
        createdAt: true,
        subtotal: true,
        deliveryFee: true,
        serviceFee: true,
        rewardCreditKobo: true,
        walletAmountKobo: true,
        appliedDiscount: true,
        freeDeliveryPromo: true,
        vendorDeliveryPromo: true,
        riderEarnings: true,
        riderAssignment: true,
        total: true,
        user: {
          select: {
            firstname: true,
            lastname: true,
            email: true,
            phone: true,
          },
        },
        rider: {
          select: {
            name: true,
            phone: true,
            vehicleOwnership: true,
            vehicleType: true,
          },
        },
        items: {
          select: {
            restaurant: {
              select: {
                storeName: true,
              },
            },
          },
        },
        vendorOrders: {
          select: {
            id: true,
            legacyMongoId: true,
            vendorTotal: true,
            commission: true,
            escrowAmount: true,
            escrowReleased: true,
            orderStatus: true,
            restaurant: {
              select: {
                storeName: true,
              },
            },
          },
        },
        walletTransactions: {
          where: { wallet: { ownerModel: "Admin" } },
          select: {
            transactionType: true,
            amount: true,
            reportingAmount: true,
            metadata: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    let ledgerOrders = orders.map((order) => commissionLedgerOrderShape(order, platformConfig));

    if (searchTerm) {
      ledgerOrders = ledgerOrders.filter((row) => {
        const haystack = [
          row.orderId,
          row.customer?.name,
          row.customer?.email,
          row.customer?.phone,
          row.rider?.name,
          row.promos?.platformCouponCode,
          row.promos?.vendorCouponCode,
          ...(row.vendorNames || []),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return haystack.includes(searchTerm);
      });
    }

    if (profitability === "profitable") {
      ledgerOrders = ledgerOrders.filter((row) => row.netPlatformRevenue > 0);
    } else if (profitability === "subsidized") {
      ledgerOrders = ledgerOrders.filter((row) => row.platformPromoCost > 0);
    } else if (profitability === "negative") {
      ledgerOrders = ledgerOrders.filter((row) => row.netPlatformRevenue < 0);
    }

    const total = ledgerOrders.length;
    const pagedOrders = ledgerOrders.slice(skip, skip + limit);

    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const rawSummary = ledgerOrders.reduce(
      (totals, order) => ({
        orderCount: totals.orderCount + 1,
        totalGmv: totals.totalGmv + order.grossOrderValue,
        totalFoodSales: totals.totalFoodSales + order.subtotal,
        totalCustomerPaid: totals.totalCustomerPaid + order.total,
        totalVendorPayout: totals.totalVendorPayout + order.vendorPayout,
        totalRiderPayout: totals.totalRiderPayout + order.riderEarnings,
        totalCommissionEarned: totals.totalCommissionEarned + order.totalCommission,
        totalDeliveryFeesHeld: totals.totalDeliveryFeesHeld + order.deliveryFeeHeld,
        totalDeliverySpread: totals.totalDeliverySpread + order.deliverySpread,
        totalFleetUsageShare: totals.totalFleetUsageShare + order.fleetUsageShare,
        totalRiderCommission: totals.totalRiderCommission + order.riderCommission,
        totalServiceFees: totals.totalServiceFees + order.serviceFee,
        combinedPlatformRevenue: totals.combinedPlatformRevenue + order.corePlatformRevenue,
        totalPlatformPromoCost: totals.totalPlatformPromoCost + order.platformPromoCost,
        totalPlatformCoupons: totals.totalPlatformCoupons + order.promos.platformCoupon,
        totalPlatformFreeDelivery: totals.totalPlatformFreeDelivery + order.promos.platformFreeDelivery,
        totalReferralCredits: totals.totalReferralCredits + order.promos.referralCredit,
        totalVendorPromoCost: totals.totalVendorPromoCost + order.vendorPromoCost,
        netPlatformRevenue: totals.netPlatformRevenue + order.netPlatformRevenue,
        profitableOrderCount: totals.profitableOrderCount + (order.netPlatformRevenue > 0 ? 1 : 0),
        subsidizedOrderCount: totals.subsidizedOrderCount + (order.platformPromoCost > 0 ? 1 : 0),
        negativeNetOrderCount: totals.negativeNetOrderCount + (order.netPlatformRevenue < 0 ? 1 : 0),
      }),
      {
        orderCount: 0,
        totalGmv: 0,
        totalFoodSales: 0,
        totalCustomerPaid: 0,
        totalVendorPayout: 0,
        totalRiderPayout: 0,
        totalCommissionEarned: 0,
        totalDeliveryFeesHeld: 0,
        totalDeliverySpread: 0,
        totalFleetUsageShare: 0,
        totalRiderCommission: 0,
        totalServiceFees: 0,
        combinedPlatformRevenue: 0,
        totalPlatformPromoCost: 0,
        totalPlatformCoupons: 0,
        totalPlatformFreeDelivery: 0,
        totalReferralCredits: 0,
        totalVendorPromoCost: 0,
        netPlatformRevenue: 0,
        profitableOrderCount: 0,
        subsidizedOrderCount: 0,
        negativeNetOrderCount: 0,
      }
    );

    const count = rawSummary.orderCount || 0;
    const summary = {
      orderCount: count,
      totalGmv: round2(rawSummary.totalGmv),
      totalFoodSales: round2(rawSummary.totalFoodSales),
      totalCustomerPaid: round2(rawSummary.totalCustomerPaid),
      totalVendorPayout: round2(rawSummary.totalVendorPayout),
      totalRiderPayout: round2(rawSummary.totalRiderPayout),
      totalCommissionEarned: round2(rawSummary.totalCommissionEarned),
      totalDeliveryFeesHeld: round2(rawSummary.totalDeliveryFeesHeld),
      totalDeliverySpread: round2(rawSummary.totalDeliverySpread),
      totalFleetUsageShare: round2(rawSummary.totalFleetUsageShare),
      totalRiderCommission: round2(rawSummary.totalRiderCommission),
      totalServiceFees: round2(rawSummary.totalServiceFees),
      combinedPlatformRevenue: round2(rawSummary.combinedPlatformRevenue),
      totalPlatformPromoCost: round2(rawSummary.totalPlatformPromoCost),
      totalPlatformCoupons: round2(rawSummary.totalPlatformCoupons),
      totalPlatformFreeDelivery: round2(rawSummary.totalPlatformFreeDelivery),
      totalReferralCredits: round2(rawSummary.totalReferralCredits),
      totalVendorPromoCost: round2(rawSummary.totalVendorPromoCost),
      netPlatformRevenue: round2(rawSummary.netPlatformRevenue),
      avgOrderValue: count > 0 ? round2(rawSummary.totalGmv / count) : 0,
      avgCoreRevenuePerOrder: count > 0 ? round2(rawSummary.combinedPlatformRevenue / count) : 0,
      avgNetRevenuePerOrder: count > 0 ? round2(rawSummary.netPlatformRevenue / count) : 0,
      coreTakeRatePct:
        rawSummary.totalGmv > 0
          ? Number(((rawSummary.combinedPlatformRevenue / rawSummary.totalGmv) * 100).toFixed(1))
          : 0,
      netMarginPct:
        rawSummary.totalGmv > 0
          ? Number(((rawSummary.netPlatformRevenue / rawSummary.totalGmv) * 100).toFixed(1))
          : 0,
      profitableOrderCount: rawSummary.profitableOrderCount,
      subsidizedOrderCount: rawSummary.subsidizedOrderCount,
      negativeNetOrderCount: rawSummary.negativeNetOrderCount,
      targetContributionPerOrder: Number(platformConfig.targetContributionPerOrder ?? 530),
      moneyUnit: "naira",
    };

    // Aggregate top vendors across the entire filtered set
    const vendorMap = new Map();
    for (const order of ledgerOrders) {
      if (order.vendorBreakdown?.length) {
        for (const vo of order.vendorBreakdown) {
          const key = vo.restaurantName || "Unknown Restaurant";
          const cur = vendorMap.get(key) || { name: key, foodSales: 0, commission: 0, orders: 0 };
          cur.foodSales += Number(vo.vendorTotal || 0);
          cur.commission += Number(vo.commission || 0);
          cur.orders += 1;
          vendorMap.set(key, cur);
        }
      } else {
        const names = order.vendorNames?.length ? order.vendorNames : ["MelaChow"];
        const share = order.subtotal / names.length;
        for (const name of names) {
          const cur = vendorMap.get(name) || { name, foodSales: 0, commission: 0, orders: 0 };
          cur.foodSales += share;
          cur.commission += order.totalCommission / names.length;
          cur.orders += 1;
          vendorMap.set(name, cur);
        }
      }
    }
    const vendorBreakdown = [...vendorMap.values()]
      .map((v) => ({
        name: v.name,
        foodSales: round2(v.foodSales),
        commission: round2(v.commission),
        orders: v.orders,
      }))
      .sort((a, b) => b.foodSales - a.foodSales)
      .slice(0, 10);

    return {
      success: true,
      data: {
        summary,
        vendorBreakdown,
        orders: pagedOrders,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
    };
  },

  async getStats({ startDate, endDate } = {}) {
    const where = {};
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }

    const [orders, vendorOrders, recentOrders] = await Promise.all([
      prisma.order.findMany({
        where,
        select: {
          total: true,
          deliveryFee: true,
          paymentStatus: true,
          orderStatus: true,
        },
      }),
      prisma.vendorOrder.findMany({
        where,
        select: {
          commission: true,
        },
      }),
      prisma.order.findMany({
        where: { paymentStatus: "paid" },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: {
          legacyMongoId: true,
          id: true,
          orderCode: true,
          total: true,
          orderStatus: true,
          createdAt: true,
        },
      }),
    ]);

    const ordersByStatus = {};
    const ordersByPaymentStatus = {};
    for (const order of orders) {
      ordersByStatus[order.orderStatus] = (ordersByStatus[order.orderStatus] || 0) + 1;
      ordersByPaymentStatus[order.paymentStatus] = (ordersByPaymentStatus[order.paymentStatus] || 0) + 1;
    }

    return {
      success: true,
      data: {
        moneyUnit: "naira",
        totalOrders: orders.length,
        totalRevenue: koboToNaira(orders.reduce((sum, order) => sum + (order.paymentStatus === "paid" ? order.total : 0), 0)),
        totalCommission: koboToNaira(vendorOrders.reduce((sum, vendorOrder) => sum + (vendorOrder.commission || 0), 0)),
        platformDeliveryRevenue: koboToNaira(orders.reduce((sum, order) => sum + (order.paymentStatus === "paid" ? order.deliveryFee : 0), 0)),
        ordersByStatus,
        ordersByPaymentStatus,
        recentOrders: recentOrders.map((order) => ({
          _id: legacyId(order),
          orderId: order.orderCode,
          total: koboToNaira(order.total),
          orderStatus: order.orderStatus,
          createdAt: order.createdAt,
          moneyUnit: "naira",
        })),
      },
    };
  },

  async adminOverrideOrderStatus({
    orderCode,
    status,
    reason,
    adminId,
    refundChannel = "wallet",
    externalRefundReference = "",
  }) {
    const order = await prisma.order.findFirst({
      where: {
        OR: [
          { orderCode: String(orderCode) },
          ...(uuidPattern.test(String(orderCode)) ? [{ id: String(orderCode) }] : []),
          ...(mongoIdPattern.test(String(orderCode)) ? [{ legacyMongoId: String(orderCode) }] : []),
        ],
      },
      include: {
        user: {
          select: {
            id: true,
            legacyMongoId: true,
          },
        },
        vendorOrders: {
          include: {
            restaurant: {
              select: {
                id: true,
                legacyMongoId: true,
                storeName: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      return { success: false, status: 404, message: "Order not found" };
    }

    const previousStatus = order.orderStatus;
    const statusLog = Array.isArray(order.statusLog) ? order.statusLog : [];
    const adminLegacyId = adminId ? String(adminId) : "";

    let refundResult = null;
    const txOutcome = await prisma.$transaction(async (tx) => {
      const freshOrder = await tx.order.findUnique({
        where: { id: order.id },
        include: { vendorOrders: true },
      });
      if (!freshOrder) return { error: { success: false, status: 404, message: "Order not found" } };

      let paymentStatus = freshOrder.paymentStatus;
      if (status === "cancelled" && freshOrder.paymentStatus === "paid") {
        const hasReleasedEscrow = (freshOrder.vendorOrders || []).some((vo) => vo.escrowReleased);
        if (hasReleasedEscrow) {
          return {
            error: {
              success: false,
              status: 409,
              message: "Cannot cancel and auto-refund an order whose vendor escrow has already been released. Use Support Wallet Refund with liability allocation instead.",
            },
          };
        }

        const refundKey = `order_cancel_refund:${freshOrder.id}`;
        const existing = await tx.refund.findFirst({
          where: { OR: [{ idempotencyKey: refundKey }, { orderId: freshOrder.id }] },
        });
        if (existing) {
          refundResult = { status: existing.status, amount: Number(existing.amount) };
          paymentStatus = existing.status === "completed" ? "refunded" : freshOrder.paymentStatus;
        } else {
          const refundAmount = freshOrder.total;
          const isExternalBankRefund = refundChannel === "external_bank";
          const cleanExtRef = String(externalRefundReference || "").trim();
          const adminWallet = await tx.wallet.findFirst({ where: { ownerModel: "Admin" }, orderBy: { createdAt: "asc" } });
          let credited = false;
          let externalAdminDebited = false;

          if (isExternalBankRefund) {
            // Customer is refunded directly via external bank transfer — NEVER credit their MelaChow wallet.
            // Still debit Admin Wallet so internal ledger reflects that this cancelled order's funds left MelaChow.
            if (adminWallet && refundAmount > 0) {
              const debited = await tx.wallet.updateMany({
                where: { id: adminWallet.id, balance: { gte: refundAmount } },
                data: { balance: { decrement: refundAmount } },
              });
              if (debited.count === 1) {
                await tx.walletTransaction.create({
                  data: {
                    walletId: adminWallet.id,
                    type: "debit",
                    amount: refundAmount,
                    transactionType: "refund",
                    orderId: freshOrder.id,
                    reference: cleanExtRef || freshOrder.paymentReference || freshOrder.orderCode,
                    idempotencyKey: `${refundKey}:admin_debit_external`,
                    description: `External bank refund for Order ${freshOrder.orderCode}${cleanExtRef ? ` (Ref: ${cleanExtRef})` : ""} - ${reason || "admin_cancel"}`,
                    metadata: { source: "postgres_admin_cancel_external_refund", adminId: adminLegacyId, externalRefundReference: cleanExtRef || null },
                  },
                });
                externalAdminDebited = true;
              }
            }
            credited = true;
            paymentStatus = "refunded";
          } else if (adminWallet && refundAmount > 0) {
            const debited = await tx.wallet.updateMany({ where: { id: adminWallet.id, balance: { gte: refundAmount } }, data: { balance: { decrement: refundAmount } } });
            if (debited.count === 1) {
              const userWallet = await tx.wallet.upsert({ where: { ownerId_ownerModel: { ownerId: freshOrder.userId, ownerModel: "User" } }, create: { ownerId: freshOrder.userId, ownerModel: "User", balance: refundAmount }, update: { balance: { increment: refundAmount } } });
              await tx.user.update({ where: { id: freshOrder.userId }, data: { walletBalance: userWallet.balance } }).catch(() => {});
              await tx.walletTransaction.createMany({ data: [
                { walletId: adminWallet.id, type: "debit", amount: refundAmount, transactionType: "refund", orderId: freshOrder.id, reference: freshOrder.paymentReference || freshOrder.orderCode, idempotencyKey: `${refundKey}:admin_debit`, description: `Refund to customer for Order ${freshOrder.orderCode} - ${reason || "admin_cancel"}`, metadata: { source: "postgres_admin_cancel_refund", adminId: adminLegacyId } },
                { walletId: userWallet.id, type: "credit", amount: refundAmount, transactionType: "refund", orderId: freshOrder.id, reference: freshOrder.paymentReference || freshOrder.orderCode, idempotencyKey: `${refundKey}:user_credit`, description: `Refund for cancelled Order ${freshOrder.orderCode}`, metadata: { source: "postgres_admin_cancel_refund", adminId: adminLegacyId } },
              ] });
              credited = true;
              paymentStatus = "refunded";
            }
          }

          const ledgerReconciled = isExternalBankRefund ? (refundAmount <= 0 || externalAdminDebited) : credited;
          const refund = await tx.refund.create({
            data: {
              orderId: freshOrder.id,
              userId: freshOrder.userId,
              amount: BigInt(refundAmount),
              reason: reason || "admin_cancel",
              status: credited ? "completed" : "pending",
              idempotencyKey: refundKey,
              paymentReference: freshOrder.paymentReference || null,
              externalRefundId: isExternalBankRefund && cleanExtRef ? cleanExtRef : null,
              refundChannel: isExternalBankRefund ? "external_bank" : "wallet",
              walletAmountKobo: isExternalBankRefund ? 0n : BigInt(refundAmount),
              externalAmountKobo: isExternalBankRefund ? BigInt(refundAmount) : 0n,
              reconciliationStatus: ledgerReconciled ? "reconciled" : "requires_review",
              reconciledAt: ledgerReconciled ? new Date() : null,
              completedAt: credited ? new Date() : null,
              metadata: {
                originalTotal: refundAmount,
                commissionRetained: 0,
                orderStatusAtCancellation: previousStatus,
                walletCreditSucceeded: !isExternalBankRefund && credited,
                adminWalletDebited: isExternalBankRefund ? externalAdminDebited : credited,
                notes: isExternalBankRefund
                  ? (externalAdminDebited
                    ? `Refunded externally via bank transfer${cleanExtRef ? ` (Ref: ${cleanExtRef})` : ""} — customer wallet not credited`
                    : `Refunded externally via bank transfer${cleanExtRef ? ` (Ref: ${cleanExtRef})` : ""} — admin wallet insufficient; ledger adjustment required`)
                  : credited
                  ? "Full refund credited to customer wallet"
                  : "Admin wallet missing or insufficient; manual wallet credit required",
                ...(isExternalBankRefund
                  ? {
                      externalSettlement: {
                        mode: "cancel_external_bank",
                        bankReference: cleanExtRef || null,
                        reimbursementStatus: "reimbursed",
                        reversedAt: new Date().toISOString(),
                        reversedBy: adminLegacyId || "Admin",
                        reason: reason || "admin_cancel",
                      },
                    }
                  : {}),
              },
            },
          });
          if (credited && freshOrder.paymentReference) {
            await tx.paymentAttempt.updateMany({
              where: { reference: freshOrder.paymentReference },
              data: { status: "refunded", recoveryState: "refunded", refundedAt: new Date() },
            });
          }
          refundResult = { status: refund.status, amount: Number(refund.amount) };
        }
      }

      const freshLog = Array.isArray(freshOrder.statusLog) ? freshOrder.statusLog : statusLog;
      await tx.order.update({ where: { id: freshOrder.id }, data: { orderStatus: status, paymentStatus, statusLog: [...freshLog, { status, changedBy: `admin:${adminLegacyId}`, timestamp: new Date().toISOString() }] } });
      await tx.vendorOrder.updateMany({
        where: { userOrderId: freshOrder.id, ...(status === "cancelled" ? { orderStatus: { notIn: ["delivered", "completed"] } } : {}) },
        data: { orderStatus: status, ...(status === "cancelled" ? { escrowAmount: 0 } : {}) },
      });
      await tx.activityLog.create({
        data: {
          actorId: uuidPattern.test(adminLegacyId) ? adminLegacyId : null,
          actorModel: "Admin",
          action: "ADMIN_ORDER_STATUS_OVERRIDE",
          targetId: freshOrder.id,
          targetModel: "Order",
          metadata: { orderCode: freshOrder.orderCode, previousStatus, newStatus: status, reason: reason || "", refund: refundResult },
        },
      });
      return { ok: true };
    }, { isolationLevel: "Serializable" });
    if (txOutcome?.error) return txOutcome.error;

    return {
      success: true,
      message: "Order status updated by admin",
      data: { orderId: order.orderCode, previousStatus, newStatus: status, reason, refund: refundResult ? { ...refundResult, amount: refundResult.amount / 100 } : null },
      notificationContext: {
        userId: order.user?.legacyMongoId || order.userId,
        orderLegacyId: legacyId(order),
        vendorOrders: order.vendorOrders.map((vendorOrder) => ({
          vendorOrderDatabaseId: vendorOrder.id,
          restaurantId: vendorOrder.restaurant?.legacyMongoId || vendorOrder.restaurantId,
          storeName: vendorOrder.restaurant?.storeName || "",
        })),
      },
    };
  },

  async acceptOrderOnBehalf({ orderToken, vendorOrderToken = null, adminId = null }) {
    const order = await prisma.order.findFirst({
      where: {
        OR: [
          { orderCode: String(orderToken) },
          { legacyMongoId: String(orderToken) },
          ...(uuidPattern.test(String(orderToken)) ? [{ id: String(orderToken) }] : []),
        ],
      },
      include: {
        user: { select: { legacyMongoId: true } },
        vendorOrders: {
          include: {
            restaurant: {
              select: {
                id: true,
                legacyMongoId: true,
                storeName: true,
                suspended: true,
                deletedAt: true,
              },
            },
          },
        },
      },
    });
    if (!order) return { success: false, status: 404, message: "Order not found" };

    // Hard payment gate: never accept an unpaid, failed, or refunded order on behalf of a vendor
    if (order.paymentStatus !== "paid") {
      return {
        success: false,
        status: 400,
        message: `Cannot accept an unpaid order. Current payment status is "${order.paymentStatus || "unpaid"}". Verify payment first.`,
      };
    }

    // Hard lifecycle gate: cannot accept terminal orders
    if (["cancelled", "delivered", "completed", "rejected"].includes(order.orderStatus)) {
      return {
        success: false,
        status: 409,
        message: `Cannot accept order #${order.orderCode} because its status is already "${order.orderStatus}".`,
      };
    }

    let targets = order.vendorOrders || [];
    if (vendorOrderToken) {
      targets = targets.filter((row) => [row.id, row.legacyMongoId].includes(String(vendorOrderToken)));
    }
    if (!targets.length) return { success: false, status: 404, message: "Vendor order not found" };

    // Vendor eligibility gate: prevent accepting on behalf of suspended/deleted stores
    const blockedVendor = targets.find((row) => row.restaurant?.suspended || row.restaurant?.deletedAt);
    if (blockedVendor) {
      return {
        success: false,
        status: 409,
        message: `Cannot accept order on behalf of ${blockedVendor.restaurant?.storeName || "this restaurant"} because the store is suspended.`,
      };
    }

    // Only transition vendor orders that are still pending
    const pendingTargets = targets.filter((row) => row.orderStatus === "pending");
    if (!pendingTargets.length) {
      return {
        success: false,
        status: 409,
        message: `Order #${order.orderCode} has already been accepted or moved past pending.`,
      };
    }

    const now = new Date();
    const statusLog = Array.isArray(order.statusLog) ? order.statusLog : [];
    const adminLegacyId = adminId ? String(adminId) : "";
    await prisma.$transaction(async (tx) => {
      if (["pending", "accepted"].includes(order.orderStatus)) {
        await tx.order.update({
          where: { id: order.id },
          data: {
            orderStatus: "accepted",
            statusLog: [
              ...statusLog,
              {
                status: "accepted",
                changedBy: `admin:${adminLegacyId || "unknown"}:on_behalf_of_restaurant`,
                timestamp: now.toISOString(),
              },
            ],
          },
        });
      }
      await tx.vendorOrder.updateMany({
        where: { id: { in: pendingTargets.map((row) => row.id) } },
        data: { orderStatus: "accepted" },
      });
      await tx.activityLog.create({
        data: {
          actorId: uuidPattern.test(adminLegacyId) ? adminLegacyId : null,
          actorModel: "Admin",
          action: "ADMIN_ACCEPT_ORDER_ON_BEHALF",
          targetId: order.id,
          targetModel: "Order",
          metadata: {
            orderCode: order.orderCode,
            paymentStatus: order.paymentStatus,
            paymentReference: order.paymentReference || null,
            vendorOrderIds: pendingTargets.map((row) => row.id),
            restaurants: pendingTargets.map((row) => row.restaurant?.storeName || ""),
          },
        },
      });
    });
    return {
      success: true,
      message: "Order accepted on behalf of restaurant",
      orderId: order.orderCode,
      notificationContext: {
        userId: order.user?.legacyMongoId || order.userId,
        orderLegacyId: legacyId(order),
        vendors: pendingTargets.map((row) => ({
          vendorOrderId: row.legacyMongoId || row.id,
          restaurantId: row.restaurant?.legacyMongoId || row.restaurantId,
          storeName: row.restaurant?.storeName || "",
        })),
      },
    };
  },

  async assignRiders({ vendorOrderToken, riderTokens, adminId = null }) {
    const vendorOrderId = await resolveId(prisma.vendorOrder, vendorOrderToken);
    if (!vendorOrderId) return { success: false, status: 404, message: "No order found for assignment." };
    const vendorOrder = await prisma.vendorOrder.findUnique({ where: { id: vendorOrderId }, include: { userOrder: true, restaurant: true } });
    const riderIds = [...new Set((await Promise.all(riderTokens.map((token) => resolveId(prisma.rider, token)))).filter(Boolean))];
    if (riderIds.length !== new Set(riderTokens.map(String)).size) return { success: false, status: 404, message: "One or more riders were not found." };
    const riders = await prisma.rider.findMany({ where: { id: { in: riderIds } } });
    if (riders.some((rider) => !rider.isActive || !rider.isVerified || rider.deletedAt || rider.currentOrderId || !["available", "pending_assignment"].includes(rider.status))) return { success: false, status: 409, message: "One or more riders are unavailable or already assigned." };
    const cityId = vendorOrder.restaurant.cityId;
    const stateId = vendorOrder.restaurant.stateId;
    if (!cityId || !stateId) return { success: false, status: 400, message: "This order must have a defined city and state before assigning a rider." };
    if (riders.some((rider) => rider.cityId !== cityId || rider.stateId !== stateId)) return { success: false, status: 400, message: "Every rider must be assigned to the same city and state as this order." };
    const expiresAt = liveJobBoardExpiry(), now = new Date().toISOString(), statusLog = Array.isArray(vendorOrder.userOrder.statusLog) ? vendorOrder.userOrder.statusLog : [];
    await prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: vendorOrder.userOrderId }, data: { riderAssignment: { status: "offered", assignedAt: now, acceptedAt: null, rejectedAt: null, expiresAt: expiresAt.toISOString(), lastReason: "", assignedBy: adminId }, statusLog: [...statusLog, { status: "rider_offer_broadcast", changedBy: `admin:${adminId || "unknown"}`, timestamp: now }] } });
      await tx.riderAssignment.createMany({ data: riders.map((rider) => ({ orderId: vendorOrder.userOrderId, vendorOrderId: vendorOrder.id, riderId: rider.id, vendorId: vendorOrder.restaurantId, stateId, cityId, status: "pending", expiresAt, metadata: { assignedBy: adminId, assignedAt: now, restaurantName: vendorOrder.restaurant.storeName, orderReadableId: vendorOrder.userOrder.orderCode, assignmentMode: "manual" } })) });
    });
    return { success: true, message: "Rider assignment offers sent successfully", data: { orderId: vendorOrder.userOrder.orderCode, vendorOrderId: legacyId(vendorOrder), riderIds: riders.map(legacyId), expiresAt } };
  },

  async updateVendorOrderStatus({ vendorOrderLegacyId, vendorLegacyId, status }) {
    if (!["pending", "accepted", "preparing", "ready_for_pickup", "cancelled"].includes(status)) {
      return {
        success: false,
        status: 409,
        message: "Postgres vendor status write is currently limited to pending, accepted, preparing, and ready_for_pickup transitions",
      };
    }

    const vendorId = await resolveId(prisma.vendor, vendorLegacyId);
    const vendor = vendorId ? await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, legacyMongoId: true, storeName: true, deliveryManagedBy: true },
    }) : null;
    if (!vendor) return { success: false, status: 404, message: "Vendor not found" };

    const vendorOrderId = await resolveId(prisma.vendorOrder, vendorOrderLegacyId);
    const vendorOrder = vendorOrderId ? await prisma.vendorOrder.findUnique({
      where: { id: vendorOrderId },
      include: {
        restaurant: { select: { id: true, legacyMongoId: true, storeName: true, deliveryManagedBy: true } },
        userOrder: {
          include: {
            user: { select: { id: true, legacyMongoId: true } },
            vendorOrders: { select: { id: true, orderStatus: true } },
          },
        },
      },
    }) : null;

    if (!vendorOrder) return { success: false, status: 404, message: "Vendor order not found" };
    if (vendorOrder.restaurantId !== vendor.id) return { success: false, status: 403, message: "Access denied to this order" };

    const isPlatformManaged = vendor.deliveryManagedBy === "admin";
    if (isPlatformManaged && ["out_for_delivery", "delivered", "completed"].includes(status)) {
      return {
        success: false,
        status: 403,
        message: `Action denied. This order is platform-managed. You can update status up to "ready_for_pickup", but subsequent updates must be handled by the rider.`,
      };
    }

    const previousStatus = vendorOrder.orderStatus;
    if (status === "cancelled" && ["ready_for_pickup", "ready"].includes(previousStatus)) {
      return {
        success: false,
        status: 409,
        message: "This order is already marked ready. Vendors can no longer cancel it; contact admin support if there is a serious issue.",
      };
    }

    const siblingStatuses = vendorOrder.userOrder.vendorOrders.map((entry) => (entry.id === vendorOrder.id ? status : entry.orderStatus));
    const parentStatus = parentStatusFromVendorStatuses(siblingStatuses);
    const statusLog = Array.isArray(vendorOrder.userOrder.statusLog) ? vendorOrder.userOrder.statusLog : [];

    const ensureSamkaHandoff = usesSamkaLogistics() && isPlatformManaged && status === "ready_for_pickup";
    const { updatedVendorOrder, refundResult } = await prisma.$transaction(async (tx) => {
      const freshOrder = await tx.order.findUnique({
        where: { id: vendorOrder.userOrderId },
        include: { vendorOrders: { select: { id: true, orderStatus: true, escrowReleased: true } } },
      });

      const updatedVO = await tx.vendorOrder.update({
        where: { id: vendorOrder.id },
        data: {
          orderStatus: status,
          ...(status === "cancelled" ? { escrowAmount: 0 } : {}),
        },
        include: {
          restaurant: { select: { id: true, legacyMongoId: true, storeName: true, deliveryManagedBy: true } },
          userOrder: { select: { id: true, legacyMongoId: true, orderCode: true, total: true, userId: true } },
        },
      });

      let nextPaymentStatus = freshOrder?.paymentStatus;
      let txRefund = null;

      // CRITICAL FIX: When a vendor cancels a paid order in PostgreSQL (and escrow has not been released),
      // atomically refund the customer's wallet and create an idempotent Refund record so funds are never trapped.
      if (
        status === "cancelled" &&
        parentStatus === "cancelled" &&
        freshOrder &&
        freshOrder.paymentStatus === "paid" &&
        !(freshOrder.vendorOrders || []).some((vo) => vo.escrowReleased)
      ) {
        const refundKey = `order_cancel_refund:${freshOrder.id}`;
        const existingRefund = await tx.refund.findFirst({
          where: { OR: [{ idempotencyKey: refundKey }, { orderId: freshOrder.id }] },
        });
        if (existingRefund) {
          txRefund = { status: existingRefund.status, amount: Number(existingRefund.amount) };
          if (existingRefund.status === "completed") nextPaymentStatus = "refunded";
        } else if (Number(freshOrder.total || 0) > 0) {
          const refundAmount = Number(freshOrder.total);
          let credited = false;
          const adminWallet = await tx.wallet.findFirst({ where: { ownerModel: "Admin" }, orderBy: { createdAt: "asc" } });
          if (adminWallet) {
            const debited = await tx.wallet.updateMany({
              where: { id: adminWallet.id, balance: { gte: refundAmount } },
              data: { balance: { decrement: refundAmount } },
            });
            if (debited.count === 1) {
              const userWallet = await tx.wallet.upsert({
                where: { ownerId_ownerModel: { ownerId: freshOrder.userId, ownerModel: "User" } },
                create: { ownerId: freshOrder.userId, ownerModel: "User", balance: refundAmount },
                update: { balance: { increment: refundAmount } },
              });
              await tx.walletTransaction.createMany({
                data: [
                  {
                    walletId: adminWallet.id,
                    type: "debit",
                    amount: refundAmount,
                    transactionType: "refund",
                    orderId: freshOrder.id,
                    reference: freshOrder.paymentReference || freshOrder.orderCode,
                    idempotencyKey: `${refundKey}:admin_debit`,
                    description: `Vendor cancellation refund for Order ${freshOrder.orderCode}`,
                    metadata: { source: "postgres_vendor_cancel_refund", vendorId: vendor.id },
                  },
                  {
                    walletId: userWallet.id,
                    type: "credit",
                    amount: refundAmount,
                    transactionType: "refund",
                    orderId: freshOrder.id,
                    reference: freshOrder.paymentReference || freshOrder.orderCode,
                    idempotencyKey: `${refundKey}:user_credit`,
                    description: `Refund for restaurant-cancelled Order ${freshOrder.orderCode}`,
                    metadata: { source: "postgres_vendor_cancel_refund", vendorId: vendor.id },
                  },
                ],
              });
              credited = true;
              nextPaymentStatus = "refunded";
            }
          }
          const createdRefund = await tx.refund.create({
            data: {
              orderId: freshOrder.id,
              userId: freshOrder.userId,
              amount: BigInt(refundAmount),
              reason: "vendor_cancel",
              status: credited ? "completed" : "pending",
              idempotencyKey: refundKey,
              paymentReference: freshOrder.paymentReference || null,
              refundChannel: "wallet",
              walletAmountKobo: BigInt(refundAmount),
              externalAmountKobo: 0n,
              reconciliationStatus: credited ? "reconciled" : "requires_review",
              reconciledAt: credited ? new Date() : null,
              completedAt: credited ? new Date() : null,
              metadata: { source: "postgres_vendor_cancel_refund", vendorId: vendor.id, walletCreditSucceeded: credited },
            },
          });
          if (credited && freshOrder.paymentReference) {
            await tx.paymentAttempt.updateMany({
              where: { reference: freshOrder.paymentReference },
              data: { status: "refunded", recoveryState: "refunded", refundedAt: new Date() },
            });
          }
          txRefund = { status: createdRefund.status, amount: Number(createdRefund.amount) };
        }
      }

      await tx.order.update({
        where: { id: vendorOrder.userOrderId },
        data: {
          orderStatus: parentStatus,
          ...(nextPaymentStatus ? { paymentStatus: nextPaymentStatus } : {}),
          statusLog: [
            ...statusLog,
            {
              status: parentStatus,
              changedBy: "vendor",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      });

      if (ensureSamkaHandoff) {
        await tx.logisticsDelivery.upsert({
          where: { vendorOrderId: vendorOrder.id },
          create: {
            vendorOrderId: vendorOrder.id,
            sourceOrderId: vendorOrder.id,
            sourceOrderReference: vendorOrder.userOrder.orderCode + ":" + vendorOrder.id.slice(0, 8),
          },
          update: {},
        });
      }

      return { updatedVendorOrder: updatedVO, refundResult: txRefund };
    }, { isolationLevel: "Serializable" });

    return {
      success: true,
      message: "Order status updated successfully",
      vendorOrder: {
        _id: legacyId(updatedVendorOrder),
        orderStatus: updatedVendorOrder.orderStatus,
        userOrderId: legacyId(updatedVendorOrder.userOrder),
        restaurantId: legacyId(updatedVendorOrder.restaurant),
        items: (updatedVendorOrder.items || []).map(orderItemToNaira),
        createdAt: updatedVendorOrder.createdAt,
        updatedAt: updatedVendorOrder.updatedAt,
      },
      previousStatus,
      newStatus: status,
      notificationContext: {
        userId: vendorOrder.userOrder.user?.legacyMongoId || vendorOrder.userOrder.userId,
        orderId: vendorOrder.userOrder.orderCode,
        orderLegacyId: vendorOrder.userOrder.legacyMongoId,
        vendorOrderLegacyId: legacyId(vendorOrder),
        vendorOrderDatabaseId: vendorOrder.id,
        restaurantId: legacyId(vendor),
        restaurantName: vendor.storeName,
        totalAmount: koboToNaira(vendorOrder.userOrder.total),
        items: (vendorOrder.items || []).map(orderItemToNaira),
        ensureSamkaHandoff,
        isReadyTransition: ["ready_for_pickup", "ready"].includes(status) && !["ready_for_pickup", "ready"].includes(previousStatus),
      },
    };
  },

  async offerReadyVendorOrderToAvailableRiders({ vendorOrderLegacyId, assignedBy = null }) {
    const automaticAssignmentExpiresAt = liveJobBoardExpiry();
    const resolvedVendorOrderId = await resolveId(prisma.vendorOrder, vendorOrderLegacyId);
    const vendorOrder = resolvedVendorOrderId ? await prisma.vendorOrder.findUnique({
      where: { id: resolvedVendorOrderId },
      include: {
        restaurant: {
          select: {
            id: true,
            legacyMongoId: true,
            storeName: true,
            cityId: true,
            stateId: true,
          },
        },
        userOrder: {
          select: {
            id: true,
            legacyMongoId: true,
            orderCode: true,
            deliveryAddress: true,
            items: true,
            statusLog: true,
            riderId: true,
            orderStatus: true,
          },
        },
      },
    }) : null;

    if (!vendorOrder?.userOrder) {
      return { success: false, reason: "order_not_found", riderCount: 0 };
    }

    const deliveryAddress = vendorOrder.userOrder.deliveryAddress || {};
    const cityId = (await resolveId(prisma.city, deliveryAddress.cityId)) || vendorOrder.restaurant.cityId;
    const stateId = (await resolveId(prisma.state, deliveryAddress.stateId)) || vendorOrder.restaurant.stateId;
    const cityLegacyId = deliveryAddress.cityId || (await locationLegacyId(prisma.city, cityId));
    const stateLegacyId = deliveryAddress.stateId || (await locationLegacyId(prisma.state, stateId));

    if (!cityId || !stateId) {
      return { success: false, reason: "missing_location", riderCount: 0 };
    }

    const candidateRiders = await prisma.rider.findMany({
      where: {
        cityId,
        stateId,
        status: "available",
        currentOrderId: null,
        isActive: true,
        isVerified: true,
        deletedAt: null,
      },
      select: {
        id: true,
        legacyMongoId: true,
        name: true,
        status: true,
        currentOrderId: true,
      },
    });

    const staleAssignments = await prisma.riderAssignment.findMany({
      where: {
        riderId: { in: candidateRiders.map((rider) => rider.id) },
        status: "pending",
        expiresAt: { lte: new Date() },
      },
      select: { id: true, riderId: true },
    });
    const staleRiderIds = [...new Set(staleAssignments.map((assignment) => assignment.riderId).filter(Boolean))];
    if (staleAssignments.length) {
      await prisma.$transaction([
        prisma.riderAssignment.updateMany({
          where: { id: { in: staleAssignments.map((assignment) => assignment.id) } },
          data: { status: "timeout", respondedAt: new Date(), reason: "assignment_expired" },
        }),
        prisma.rider.updateMany({
          where: { id: { in: staleRiderIds }, status: "pending_assignment" },
          data: { status: "available", assignmentExpiresAt: null, currentOrderId: null },
        }),
      ]);
    }

    const pastAssignments = await prisma.riderAssignment.findMany({
      where: { vendorOrderId: vendorOrder.id },
      select: { riderId: true },
    });
    const handledRiderIds = new Set(pastAssignments.map((assignment) => assignment.riderId).filter(Boolean));
    const riders = candidateRiders.filter((rider) => !handledRiderIds.has(rider.id));

    if (!riders.length) {
      return { success: false, reason: "no_new_riders_to_broadcast", riderCount: 0 };
    }

    const statusLog = Array.isArray(vendorOrder.userOrder.statusLog) ? vendorOrder.userOrder.statusLog : [];

    await prisma.$transaction([
      prisma.order.update({
        where: { id: vendorOrder.userOrderId },
        data: {
          riderAssignment: {
            status: "offered",
            assignedAt: new Date().toISOString(),
            acceptedAt: null,
            rejectedAt: null,
            expiresAt: automaticAssignmentExpiresAt.toISOString(),
            lastReason: "",
            assignedBy,
          },
          statusLog: [
            ...statusLog,
            {
              status: "rider_offer_broadcast",
              changedBy: assignedBy ? `admin:${assignedBy}` : "system:auto_assignment",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
      ...riders.map((rider) =>
        prisma.riderAssignment.create({
          data: {
            orderId: vendorOrder.userOrderId,
            vendorOrderId: vendorOrder.id,
            riderId: rider.id,
            vendorId: vendorOrder.restaurantId,
            stateId,
            cityId,
            status: "pending",
            expiresAt: automaticAssignmentExpiresAt,
            metadata: {
              legacyStatus: "offered",
              assignedBy,
              assignedAt: new Date().toISOString(),
              restaurantName: vendorOrder.restaurant?.storeName || "",
              orderReadableId: vendorOrder.userOrder.orderCode || "",
              assignmentMode: "live_job_board",
            },
          },
        })
      ),
    ]);

    return {
      success: true,
      riderCount: riders.length,
      riderIds: riders.map((rider) => rider.legacyMongoId || rider.id),
      notificationContext: {
        orderId: vendorOrder.userOrder.orderCode,
        orderLegacyId: vendorOrder.userOrder.legacyMongoId,
        vendorOrderLegacyId: legacyId(vendorOrder),
        vendorId: vendorOrder.restaurant?.legacyMongoId || vendorOrder.restaurantId,
        vendorName: vendorOrder.restaurant?.storeName || "",
        riderIds: riders.map((rider) => rider.legacyMongoId || rider.id),
        items: vendorOrder.userOrder.items,
        deliveryAddress: vendorOrder.userOrder.deliveryAddress,
        customerName: vendorOrder.userOrder.deliveryAddress?.name || "Customer",
        customerPhone: vendorOrder.userOrder.deliveryAddress?.phone,
        cityId: cityLegacyId,
        stateId: stateLegacyId,
        assignmentExpiresAt: automaticAssignmentExpiresAt,
      },
    };
  },
};
