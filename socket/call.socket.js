import {
  acceptCall,
  clearDisconnectGrace,
  emitToSessionParticipant,
  endCall,
  failCall,
  getActiveCallForActor,
  initiateCall,
  markCallConnected,
  notifyPeerReconnecting,
  rejectCall,
  reportCallDiagnostics,
  scheduleDisconnectTermination,
  syncCallStateForActor,
  verifySignalingAccess,
} from "../services/call/callSession.service.js";

function buildSocketCallActor(socket) {
  if (socket.userRole === "samka_rider" && socket.riderId) {
    return {
      role: "rider",
      provider: "samka",
      actorId: String(socket.riderId),
      riderId: String(socket.riderId),
      name: socket.riderName || "Rider",
    };
  }
  if (socket.userRole === "user" && (socket.postgresUserId || socket.userId)) {
    return {
      role: "customer",
      provider: "melachow",
      actorId: String(socket.postgresUserId || socket.userId),
      legacyId:
        socket.userId && String(socket.userId) !== String(socket.postgresUserId || socket.userId)
          ? String(socket.userId)
          : null,
      name: socket.userName || "Customer",
    };
  }
  return null;
}

function safeAck(ack, payload) {
  if (typeof ack === "function") {
    try {
      ack(payload);
    } catch {
      // Ignore client ack failures
    }
  }
}

function formatError(err) {
  return {
    success: false,
    code: err.code || "CALL_ERROR",
    message: err.statusCode && err.statusCode < 500
      ? err.message
      : "Unable to process call request. Please try again.",
  };
}

function sanitizeGeneration(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 && num <= 1000 ? num : undefined;
}

async function countRemainingActorSockets(io, actor) {
  if (actor.role === "rider") {
    const sockets = await io.in(`samka_rider_${actor.actorId}`).fetchSockets();
    return sockets.length;
  }
  const rooms = [`user_${actor.actorId}`];
  if (actor.legacyId && actor.legacyId !== actor.actorId) {
    rooms.push(`user_${actor.legacyId}`);
  }
  const uniqueIds = new Set();
  for (const room of rooms) {
    const sockets = await io.in(room).fetchSockets();
    for (const s of sockets) {
      uniqueIds.add(s.id);
    }
  }
  return uniqueIds.size;
}

/**
 * Registers authenticated WebRTC voice-call signaling handlers on an existing Socket.IO socket.
 */
export function registerCallSocketHandlers(io, socket) {
  const actor = buildSocketCallActor(socket);
  if (!actor) return;

  // Cancel any pending disconnect-grace timer if the participant reconnected in time
  getActiveCallForActor(actor)
    .then((active) => {
      if (active?.callId) {
        clearDisconnectGrace(active.callId, actor.role);
      }
    })
    .catch(() => {});

  socket.on("call:initiate", async (payload = {}, ack) => {
    try {
      const session = await initiateCall({
        actor,
        orderId: payload.orderId,
        vendorOrderId: payload.vendorOrderId,
        deliveryId: payload.deliveryId,
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      const formatted = formatError(err);
      socket.emit("call:error", formatted);
      safeAck(ack, formatted);
    }
  });

  socket.on("call:accept", async (payload = {}, ack) => {
    try {
      const session = await acceptCall({ actor, callId: payload.callId });
      safeAck(ack, { success: true, session });
    } catch (err) {
      const formatted = formatError(err);
      socket.emit("call:error", formatted);
      safeAck(ack, formatted);
    }
  });

  socket.on("call:reject", async (payload = {}, ack) => {
    try {
      const session = await rejectCall({
        actor,
        callId: payload.callId,
        reason: payload.reason || "rejected_by_callee",
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      const formatted = formatError(err);
      socket.emit("call:error", formatted);
      safeAck(ack, formatted);
    }
  });

  socket.on("call:offer", async (payload = {}, ack) => {
    try {
      if (!payload.callId || !payload.sdp || typeof payload.sdp !== "object") {
        throw Object.assign(new Error("Invalid call offer payload"), { statusCode: 400 });
      }
      const { session, peerRole } = await verifySignalingAccess(actor, payload.callId);
      clearDisconnectGrace(session.id, actor.role);
      await emitToSessionParticipant(session, peerRole, "call:offer", {
        callId: session.id,
        sdp: payload.sdp,
        fromRole: actor.role,
        iceRestart: Boolean(payload.iceRestart),
        generation: sanitizeGeneration(payload.generation),
      });
      safeAck(ack, { success: true });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:answer", async (payload = {}, ack) => {
    try {
      if (!payload.callId || !payload.sdp || typeof payload.sdp !== "object") {
        throw Object.assign(new Error("Invalid call answer payload"), { statusCode: 400 });
      }
      const { session, peerRole } = await verifySignalingAccess(actor, payload.callId);
      clearDisconnectGrace(session.id, actor.role);
      await emitToSessionParticipant(session, peerRole, "call:answer", {
        callId: session.id,
        sdp: payload.sdp,
        fromRole: actor.role,
        iceRestart: Boolean(payload.iceRestart),
        generation: sanitizeGeneration(payload.generation),
      });
      safeAck(ack, { success: true });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:ice-candidate", async (payload = {}, ack) => {
    try {
      if (!payload.callId || !payload.candidate || typeof payload.candidate !== "object") {
        throw Object.assign(new Error("Invalid ICE candidate payload"), { statusCode: 400 });
      }
      const { session, peerRole } = await verifySignalingAccess(actor, payload.callId);
      await emitToSessionParticipant(session, peerRole, "call:ice-candidate", {
        callId: session.id,
        candidate: payload.candidate,
        fromRole: actor.role,
        generation: sanitizeGeneration(payload.generation),
      });
      safeAck(ack, { success: true });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:connected", async (payload = {}, ack) => {
    try {
      const session = await markCallConnected({
        actor,
        callId: payload.callId,
        diagnostics: payload.diagnostics,
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:reconnecting", async (payload = {}, ack) => {
    try {
      if (!payload.callId) {
        throw Object.assign(new Error("Call ID required"), { statusCode: 400 });
      }
      const result = await notifyPeerReconnecting({
        actor,
        callId: payload.callId,
        reconnecting: payload.reconnecting !== false,
        attempt: payload.attempt,
        reason: payload.reason,
      });
      safeAck(ack, { success: true, ...result });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:sync", async (payload = {}, ack) => {
    try {
      const session = await syncCallStateForActor(actor, payload.callId || null);
      if (session?.callId) {
        clearDisconnectGrace(session.callId, actor.role);
      }
      safeAck(ack, {
        success: true,
        session,
        serverNow: new Date().toISOString(),
      });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:diagnostics", async (payload = {}, ack) => {
    try {
      await reportCallDiagnostics({
        actor,
        callId: payload.callId,
        event: payload.event,
        metrics: payload.metrics,
      });
      safeAck(ack, { success: true });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:cancel", async (payload = {}, ack) => {
    try {
      const session = await endCall({
        actor,
        callId: payload.callId,
        reason: payload.reason || "cancelled_by_caller",
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:end", async (payload = {}, ack) => {
    try {
      const session = await endCall({
        actor,
        callId: payload.callId,
        reason: payload.reason || "ended_by_user",
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("call:failed", async (payload = {}, ack) => {
    try {
      const session = await failCall({
        actor,
        callId: payload.callId,
        reason: payload.reason || "webrtc_connection_failed",
      });
      safeAck(ack, { success: true, session });
    } catch (err) {
      safeAck(ack, formatError(err));
    }
  });

  socket.on("disconnect", async () => {
    try {
      // Only start disconnect grace timer if the actor has NO other active sockets in any of their rooms
      const remainingCount = await countRemainingActorSockets(io, actor);
      if (remainingCount === 0) {
        await scheduleDisconnectTermination(actor);
      }
    } catch {
      // Non-fatal
    }
  });
}
