import {
  fetchProductAnalyticsSummary,
  PostHogQueryError,
} from "../../services/analytics/posthogQuery.service.js";
import logger from "../../config/logger.js";

/**
 * GET /api/admin/analytics/product-funnel
 * Protected Admin endpoint that queries PostHog server-side via HogQL
 * (using POSTHOG_PERSONAL_API_KEY, never exposed to the browser).
 */
export const getProductAnalyticsSummary = async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : 30;
    const environment = req.query.environment ? String(req.query.environment) : "all";
    const refresh = String(req.query.refresh || "").toLowerCase() === "true";

    const data = await fetchProductAnalyticsSummary({
      days,
      environment,
      refresh,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    if (err instanceof PostHogQueryError) {
      return res.status(err.statusCode).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }

    logger.error({ err: err?.message || String(err) }, "Unexpected error fetching product analytics");
    return res.status(500).json({
      success: false,
      message: "Failed to load product analytics",
    });
  }
};
