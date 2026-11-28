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
    const targetOrderId = item?.orderId || item?.id;
    if (targetOrderId) {
      await restoreRewardCreditsForOrder(targetOrderId).catch(() => {});
    }
    if (item?.userId || item?.order?.userId) {
      trackOrderStatusTransition({
        userId: item.userId || item.order?.userId,
        order: item.order || { orderId: item.orderCode || targetOrderId, total: item.refundAmount || item.total },
        newStatus: "cancelled",
        previousStatus: "pending",
        actor: "system",
        cancellationReasonCategory: "vendor_timeout",
        inKobo: Boolean(item.order?.moneyUnit === "kobo"),
      });
      if (item.refund || Number(item.refundAmount || 0) > 0) {
        trackOrderRefunded({
          userId: item.userId || item.order?.userId,
          order: item.order || { orderId: item.orderCode || targetOrderId },
          refundAmount: item.refund?.amount ?? item.refundAmount,
          reason: "vendor_timeout",
          refundStatus: item.refund?.status || "completed",
          inKobo: Boolean(item.refund?.amount != null),
        });
      }
    }
  }

  if (cancelled.length) logger.info({ orders: cancelled }, "Stale PostgreSQL orders auto-cancelled and refunded");
  if (failed.length) logger.error({ orders: failed }, "Some PostgreSQL order timeout cancellations failed");
  return results;
};
