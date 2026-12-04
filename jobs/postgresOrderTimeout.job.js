import logger from "../config/logger.js";
import { usePostgresOrderStatusWrites } from "../services/postgres/compat.js";
import { vendorOrdersRepository } from "../services/postgres/vendorOrders.repository.js";
import { restoreRewardCreditsForOrder } from "../services/referral.service.js";
import { trackOrderRefunded, trackOrderStatusTransition } from "../services/analytics/posthog.service.js";

export const cancelStalePostgresOrders = async () => {
  if (!usePostgresOrderStatusWrites()) return [];

  const olderThanMinutes = Number(process.env.VENDOR_ORDER_AUTO_CANCEL_MINUTES || 10);
  const results = await vendorOrdersRepository.autoCancelStalePendingOrders({ olderThanMinutes });
  const cancelled = results.filter((result) => result.success);
  const failed = results.filter((result) => !result.success);

  for (const item of cancelled) {
    const targetOrderId = item?.id || item?.orderId;
    const orderCode = item?.orderCode || item?.order?.orderCode || targetOrderId;
    if (targetOrderId) {
      await restoreRewardCreditsForOrder(targetOrderId).catch(() => {});
    }
    if (item?.userId || item?.order?.userId) {
      const userId = item.userId || item.order?.userId;
      trackOrderStatusTransition({
        userId,
        order: item.order || { orderId: orderCode, total: item.refundAmount || item.total },
        newStatus: "cancelled",
        previousStatus: "pending",
        actor: "system",
        cancellationReasonCategory: "vendor_timeout",
        inKobo: Boolean(item.order?.moneyUnit === "kobo"),
      });
      if (item.refund || Number(item.refundAmount || 0) > 0) {
        trackOrderRefunded({
          userId,
          order: item.order || { orderId: orderCode },
          refundAmount: item.refund?.amount ?? item.refundAmount,
          reason: "vendor_timeout",
          refundStatus: item.refund?.status || "completed",
          inKobo: Boolean(item.refund?.amount != null),
        });
      }
      try {
        const { sendOrderNotification, sendVendorNotification } = await import("../services/notification.service.js");
        const vendorOrders = Array.isArray(item.vendorOrders) ? item.vendorOrders : [];
        await Promise.allSettled([
          sendOrderNotification(userId, orderCode, "cancelled", {
            orderDatabaseId: item.orderDatabaseId || targetOrderId,
            cancellationReason: "vendor_timeout",
            message: "The restaurant did not confirm this order in time. Your payment has been returned to your MelaChow wallet.",
          }),
          ...vendorOrders.map((vo) =>
            sendVendorNotification(vo.restaurant?.legacyMongoId || vo.restaurantId, orderCode, "vendor_order_timeout", {
              orderDatabaseId: vo.legacyMongoId || vo.id,
              totalAmount: Number(item.refundAmount || 0) / 100,
            })
          ),
        ]);
      } catch (notifErr) {
        logger.warn({ orderCode, err: notifErr.message }, "PostgreSQL order timeout notifications failed");
      }
    }
  }

  if (cancelled.length) logger.info({ orders: cancelled.map((c) => c.orderCode || c.orderId) }, "Stale PostgreSQL orders auto-cancelled and refunded");
  if (failed.length) logger.error({ orders: failed }, "Some PostgreSQL order timeout cancellations failed");
  return results;
};
