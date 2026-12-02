import cloudinary from "../../config/cloudinary.js";
import { samkaLogisticsAdmin } from "../../services/logistics/samkaLogisticsAdmin.service.js";
import { syncAllVendorsToSamka } from "../../services/logistics/samkaBusinessSync.service.js";
import { backfillSamkaFleetSettlements } from "../../services/logistics/samkaLogistics.service.js";

const adminId = (req) => req.postgresAdminId || req.admin?.id || req.admin?._id;
const sourceAdminId = (req) => {
  const id = adminId(req);
  // Samka Logistics records source-admin actions against a GUID. In Mongo mode,
  // the fallback _id is a Mongo ObjectId and cannot be used for that audit trail.
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    const error = new Error("A PostgreSQL MelaChow admin UUID is required for Samka rider actions.");
    error.status = 503;
    throw error;
  }
  return id;
};
const respond = (handler) => async (req, res) => {
  try { return res.json({ success: true, data: await handler(req) }); }
  catch (error) {
    // An upstream Samka 401 is an integration credential/identity failure, not
    // a rejected MelaChow session. Never forward it as a browser-facing 401.
    const upstreamUnauthorized = error.status === 401;
    const status = upstreamUnauthorized ? 502 : (error.status || error.statusCode || 502);
    return res.status(status).json({
      success: false,
      ...(upstreamUnauthorized ? { code: "SAMKA_UPSTREAM_UNAUTHORIZED", upstreamStatus: 401 } : {}),
      message: upstreamUnauthorized
        ? "Samka Logistics rejected this admin action. Check the source-admin key and PostgreSQL admin UUID configuration."
        : error.message,
    });
  }
};

export const getBanks = respond(() => samkaLogisticsAdmin.getBanks());
export const resolveBankAccount = respond((req) => samkaLogisticsAdmin.resolveBankAccount(req.body));
export const verifyRiderEmail = respond((req) => samkaLogisticsAdmin.verifyRiderEmail(req.body));
export const resendRiderVerification = respond((req) => samkaLogisticsAdmin.resendRiderVerification(req.body));
export const uploadFleetDocument = async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: "Please attach an image (JPEG, PNG, WebP) or PDF file." });
    }
    const cfg = cloudinary.config();
    if (!cfg?.cloud_name || !cfg?.api_key || !cfg?.api_secret) {
      return res.status(503).json({
        success: false,
        message: "Cloudinary is not configured on the API server (missing CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, or CLOUDINARY_API_SECRET).",
      });
    }
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: "melachow/fleet/rider-documents",
          resource_type: "auto",
        },
        (error, uploaded) => {
          if (error) return reject(error);
          return resolve(uploaded);
        }
      );
      stream.end(req.file.buffer);
    });
    return res.status(200).json({
      success: true,
      data: {
        url: result.secure_url,
        publicId: result.public_id,
        format: result.format,
        bytes: result.bytes,
      },
    });
  } catch (error) {
    const detail =
      error?.message ||
      error?.error?.message ||
      (typeof error === "string" ? error : "") ||
      "Document upload failed.";
    console.error("[samka-fleet-upload] Cloudinary upload failed:", error);
    return res.status(500).json({ success: false, message: detail });
  }
};
export const listRiders = respond((req) => samkaLogisticsAdmin.listRiders(adminId(req), req.query));
export const createRider = respond((req) => samkaLogisticsAdmin.createRider(sourceAdminId(req), req.body));
export const getFleetRevenue = respond((req) => samkaLogisticsAdmin.getFleetRevenue(adminId(req), req.query));
export const syncBusinesses = respond((req) => {
  sourceAdminId(req);
  return syncAllVendorsToSamka();
});
export const backfillSettlements = respond(() => backfillSamkaFleetSettlements());
export const getRider = respond((req) => samkaLogisticsAdmin.getRider(adminId(req), req.params.riderId));
export const getRiderDeliveries = respond((req) => samkaLogisticsAdmin.getRiderDeliveries(adminId(req), req.params.riderId, req.query));
export const getRiderWallet = respond((req) => samkaLogisticsAdmin.getRiderWallet(adminId(req), req.params.riderId));
export const getRiderLedger = respond((req) => samkaLogisticsAdmin.getRiderLedger(adminId(req), req.params.riderId, req.query));
export const getRiderWithdrawals = respond((req) => samkaLogisticsAdmin.getRiderWithdrawals(adminId(req), req.params.riderId, req.query));
export const approveRider = respond((req) => samkaLogisticsAdmin.approveRider(sourceAdminId(req), req.params.riderId));
export const rejectRider = respond((req) => samkaLogisticsAdmin.rejectRider(sourceAdminId(req), req.params.riderId, req.body.reason));
export const suspendRider = respond((req) => samkaLogisticsAdmin.suspendRider(sourceAdminId(req), req.params.riderId, req.body.reason));
export const getDelivery = respond((req) => samkaLogisticsAdmin.getDelivery(adminId(req), req.params.deliveryId));
export const cancelDelivery = respond((req) => samkaLogisticsAdmin.cancelDelivery(sourceAdminId(req), req.params.deliveryId, req.body.reason));
export const reassignDelivery = respond((req) => samkaLogisticsAdmin.reassignDelivery(sourceAdminId(req), req.params.deliveryId, req.body.riderId, req.body.reason));
