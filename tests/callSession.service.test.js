import { jest } from "@jest/globals";
import jwt from "jsonwebtoken";
import prisma from "../config/prisma.js";
import {
  CALL_STATES,
  ALLOWED_TRANSITIONS,
  serializeCallSession,
  markCallConnected,
  endCall,
  syncCallStateForActor,
} from "../services/call/callSession.service.js";
import { verifySamkaRiderCallToken } from "../services/call/callAuth.service.js";
import { getIceServersForActor } from "../services/call/turnCredentials.service.js";

describe("In-App Voice Calling Backend Core", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  describe("Call State Machine", () => {
    it("enforces valid transitions and blocks invalid ones", () => {
      expect(ALLOWED_TRANSITIONS[CALL_STATES.INITIATING].has(CALL_STATES.RINGING)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.RINGING].has(CALL_STATES.CONNECTING)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.RINGING].has(CALL_STATES.REJECTED)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.RINGING].has(CALL_STATES.MISSED)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.RINGING].has(CALL_STATES.CANCELLED)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.CONNECTING].has(CALL_STATES.CONNECTED)).toBe(true);
      expect(ALLOWED_TRANSITIONS[CALL_STATES.CONNECTED].has(CALL_STATES.ENDED)).toBe(true);

      // Terminal states must have no outgoing transitions
      expect(ALLOWED_TRANSITIONS[CALL_STATES.ENDED]).toBeUndefined();
      expect(ALLOWED_TRANSITIONS[CALL_STATES.REJECTED]).toBeUndefined();
      expect(ALLOWED_TRANSITIONS[CALL_STATES.MISSED]).toBeUndefined();
      expect(ALLOWED_TRANSITIONS[CALL_STATES.CANCELLED]).toBeUndefined();
      expect(ALLOWED_TRANSITIONS[CALL_STATES.FAILED]).toBeUndefined();
    });

    it("serializes call session with serverNow and without exposing phone numbers", () => {
      const now = new Date();
      const serialized = serializeCallSession(
        {
          id: "11111111-1111-1111-1111-111111111111",
          orderId: "22222222-2222-2222-2222-222222222222",
          vendorOrderId: "33333333-3333-3333-3333-333333333333",
          externalDeliveryId: "44444444-4444-4444-4444-444444444444",
          orderCode: "MC-1024",
          status: CALL_STATES.RINGING,
          callerRole: "customer",
          calleeRole: "rider",
          customerDisplayName: "Adaeze",
          riderDisplayName: "Tunde",
          riderAvatarUrl: "https://cdn.example.com/rider.jpg",
          ringingAt: now,
          expiresAt: new Date(now.getTime() + 35000),
          createdAt: now,
        },
        "customer"
      );

      expect(serialized.callId).toBe("11111111-1111-1111-1111-111111111111");
      expect(serialized.peerName).toBe("Tunde");
      expect(serialized.peerAvatar).toBe("https://cdn.example.com/rider.jpg");
      expect(typeof serialized.serverNow).toBe("string");
      expect(Number.isNaN(Date.parse(serialized.serverNow))).toBe(false);
      expect(serialized).not.toHaveProperty("phone");
      expect(serialized).not.toHaveProperty("riderPhone");
      expect(serialized).not.toHaveProperty("customerPhone");
    });

    it("sets connectedAt atomically once and handles duplicate markCallConnected idempotently", async () => {
      const callId = "11111111-1111-1111-1111-111111111111";
      const customerActor = { role: "customer", actorId: "cust-1" };
      const riderActor = { role: "rider", actorId: "rider-1" };
      const firstConnectedAt = new Date("2026-11-28T10:00:00.000Z");

      const connectingSession = {
        id: callId,
        orderId: "22222222-2222-2222-2222-222222222222",
        vendorOrderId: "33333333-3333-3333-3333-333333333333",
        externalDeliveryId: "44444444-4444-4444-4444-444444444444",
        customerId: "cust-1",
        riderId: "rider-1",
        callerRole: "customer",
        calleeRole: "rider",
        customerDisplayName: "Adaeze",
        riderDisplayName: "Tunde",
        orderCode: "MC-1024",
        status: CALL_STATES.CONNECTING,
        connectedAt: null,
        createdAt: firstConnectedAt,
      };

      const connectedSession = {
        ...connectingSession,
        status: CALL_STATES.CONNECTED,
        connectedAt: firstConnectedAt,
      };

      jest
        .spyOn(prisma.callSession, "findUnique")
        .mockResolvedValueOnce(connectingSession)
        .mockResolvedValueOnce(connectedSession)
        .mockResolvedValueOnce(connectedSession);

      const updateManySpy = jest
        .spyOn(prisma.callSession, "updateMany")
        .mockResolvedValueOnce({ count: 1 });

      const first = await markCallConnected({ actor: customerActor, callId });
      expect(first.status).toBe(CALL_STATES.CONNECTED);
      expect(first.connectedAt).toBe(firstConnectedAt.toISOString());
      expect(updateManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: callId, status: CALL_STATES.CONNECTING, connectedAt: null },
        })
      );

      // Duplicate report from peer after already connected must NOT overwrite connectedAt
      const second = await markCallConnected({ actor: riderActor, callId });
      expect(second.status).toBe(CALL_STATES.CONNECTED);
      expect(second.connectedAt).toBe(firstConnectedAt.toISOString());
      expect(updateManySpy).toHaveBeenCalledTimes(1);
    });

    it("computes accurate durationSeconds on termination and handles duplicate endCall idempotently", async () => {
      const callId = "55555555-5555-5555-5555-555555555555";
      const customerActor = { role: "customer", actorId: "cust-1" };
      const connectedAt = new Date(Date.now() - 125_000);

      const activeSession = {
        id: callId,
        orderId: "22222222-2222-2222-2222-222222222222",
        vendorOrderId: "33333333-3333-3333-3333-333333333333",
        externalDeliveryId: null,
        customerId: "cust-1",
        riderId: "rider-1",
        callerRole: "customer",
        calleeRole: "rider",
        customerDisplayName: "Adaeze",
        riderDisplayName: "Tunde",
        orderCode: "MC-2048",
        status: CALL_STATES.CONNECTED,
        connectedAt,
        createdAt: connectedAt,
      };

      const endedSession = {
        ...activeSession,
        status: CALL_STATES.ENDED,
        endReason: "ended_by_user",
        endedByRole: "customer",
        endedAt: new Date(),
        durationSeconds: 125,
      };

      jest
        .spyOn(prisma.callSession, "findUnique")
        .mockResolvedValueOnce(activeSession)
        .mockResolvedValueOnce(endedSession)
        .mockResolvedValueOnce(endedSession);

      const updateManySpy = jest
        .spyOn(prisma.callSession, "updateMany")
        .mockResolvedValueOnce({ count: 1 });

      const firstEnd = await endCall({ actor: customerActor, callId });
      expect(firstEnd.status).toBe(CALL_STATES.ENDED);
      expect(firstEnd.durationSeconds).toBe(125);
      expect(updateManySpy).toHaveBeenCalledTimes(1);

      const secondEnd = await endCall({ actor: customerActor, callId });
      expect(secondEnd.status).toBe(CALL_STATES.ENDED);
      expect(updateManySpy).toHaveBeenCalledTimes(1);
    });

    it("syncs specific callId state even when already ended so reconnecting clients tear down cleanly", async () => {
      const callId = "66666666-6666-6666-6666-666666666666";
      const riderActor = { role: "rider", actorId: "rider-1" };
      const now = new Date();

      jest.spyOn(prisma.callSession, "findUnique").mockResolvedValueOnce({
        id: callId,
        orderId: "22222222-2222-2222-2222-222222222222",
        vendorOrderId: "33333333-3333-3333-3333-333333333333",
        customerId: "cust-1",
        riderId: "rider-1",
        callerRole: "customer",
        calleeRole: "rider",
        customerDisplayName: "Adaeze",
        riderDisplayName: "Tunde",
        orderCode: "MC-3000",
        status: CALL_STATES.ENDED,
        endReason: "ended_by_user",
        endedAt: now,
        durationSeconds: 42,
        createdAt: now,
      });

      const synced = await syncCallStateForActor(riderActor, callId);
      expect(synced.callId).toBe(callId);
      expect(synced.status).toBe(CALL_STATES.ENDED);
      expect(synced.durationSeconds).toBe(42);
      expect(synced.serverNow).toBeTruthy();
    });
  });

  describe("Samka Rider Call Token Verification", () => {
    it("verifies a valid short-lived Samka rider call token", () => {
      process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET = "test-shared-secret-32-chars-minimum!!";
      const token = jwt.sign(
        {
          sub: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          typ: "samka_rider_call",
          role: "samka_rider",
          name: "Musa Rider",
          deliveryId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        },
        process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET,
        {
          algorithm: "HS256",
          issuer: "samkatech-logistics",
          audience: "melachow-voice-calling",
          expiresIn: "15m",
        }
      );

      const actor = verifySamkaRiderCallToken(token);
      expect(actor).toEqual({
        role: "rider",
        provider: "samka",
        actorId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        riderId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        legacyId: null,
        name: "Musa Rider",
        deliveryId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      });
    });

    it("rejects a tampered Samka rider call token", () => {
      process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET = "real-secret-key-1234567890";
      const badToken = jwt.sign(
        {
          sub: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          typ: "samka_rider_call",
          role: "samka_rider",
        },
        "wrong-secret",
        {
          algorithm: "HS256",
          issuer: "samkatech-logistics",
          audience: "melachow-voice-calling",
          expiresIn: "15m",
        }
      );

      expect(() => verifySamkaRiderCallToken(badToken)).toThrow();
    });
  });

  describe("TURN Ephemeral Credentials", () => {
    it("generates Coturn HMAC ephemeral credentials with transport capabilities when configured", async () => {
      process.env.TURN_URLS = "turn:turn.melachow.com:3478,turns:turn.melachow.com:5349";
      process.env.TURN_SHARED_SECRET = "super-secret-coturn-key";
      process.env.TURN_TTL_SECONDS = "600";

      const result = await getIceServersForActor("user-123");
      expect(result.hasTurn).toBe(true);
      expect(result.hasTlsTurn).toBe(true);
      expect(result.hasTcpTurn).toBe(true);
      expect(result.provider).toBe("coturn");
      expect(result.ttlSeconds).toBe(600);
      expect(result.expiresAt).toBeTruthy();
      expect(result.iceTransportPolicy).toBe("all");
      expect(result.iceServers.length).toBe(2);
      expect(result.iceServers[1].urls).toEqual([
        "turn:turn.melachow.com:3478",
        "turns:turn.melachow.com:5349",
      ]);
      expect(result.iceServers[1].username).toMatch(/^\d+:[a-f0-9]{16}$/);
      expect(result.iceServers[1].credential).toBeTruthy();
    });

    it("falls back to resilient STUN servers when TURN env vars are not set", async () => {
      delete process.env.TURN_URLS;
      delete process.env.TURN_SHARED_SECRET;
      delete process.env.METERED_DOMAIN;
      delete process.env.METERED_API_KEY;
      delete process.env.TURN_USERNAME;
      delete process.env.TURN_CREDENTIAL;

      const result = await getIceServersForActor("user-123");
      expect(result.hasTurn).toBe(false);
      expect(result.provider).toBe("stun_only");
      expect(result.iceTransportPolicy).toBe("all");
      expect(result.iceServers[0].urls.length).toBeGreaterThanOrEqual(2);
    });
  });
});
