import { jest } from "@jest/globals";
import {
  ANALYTICS_EVENTS,
  __resetPostHogForTests,
  __setPostHogClientForTests,
  captureEvent,
  trackOrderCreated,
  trackOrderPaymentConfirmed,
  trackOrderRefunded,
  trackOrderStatusTransition,
  trackPaymentFailed,
  trackPaymentInitiated,
  trackUserSignupCompleted,
} from "../../services/analytics/posthog.service.js";
import {
  extractCoarseDeliveryArea,
  resolveCanonicalUserId,
  sanitizeProperties,
} from "../../services/analytics/events.js";

describe("MelaChow Backend PostHog Analytics Service", () => {
  let mockCapture;
  let mockIdentify;
  let mockShutdown;

  beforeEach(() => {
    mockCapture = jest.fn();
    mockIdentify = jest.fn();
    mockShutdown = jest.fn().mockResolvedValue(undefined);
    __setPostHogClientForTests({
      capture: mockCapture,
      identify: mockIdentify,
      shutdown: mockShutdown,
    });
  });

  afterEach(() => {
    __resetPostHogForTests();
  });

  test("strips PII, exact addresses, credentials, and payment secrets", () => {
    const clean = sanitizeProperties({
      order_id: "ORD-123",
      total_amount: 4500,
      email: "ada@example.com",
      phone: "+2348012345678",
      addressLine: "12 Admiralty Way, Lekki Phase 1",
      coordinates: { lat: 6.45, lng: 3.47 },
      password: "supersecretpassword",
      cvv: "123",
      pin: "4567",
      token: "jwt-secret-token",
      delivery_city: "Lagos",
      delivery_state: "Lagos",
      accidentalEmailField: "hidden@domain.com",
    });

    expect(clean).toEqual({
      order_id: "ORD-123",
      total_amount: 4500,
      delivery_city: "Lagos",
      delivery_state: "Lagos",
    });
  });

  test("extractCoarseDeliveryArea keeps only city and state", () => {
    const coarse = extractCoarseDeliveryArea({
      addressLine: "Plot 99 Victoria Island",
      cityName: "Lagos",
      stateName: "Lagos",
      phone: "08012345678",
      coordinates: { lat: 6.42, lng: 3.42 },
    });

    expect(coarse).toEqual({
      delivery_city: "Lagos",
      delivery_state: "Lagos",
    });
  });

  test("resolveCanonicalUserId prefers legacyMongoId and rejects emails", () => {
    expect(resolveCanonicalUserId({ id: "uuid-1", user: { legacyMongoId: "mongo-123" } })).toBe("mongo-123");
    expect(resolveCanonicalUserId({ _id: "mongo-456" })).toBe("mongo-456");
    expect(resolveCanonicalUserId("customer@example.com")).toBeNull();
  });

  test("payment confirmation and webhook retries are strictly idempotent", () => {
    const order = {
      orderId: "ORD-SPLIT-1",
      userId: "user-101",
      subtotal: 5000,
      deliveryFee: 1000,
      serviceFee: 250,
      total: 6250,
      walletAmount: 2000,
      paystackAmount: 4250,
      paymentReference: "PSK_ORD-SPLIT-1_999",
      deliveryAddress: { addressLine: "Secret St 1", city: "Abuja", state: "FCT" },
      items: [{ restaurantId: "vendor-9", quantity: 2 }],
    };

    // First confirmation (e.g. customer browser verify)
    const first = trackOrderPaymentConfirmed(order, { verificationSource: "paystack_verify" });
    expect(first).toBe(true);

    // Replay (e.g. Paystack webhook arriving shortly after)
    const replay = trackOrderPaymentConfirmed(order, { verificationSource: "paystack_webhook" });
    expect(replay).toBe(false);

    const emittedEvents = mockCapture.mock.calls.map(([payload]) => payload.event);
    expect(emittedEvents).toEqual([
      ANALYTICS_EVENTS.PAYMENT_VERIFIED,
      ANALYTICS_EVENTS.WALLET_PAYMENT_USED,
      ANALYTICS_EVENTS.PARTIAL_WALLET_PAYMENT_USED,
      ANALYTICS_EVENTS.ORDER_PAYMENT_CONFIRMED,
    ]);

    const confirmedCall = mockCapture.mock.calls.find(([p]) => p.event === ANALYTICS_EVENTS.ORDER_PAYMENT_CONFIRMED)[0];
    expect(confirmedCall.distinctId).toBe("user-101");
    expect(confirmedCall.properties.$insert_id).toBe("order_payment_confirmed:ORD-SPLIT-1");
    expect(confirmedCall.properties.payment_method).toBe("wallet_paystack_split");
    expect(confirmedCall.properties.is_partial_wallet).toBe(true);
    expect(confirmedCall.properties.delivery_city).toBe("Abuja");
    expect(confirmedCall.properties.addressLine).toBeUndefined();
    expect(confirmedCall.properties.$set_once.first_paid_order_id).toBe("ORD-SPLIT-1");
  });

  test("order lifecycle emits distinct events and sets retention person traits on delivery", () => {
    const order = {
      orderId: "ORD-LIFE-1",
      userId: "user-202",
      subtotal: 3000,
      deliveryFee: 500,
      serviceFee: 100,
      total: 3600,
      paymentStatus: "paid",
      deliveryAddress: { city: "Ibadan", state: "Oyo" },
      items: [{ restaurantId: "vendor-7", quantity: 1 }],
    };

    trackOrderCreated(order, { userId: "user-202" });
    trackPaymentInitiated({
      userId: "user-202",
      order,
      paymentReference: "PSK_LIFE_1",
      transactionAmount: 3600,
      paystackAmount: 3600,
    });
    trackOrderStatusTransition({ userId: "user-202", order, newStatus: "accepted", previousStatus: "pending", actor: "vendor", restaurantId: "vendor-7", vendorOrderId: "vo-1" });
    trackOrderStatusTransition({ userId: "user-202", order, newStatus: "preparing", previousStatus: "accepted", actor: "vendor", restaurantId: "vendor-7", vendorOrderId: "vo-1" });
    trackOrderStatusTransition({ userId: "user-202", order, newStatus: "ready_for_pickup", previousStatus: "preparing", actor: "vendor", restaurantId: "vendor-7", vendorOrderId: "vo-1" });
    trackOrderStatusTransition({ userId: "user-202", order, newStatus: "out_for_delivery", previousStatus: "ready_for_pickup", actor: "rider", restaurantId: "vendor-7" });
    trackOrderStatusTransition({ userId: "user-202", order, newStatus: "delivered", previousStatus: "out_for_delivery", actor: "rider", restaurantId: "vendor-7" });

    const customerEvents = mockCapture.mock.calls
      .filter(([p]) => p.distinctId === "user-202")
      .map(([p]) => p.event);

    expect(customerEvents).toEqual([
      ANALYTICS_EVENTS.ORDER_CREATED,
      ANALYTICS_EVENTS.PAYMENT_INITIATED,
      ANALYTICS_EVENTS.ORDER_ACCEPTED,
      ANALYTICS_EVENTS.ORDER_PREPARATION_STARTED,
      ANALYTICS_EVENTS.ORDER_READY_FOR_PICKUP,
      ANALYTICS_EVENTS.ORDER_PICKED_UP,
      ANALYTICS_EVENTS.ORDER_DELIVERED,
    ]);

    const vendorEvents = mockCapture.mock.calls
      .filter(([p]) => p.distinctId === "vendor:vendor-7")
      .map(([p]) => p.event);

    expect(vendorEvents).toEqual([
      ANALYTICS_EVENTS.VENDOR_ORDER_ACCEPTED,
      ANALYTICS_EVENTS.VENDOR_ORDER_MARKED_PREPARING,
      ANALYTICS_EVENTS.VENDOR_ORDER_MARKED_READY,
    ]);

    const deliveredPayload = mockCapture.mock.calls.find(([p]) => p.event === ANALYTICS_EVENTS.ORDER_DELIVERED)[0];
    expect(deliveredPayload.properties.$set_once.first_delivered_order_id).toBe("ORD-LIFE-1");
    expect(deliveredPayload.properties.$set.last_delivered_order_id).toBe("ORD-LIFE-1");
  });

  test("tracks cancellations, refunds, signup completion, and payment failures safely", () => {
    const order = { orderId: "ORD-CANCEL-1", userId: "user-303", total: 2500, paymentStatus: "paid" };

    trackUserSignupCompleted({ userId: "user-303", referralAttributed: true });
    trackPaymentFailed({
      userId: "user-303",
      order,
      paymentReference: "PSK_FAIL_1",
      transactionAmount: 2500,
      failureStage: "initialization",
      failureReasonCategory: "insufficient_wallet_balance",
    });
    trackOrderStatusTransition({
      userId: "user-303",
      order,
      newStatus: "cancelled",
      previousStatus: "pending",
      actor: "customer",
      cancellationReasonCategory: "customer_cancel",
    });
    trackOrderRefunded({
      userId: "user-303",
      order,
      refundAmount: 2500,
      reason: "customer_cancel",
    });

    const events = mockCapture.mock.calls.map(([p]) => p.event);
    expect(events).toEqual([
      ANALYTICS_EVENTS.SIGNUP_COMPLETED,
      ANALYTICS_EVENTS.PAYMENT_FAILED,
      ANALYTICS_EVENTS.ORDER_CANCELLED,
      ANALYTICS_EVENTS.PAYMENT_REFUNDED,
      ANALYTICS_EVENTS.ORDER_REFUNDED,
    ]);
  });

  test("analytics failures never throw and never break ordering or payments", () => {
    mockCapture.mockImplementation(() => {
      throw new Error("PostHog network exploded");
    });

    expect(() =>
      captureEvent({
        distinctId: "user-999",
        event: ANALYTICS_EVENTS.ORDER_CREATED,
        properties: { order_id: "ORD-SAFE-1" },
      })
    ).not.toThrow();
  });
});
