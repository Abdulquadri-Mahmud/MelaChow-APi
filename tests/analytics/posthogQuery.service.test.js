import {
  __clearProductAnalyticsCacheForTests,
  __setHttpClientForTests,
  assembleProductAnalyticsSummary,
  buildProductAnalyticsQueries,
  fetchProductAnalyticsSummary,
  getPostHogQueryConfig,
  normalizeQueryFilters,
  parseHogqlRows,
  PostHogQueryError,
  resolvePostHogApiHost,
} from "../../services/analytics/posthogQuery.service.js";

describe("PostHog Admin Query Service", () => {
  afterEach(() => {
    __setHttpClientForTests(null);
    __clearProductAnalyticsCacheForTests();
  });

  test("returns configured=false and makes zero network calls when personal API key is missing", async () => {
    let called = false;
    __setHttpClientForTests({
      post: async () => {
        called = true;
        return { data: {} };
      },
    });

    const result = await fetchProductAnalyticsSummary({
      days: 30,
      environment: "all",
      env: {
        POSTHOG_PROJECT_ID: "774667",
        POSTHOG_HOST: "https://us.i.posthog.com",
      },
    });

    expect(called).toBe(false);
    expect(result.configured).toBe(false);
    expect(result.projectId).toBe("774667");
    expect(result.posthogAppUrl).toBe("https://us.posthog.com/project/774667");
    expect(result.missingKeys).toEqual(["POSTHOG_PERSONAL_API_KEY"]);
  });

  test("resolves EU vs US PostHog API host from POSTHOG_HOST when POSTHOG_API_HOST is unset", () => {
    expect(resolvePostHogApiHost({ POSTHOG_HOST: "https://us.i.posthog.com" })).toBe(
      "https://us.posthog.com"
    );
    expect(resolvePostHogApiHost({ POSTHOG_HOST: "https://eu.i.posthog.com" })).toBe(
      "https://eu.posthog.com"
    );
    expect(
      resolvePostHogApiHost({ POSTHOG_API_HOST: "https://analytics.melachow.com/" })
    ).toBe("https://analytics.melachow.com");
  });

  test("clamps invalid days and environment values to prevent HogQL injection", () => {
    const safe = normalizeQueryFilters({
      days: "30; DROP TABLE events",
      environment: "production' OR '1'='1",
    });
    expect(safe).toEqual({ days: 30, environment: "all" });

    const queries = buildProductAnalyticsQueries(safe);
    expect(queries.funnel).toContain("INTERVAL 30 DAY");
    expect(queries.funnel).not.toContain("DROP TABLE");
    expect(queries.funnel).not.toContain("OR '1'='1");
  });

  test("parses HogQL column/result arrays into keyed row objects", () => {
    const rows = parseHogqlRows({
      columns: ["event", "unique_users", "total_events"],
      results: [
        ["app_opened", 120, 240],
        ["order_payment_confirmed", 30, 34],
      ],
    });
    expect(rows).toEqual([
      { event: "app_opened", unique_users: 120, total_events: 240 },
      { event: "order_payment_confirmed", unique_users: 30, total_events: 34 },
    ]);
  });

  test("assembles funnel conversion math, payment mix, repeat rate, and search gaps accurately", () => {
    const config = getPostHogQueryConfig({
      POSTHOG_PERSONAL_API_KEY: "phx_test_secret",
      POSTHOG_PROJECT_ID: "774667",
      POSTHOG_API_HOST: "https://us.posthog.com",
    });

    const summary = assembleProductAnalyticsSummary({
      filters: { days: 30, environment: "production" },
      config,
      funnelRows: [
        { event: "app_opened", unique_users: 200, total_events: 350 },
        { event: "restaurant_viewed", unique_users: 150, total_events: 290 },
        { event: "food_item_viewed", unique_users: 100, total_events: 180 },
        { event: "cart_item_added", unique_users: 60, total_events: 85 },
        { event: "cart_checkout_clicked", unique_users: 50, total_events: 55 },
        { event: "checkout_started", unique_users: 48, total_events: 52 },
        { event: "payment_initiated", unique_users: 40, total_events: 42 },
        { event: "order_payment_confirmed", unique_users: 30, total_events: 36 },
        { event: "order_delivered", unique_users: 28, total_events: 34 },
      ],
      dailyTrendRows: [
        {
          day: "2026-11-27",
          active_visitors: 110,
          paid_orders: 18,
          delivered_orders: 17,
          cancelled_orders: 1,
          paid_gmv: 90000,
        },
      ],
      paymentMethodRows: [
        { payment_method: "paystack", orders: 20, gmv: 100000, wallet_total: 0, paystack_total: 100000 },
        { payment_method: "wallet", orders: 10, gmv: 40000, wallet_total: 40000, paystack_total: 0 },
        {
          payment_method: "wallet_paystack_split",
          orders: 6,
          gmv: 30000,
          wallet_total: 12000,
          paystack_total: 18000,
        },
      ],
      paymentFailureRows: [
        { failure_reason_category: "insufficient_funds", failure_stage: "verification", failures: 5 },
      ],
      cancellationRows: [
        { reason: "vendor_timeout", cancelled_orders: 4, paid_cancelled_orders: 4 },
      ],
      repeatBuyerRows: [
        {
          unique_delivered_buyers: 20,
          repeat_buyers: 8,
          total_delivered_orders: 34,
          delivered_gmv: 170000,
        },
      ],
      zeroResultSearchRows: [{ search_query: "amala and ewedu", searches: 14 }],
      topSearchRows: [{ search_query: "jollof rice", searches: 42, avg_results: 6.5 }],
    });

    expect(summary.configured).toBe(true);
    expect(summary.hasAnyData).toBe(true);
    expect(summary.kpis.activeVisitors).toBe(200);
    expect(summary.kpis.paidOrders).toBe(36);
    expect(summary.kpis.paidGmv).toBe(170000);
    expect(summary.kpis.deliveredOrders).toBe(34);
    expect(summary.kpis.averageOrderValue).toBe(5000);
    expect(summary.kpis.overallConversionPct).toBe(15);
    expect(summary.kpis.repeatRatePct).toBe(40);
    expect(summary.kpis.avgOrdersPerBuyer).toBe(1.7);
    expect(summary.kpis.cancellationRatePct).toBe(10);
    expect(summary.kpis.paymentFailuresCount).toBe(5);
    expect(summary.funnel[1].conversionFromPrevious).toBe(75);
    expect(summary.funnel[1].dropOffFromPrevious).toBe(25);
    expect(summary.paymentMethods[0].sharePct).toBe(55.6);
    expect(summary.zeroResultSearches).toEqual([{ query: "amala and ewedu", searches: 14 }]);
  });

  test("caches responses per (project, days, environment) and bypasses cache when refresh=true", async () => {
    let callCount = 0;
    let observedRefresh = null;
    __setHttpClientForTests({
      post: async (_url, body) => {
        callCount += 1;
        observedRefresh = body.refresh;
        if (body.name === "melachow_admin_funnel") {
          return {
            data: {
              columns: ["event", "unique_users", "total_events"],
              results: [["app_opened", 10, 12]],
            },
          };
        }
        return { data: { columns: [], results: [] } };
      },
    });

    const env = {
      POSTHOG_PERSONAL_API_KEY: "phx_valid_key",
      POSTHOG_PROJECT_ID: "774667",
      POSTHOG_API_HOST: "https://us.posthog.com",
    };

    const first = await fetchProductAnalyticsSummary({ days: 7, environment: "production", env });
    expect(first.cached).toBe(false);
    expect(observedRefresh).toBe("force_blocking");
    expect(callCount).toBe(8);

    const second = await fetchProductAnalyticsSummary({ days: 7, environment: "production", env });
    expect(second.cached).toBe(true);
    expect(callCount).toBe(8);

    const third = await fetchProductAnalyticsSummary({
      days: 7,
      environment: "production",
      refresh: true,
      env,
    });
    expect(third.cached).toBe(false);
    expect(callCount).toBe(16);
  });

  test("surfaces a safe PostHogQueryError when PostHog rejects the personal API key (401/403)", async () => {
    __setHttpClientForTests({
      post: async () => {
        const err = new Error("Request failed with status code 403");
        err.response = { status: 403 };
        throw err;
      },
    });

    await expect(
      fetchProductAnalyticsSummary({
        days: 7,
        env: {
          POSTHOG_PERSONAL_API_KEY: "phx_bad_scope",
          POSTHOG_PROJECT_ID: "774667",
        },
      })
    ).rejects.toThrow(PostHogQueryError);
  });
});
