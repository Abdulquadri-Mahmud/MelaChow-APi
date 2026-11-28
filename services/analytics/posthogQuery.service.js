import axios from "axios";
import logger from "../../config/logger.js";

const ALLOWED_DAYS = new Set([1, 7, 14, 30, 90]);
const ALLOWED_ENVIRONMENTS = new Set(["all", "production", "staging", "development"]);
const CACHE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const QUERY_TIMEOUT_MS = 12000;

export const FUNNEL_STEPS = Object.freeze([
  { event: "app_opened", label: "App Opened", stage: "Acquisition" },
  { event: "restaurant_viewed", label: "Restaurant Viewed", stage: "Discovery" },
  { event: "food_item_viewed", label: "Food Item Viewed", stage: "Discovery" },
  { event: "cart_item_added", label: "Added to Cart", stage: "Intent" },
  { event: "cart_checkout_clicked", label: "Checkout Clicked", stage: "Intent" },
  { event: "checkout_started", label: "Checkout Started", stage: "Checkout" },
  { event: "payment_initiated", label: "Payment Initiated", stage: "Payment" },
  { event: "order_payment_confirmed", label: "Payment Confirmed", stage: "Conversion" },
  { event: "order_delivered", label: "Order Delivered", stage: "Fulfillment" },
]);

const summaryCache = new Map();
let httpClientOverride = null;

export class PostHogQueryError extends Error {
  constructor(message, { statusCode = 502, code = "POSTHOG_QUERY_ERROR" } = {}) {
    super(message);
    this.name = "PostHogQueryError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function __setHttpClientForTests(client) {
  httpClientOverride = client;
}

export function __clearProductAnalyticsCacheForTests() {
  summaryCache.clear();
}

export function resolvePostHogApiHost(env = process.env) {
  const explicit = (env.POSTHOG_API_HOST || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const ingestHost = (env.POSTHOG_HOST || "https://us.i.posthog.com").trim().toLowerCase();
  if (ingestHost.includes("eu.i.posthog.com") || ingestHost.includes("eu.posthog.com")) {
    return "https://eu.posthog.com";
  }
  return "https://us.posthog.com";
}

export function getPostHogQueryConfig(env = process.env) {
  const personalApiKey = (env.POSTHOG_PERSONAL_API_KEY || "").trim();
  const projectId = (env.POSTHOG_PROJECT_ID || "").trim();
  const apiHost = resolvePostHogApiHost(env);
  const missingKeys = [];

  if (!personalApiKey) missingKeys.push("POSTHOG_PERSONAL_API_KEY");
  if (!projectId) missingKeys.push("POSTHOG_PROJECT_ID");

  const posthogAppUrl = projectId ? `${apiHost}/project/${encodeURIComponent(projectId)}` : apiHost;

  return {
    configured: missingKeys.length === 0,
    personalApiKey,
    projectId,
    apiHost,
    posthogAppUrl,
    missingKeys,
  };
}

export function normalizeQueryFilters({ days, environment } = {}) {
  const parsedDays = Number(days);
  const safeDays = ALLOWED_DAYS.has(parsedDays) ? parsedDays : 30;

  const normalizedEnv = String(environment || "all").trim().toLowerCase();
  const safeEnvironment = ALLOWED_ENVIRONMENTS.has(normalizedEnv) ? normalizedEnv : "all";

  return {
    days: safeDays,
    environment: safeEnvironment,
  };
}

function buildWhereClause({ days, environment }) {
  const clauses = [
    `timestamp >= now() - INTERVAL ${days} DAY`,
    `coalesce(toString(properties.app), 'melachow_customer') != 'melachow_vendor'`,
  ];
  if (environment !== "all") {
    // environment is strictly validated against ALLOWED_ENVIRONMENTS above
    clauses.push(`lower(coalesce(toString(properties.environment), '')) = '${environment}'`);
  }
  return clauses.join(" AND ");
}

export function buildProductAnalyticsQueries({ days, environment }) {
  const where = buildWhereClause({ days, environment });
  const funnelEventList = FUNNEL_STEPS.map((s) => `'${s.event}'`).join(", ");

  return {
    funnel: `
      SELECT
        event,
        countDistinct(person_id) AS unique_users,
        count() AS total_events
      FROM events
      WHERE ${where}
        AND event IN (${funnelEventList})
      GROUP BY event
    `.trim(),

    dailyTrend: `
      SELECT
        toString(toDate(timestamp)) AS day,
        countDistinctIf(person_id, event = 'app_opened') AS active_visitors,
        countIf(event = 'order_payment_confirmed') AS paid_orders,
        countIf(event = 'order_delivered') AS delivered_orders,
        countIf(event = 'order_cancelled') AS cancelled_orders,
        round(sumIf(toFloat64OrZero(toString(properties.total_amount)), event = 'order_payment_confirmed'), 2) AS paid_gmv
      FROM events
      WHERE ${where}
        AND event IN ('app_opened', 'order_payment_confirmed', 'order_delivered', 'order_cancelled')
      GROUP BY day
      ORDER BY day ASC
    `.trim(),

    paymentMethods: `
      SELECT
        coalesce(nullIf(lower(trim(toString(properties.payment_method))), ''), 'unknown') AS payment_method,
        count() AS orders,
        round(sum(toFloat64OrZero(toString(properties.total_amount))), 2) AS gmv,
        round(sum(toFloat64OrZero(toString(properties.wallet_amount))), 2) AS wallet_total,
        round(sum(toFloat64OrZero(toString(properties.paystack_amount))), 2) AS paystack_total
      FROM events
      WHERE ${where}
        AND event = 'order_payment_confirmed'
      GROUP BY payment_method
      ORDER BY orders DESC
    `.trim(),

    paymentFailures: `
      SELECT
        coalesce(nullIf(lower(trim(toString(properties.failure_reason_category))), ''), 'unknown') AS failure_reason_category,
        coalesce(nullIf(lower(trim(toString(properties.failure_stage))), ''), 'unknown') AS failure_stage,
        count() AS failures
      FROM events
      WHERE ${where}
        AND event = 'payment_failed'
      GROUP BY failure_reason_category, failure_stage
      ORDER BY failures DESC
      LIMIT 10
    `.trim(),

    cancellations: `
      SELECT
        coalesce(nullIf(lower(trim(toString(properties.cancellation_reason_category))), ''), 'unspecified') AS reason,
        count() AS cancelled_orders,
        countIf(toString(properties.was_paid) = 'true') AS paid_cancelled_orders
      FROM events
      WHERE ${where}
        AND event = 'order_cancelled'
      GROUP BY reason
      ORDER BY cancelled_orders DESC
      LIMIT 10
    `.trim(),

    repeatBuyers: `
      SELECT
        count() AS unique_delivered_buyers,
        countIf(delivered_count >= 2) AS repeat_buyers,
        sum(delivered_count) AS total_delivered_orders,
        round(sum(buyer_gmv), 2) AS delivered_gmv
      FROM (
        SELECT
          person_id,
          count() AS delivered_count,
          sum(toFloat64OrZero(toString(properties.total_amount))) AS buyer_gmv
        FROM events
        WHERE ${where}
          AND event = 'order_delivered'
        GROUP BY person_id
      )
    `.trim(),

    zeroResultSearches: `
      SELECT
        lower(trim(toString(properties.search_query))) AS search_query,
        count() AS searches
      FROM events
      WHERE ${where}
        AND event = 'food_item_search_performed'
        AND toInt64OrZero(toString(properties.results_count)) = 0
        AND length(trim(toString(properties.search_query))) >= 2
      GROUP BY search_query
      ORDER BY searches DESC
      LIMIT 10
    `.trim(),

    topSearches: `
      SELECT
        lower(trim(toString(properties.search_query))) AS search_query,
        count() AS searches,
        round(avg(toFloat64OrZero(toString(properties.results_count))), 1) AS avg_results
      FROM events
      WHERE ${where}
        AND event = 'food_item_search_performed'
        AND length(trim(toString(properties.search_query))) >= 2
      GROUP BY search_query
      ORDER BY searches DESC
      LIMIT 10
    `.trim(),
  };
}

export function parseHogqlRows(payload) {
  const columns = Array.isArray(payload?.columns) ? payload.columns : [];
  const results = Array.isArray(payload?.results) ? payload.results : [];
  if (columns.length === 0 || results.length === 0) return [];

  return results.map((row) => {
    const obj = {};
    for (let i = 0; i < columns.length; i += 1) {
      obj[columns[i]] = row[i];
    }
    return obj;
  });
}

async function runHogqlQuery(config, sql, name) {
  const client = httpClientOverride || axios;
  const url = `${config.apiHost}/api/projects/${encodeURIComponent(config.projectId)}/query/`;

  try {
    const response = await client.post(
      url,
      {
        query: {
          kind: "HogQLQuery",
          query: sql,
        },
        refresh: "force_blocking",
        name: `melachow_admin_${name}`,
      },
      {
        timeout: QUERY_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${config.personalApiKey}`,
          "Content-Type": "application/json",
        },
      }
    );
    return parseHogqlRows(response?.data);
  } catch (err) {
    const status = err?.response?.status;
    if (status === 401 || status === 403) {
      throw new PostHogQueryError(
        "PostHog Personal API Key was rejected or lacks the 'query:read' scope. Check POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID on the API server.",
        { statusCode: 502, code: "POSTHOG_AUTH_ERROR" }
      );
    }
    if (status === 429) {
      throw new PostHogQueryError(
        "PostHog Query API rate limit reached. Please wait a moment and try again.",
        { statusCode: 429, code: "POSTHOG_RATE_LIMITED" }
      );
    }
    logger.warn(
      { queryName: name, status, err: err?.message || String(err) },
      "PostHog HogQL query failed"
    );
    throw new PostHogQueryError(
      "Unable to query PostHog analytics right now. Please try again shortly.",
      { statusCode: 502, code: "POSTHOG_UPSTREAM_ERROR" }
    );
  }
}

function roundPct(numerator, denominator) {
  const num = Number(numerator || 0);
  const den = Number(denominator || 0);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return Number(((num / den) * 100).toFixed(1));
}

export function assembleProductAnalyticsSummary({
  filters,
  config,
  funnelRows = [],
  dailyTrendRows = [],
  paymentMethodRows = [],
  paymentFailureRows = [],
  cancellationRows = [],
  repeatBuyerRows = [],
  zeroResultSearchRows = [],
  topSearchRows = [],
}) {
  const funnelByEvent = new Map();
  for (const row of funnelRows) {
    if (!row?.event) continue;
    funnelByEvent.set(String(row.event), {
      uniqueUsers: Number(row.unique_users || 0),
      totalEvents: Number(row.total_events || 0),
    });
  }

  const topCount = funnelByEvent.get(FUNNEL_STEPS[0].event)?.uniqueUsers || 0;
  let previousCount = null;

  const funnel = FUNNEL_STEPS.map((step, index) => {
    const entry = funnelByEvent.get(step.event) || { uniqueUsers: 0, totalEvents: 0 };
    const conversionFromPrevious =
      index === 0 ? (entry.uniqueUsers > 0 ? 100 : 0) : roundPct(entry.uniqueUsers, previousCount);
    const dropOffFromPrevious =
      index === 0 || !previousCount ? 0 : Number(Math.max(0, 100 - conversionFromPrevious).toFixed(1));
    const conversionFromTop =
      index === 0 ? (entry.uniqueUsers > 0 ? 100 : 0) : roundPct(entry.uniqueUsers, topCount);

    previousCount = entry.uniqueUsers;
    return {
      event: step.event,
      label: step.label,
      stage: step.stage,
      uniqueUsers: entry.uniqueUsers,
      totalEvents: entry.totalEvents,
      conversionFromPrevious,
      dropOffFromPrevious,
      conversionFromTop,
    };
  });

  const paymentMethods = paymentMethodRows.map((row) => ({
    method: String(row.payment_method || "unknown"),
    orders: Number(row.orders || 0),
    gmv: Number(row.gmv || 0),
    walletTotal: Number(row.wallet_total || 0),
    paystackTotal: Number(row.paystack_total || 0),
  }));

  const totalPaidOrders = paymentMethods.reduce((sum, item) => sum + item.orders, 0);
  const totalPaidGmv = Number(
    paymentMethods.reduce((sum, item) => sum + item.gmv, 0).toFixed(2)
  );

  const paymentMethodsWithShare = paymentMethods.map((item) => ({
    ...item,
    sharePct: roundPct(item.orders, totalPaidOrders),
  }));

  const paymentFailures = paymentFailureRows.map((row) => ({
    reason: String(row.failure_reason_category || "unknown"),
    stage: String(row.failure_stage || "unknown"),
    count: Number(row.failures || 0),
  }));
  const totalPaymentFailures = paymentFailures.reduce((sum, item) => sum + item.count, 0);

  const cancellations = cancellationRows.map((row) => ({
    reason: String(row.reason || "unspecified"),
    count: Number(row.cancelled_orders || 0),
    paidCount: Number(row.paid_cancelled_orders || 0),
  }));
  const totalCancelledOrders = cancellations.reduce((sum, item) => sum + item.count, 0);

  const repeatRow = repeatBuyerRows[0] || {};
  const uniqueDeliveredBuyers = Number(repeatRow.unique_delivered_buyers || 0);
  const repeatBuyers = Number(repeatRow.repeat_buyers || 0);
  const totalDeliveredOrders = Number(repeatRow.total_delivered_orders || 0);
  const deliveredGmv = Number(repeatRow.delivered_gmv || 0);
  const repeatRatePct = roundPct(repeatBuyers, uniqueDeliveredBuyers);
  const avgOrdersPerBuyer =
    uniqueDeliveredBuyers > 0
      ? Number((totalDeliveredOrders / uniqueDeliveredBuyers).toFixed(2))
      : 0;
  const averageOrderValue =
    totalDeliveredOrders > 0 ? Number((deliveredGmv / totalDeliveredOrders).toFixed(2)) : 0;

  const dailyTrend = dailyTrendRows.map((row) => ({
    date: String(row.day || ""),
    activeVisitors: Number(row.active_visitors || 0),
    paidOrders: Number(row.paid_orders || 0),
    deliveredOrders: Number(row.delivered_orders || 0),
    cancelledOrders: Number(row.cancelled_orders || 0),
    paidGmv: Number(row.paid_gmv || 0),
  }));

  const zeroResultSearches = zeroResultSearchRows.map((row) => ({
    query: String(row.search_query || ""),
    searches: Number(row.searches || 0),
  }));

  const topSearches = topSearchRows.map((row) => ({
    query: String(row.search_query || ""),
    searches: Number(row.searches || 0),
    avgResults: Number(row.avg_results || 0),
  }));

  const appOpenedUsers = funnel[0]?.uniqueUsers || 0;
  const paidOrderUsers = funnel.find((s) => s.event === "order_payment_confirmed")?.uniqueUsers || 0;
  const deliveredOrderUsers = funnel.find((s) => s.event === "order_delivered")?.uniqueUsers || 0;
  const cancellationRatePct = roundPct(
    totalCancelledOrders,
    totalPaidOrders + totalCancelledOrders
  );

  const hasAnyData =
    appOpenedUsers > 0 ||
    totalPaidOrders > 0 ||
    totalDeliveredOrders > 0 ||
    topSearches.length > 0 ||
    funnel.some((s) => s.totalEvents > 0);

  return {
    configured: true,
    hasAnyData,
    projectId: config.projectId,
    posthogAppUrl: config.posthogAppUrl,
    filters,
    generatedAt: new Date().toISOString(),
    kpis: {
      activeVisitors: appOpenedUsers,
      paidOrders: totalPaidOrders,
      paidOrderUsers,
      paidGmv: totalPaidGmv,
      deliveredOrders: totalDeliveredOrders,
      deliveredOrderUsers,
      deliveredGmv,
      averageOrderValue,
      overallConversionPct: roundPct(paidOrderUsers, appOpenedUsers),
      deliveryCompletionPct: roundPct(totalDeliveredOrders, totalPaidOrders),
      repeatRatePct,
      repeatBuyers,
      uniqueDeliveredBuyers,
      avgOrdersPerBuyer,
      cancelledOrders: totalCancelledOrders,
      cancellationRatePct,
      paymentFailuresCount: totalPaymentFailures,
    },
    funnel,
    dailyTrend,
    paymentMethods: paymentMethodsWithShare,
    paymentFailures,
    cancellations,
    zeroResultSearches,
    topSearches,
  };
}

function getCachedEntry(cacheKey) {
  const entry = summaryCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    summaryCache.delete(cacheKey);
    return null;
  }
  return entry.data;
}

function setCachedEntry(cacheKey, data) {
  if (summaryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = summaryCache.keys().next().value;
    if (oldestKey) summaryCache.delete(oldestKey);
  }
  summaryCache.set(cacheKey, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

export async function fetchProductAnalyticsSummary({
  days = 30,
  environment = "all",
  refresh = false,
  env = process.env,
} = {}) {
  const filters = normalizeQueryFilters({ days, environment });
  const config = getPostHogQueryConfig(env);

  if (!config.configured) {
    return {
      configured: false,
      hasAnyData: false,
      projectId: config.projectId || null,
      posthogAppUrl: config.posthogAppUrl,
      missingKeys: config.missingKeys,
      filters,
      generatedAt: new Date().toISOString(),
    };
  }

  const cacheKey = `${config.projectId}:${filters.days}:${filters.environment}`;
  if (!refresh) {
    const cached = getCachedEntry(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const queries = buildProductAnalyticsQueries(filters);
  const [
    funnelRows,
    dailyTrendRows,
    paymentMethodRows,
    paymentFailureRows,
    cancellationRows,
    repeatBuyerRows,
    zeroResultSearchRows,
    topSearchRows,
  ] = await Promise.all([
    runHogqlQuery(config, queries.funnel, "funnel"),
    runHogqlQuery(config, queries.dailyTrend, "daily_trend"),
    runHogqlQuery(config, queries.paymentMethods, "payment_methods"),
    runHogqlQuery(config, queries.paymentFailures, "payment_failures"),
    runHogqlQuery(config, queries.cancellations, "cancellations"),
    runHogqlQuery(config, queries.repeatBuyers, "repeat_buyers"),
    runHogqlQuery(config, queries.zeroResultSearches, "zero_result_searches"),
    runHogqlQuery(config, queries.topSearches, "top_searches"),
  ]);

  const summary = assembleProductAnalyticsSummary({
    filters,
    config,
    funnelRows,
    dailyTrendRows,
    paymentMethodRows,
    paymentFailureRows,
    cancellationRows,
    repeatBuyerRows,
    zeroResultSearchRows,
    topSearchRows,
  });

  setCachedEntry(cacheKey, summary);
  return { ...summary, cached: false };
}
