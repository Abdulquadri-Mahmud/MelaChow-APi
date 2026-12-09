import { v2 as cloudinary } from "cloudinary";
import { Prisma } from "../../generated/prisma/index.js";
import prisma from "../../config/prisma.js";
import {
  allocateShoppingFloat,
  assignShoppingOrder,
  bulkCompleteShoppingOrders,
  completeShoppingOrder,
  createShoppingBranch,
  getAgentIdentity,
  listAgentProfiles,
  listAgentOrders,
  listOperationsOrders,
  listOperationsParcels,
  issueAgentPickupCode,
  issueMarketerPickupCode,
  listShoppingBranches,
  operationsJson,
  acceptAgentAssignment,
  assertReceiptUploadAllowed,
  batchClaimBranchOrders,
  listShoppingReceipts,
  sendPickupCodeToAssignedRider,
  updateOrderPickupConfig,
  updateShoppingItem,
  uploadShoppingReceipt,
  upsertAgentProfile,
} from "../../services/go/operations.service.js";
import { syncShoppingBranchPoint } from "../../services/postgres/geography.js";
import { listGoDeliveryIssues, resolveGoDeliveryIssue } from "../../services/go/deliveryIssue.service.js";
import { ensureGoPricingSchema } from "../../services/go/goSchemaEnsure.js";
import { ensureGoFulfillmentSchema, ensureGoProductVariantsColumn } from "../../services/go/goSchemaEnsure.js";
import { listGoDemandAlerts } from "../../services/go/demandTracking.service.js";
import { adminReconcileShoppingPayment } from "../../services/go/shopping.service.js";
import { adminReconcileParcelPayment } from "../../services/go/parcel.service.js";
import {
  bulkAssignProductsToSource,
  getGoFinanceSummary,
  listAllSourceLedger,
  listFulfillmentSources,
  listSourceLedger,
  initiateSourcePayout,
  saveFulfillmentSource,
  verifySourcePayout,
} from "../../services/go/fulfillmentSource.service.js";
import { triggerScheduledPayouts } from "../../jobs/scheduledPayout.job.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeUuid = (value) => (value && UUID_REGEX.test(String(value)) ? String(value) : null);
const fail = (res, error) => {
  const status = error.statusCode || 500;
  if (status >= 500) {
    console.error("[GoOperations] 500 error:", error);
  }
  return res.status(status).json({ success: false, message: error.message || "MelaChow Go operations request failed." });
};
const slugify = (value) => String(value || "").trim().toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 160);
const parseKobo = (value, label, optional = false) => {
  if ((value === null || value === undefined || value === "") && optional) return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) throw Object.assign(new Error(`${label} must be a whole number of kobo.`), { statusCode: 400 });
  return BigInt(text);
};

export const agentMe = async (req, res) => {
  try { return res.json({ success: true, ...await getAgentIdentity(req.admin) }); }
  catch (error) { return fail(res, error); }
};

export const agentOrders = async (req, res) => {
  try { return res.json({ success: true, orders: operationsJson(await listAgentOrders(req.admin, { status: req.query.status })) }); }
  catch (error) { return fail(res, error); }
};

export const acceptAssignment = async (req, res) => {
  try { return res.json({ success: true, order: operationsJson(await acceptAgentAssignment(req.admin, req.params.orderId)) }); }
  catch (error) { return fail(res, error); }
};

export const batchClaimOrders = async (req, res) => {
  try {
    const orderIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const result = await batchClaimBranchOrders(req.admin, orderIds);
    return res.json({ success: true, ...operationsJson(result) });
  } catch (error) { return fail(res, error); }
};

export const pickupCode = async (req, res) => {
  try { return res.json({ success: true, ...(await issueAgentPickupCode(req.admin, req.params.orderId)) }); }
  catch (error) { return fail(res, error); }
};

export const marketerPickupCode = async (req, res) => {
  try {
    const forceReissue = req.body?.forceReissue === true;
    return res.json({ success: true, ...(await issueMarketerPickupCode(req.admin, req.params.orderId, { forceReissue })) });
  } catch (error) { return fail(res, error); }
};

export const sendPickupCodeToRider = async (req, res) => {
  try { return res.json({ success: true, ...(await sendPickupCodeToAssignedRider(req.admin, req.params.orderId)) }); }
  catch (error) { return fail(res, error); }
};

export const bulkCompleteOrders = async (req, res) => {
  try {
    const orderIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const result = await bulkCompleteShoppingOrders(req.admin, orderIds);
    for (const order of result.completed || []) {
      import("../../services/go/samkaGoDelivery.service.js")
        .then(async ({ queueGoSamkaDelivery, dispatchGoSamkaDelivery }) => {
          const queued = await queueGoSamkaDelivery("SHOP", order.id);
          if (queued?.id) await dispatchGoSamkaDelivery(queued.id);
        })
        .catch(() => null);
    }
    return res.json({ success: true, ...operationsJson(result) });
  } catch (error) { return fail(res, error); }
};

export const updateItem = async (req, res) => {
  try { return res.json({ success: true, ...operationsJson(await updateShoppingItem(req.admin, req.params.orderId, req.params.itemId, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const completeOrder = async (req, res) => {
  try {
    const order = await completeShoppingOrder(req.admin, req.params.orderId);
    import("../../services/go/samkaGoDelivery.service.js")
      .then(async ({ queueGoSamkaDelivery, dispatchGoSamkaDelivery }) => {
        const queued = await queueGoSamkaDelivery("SHOP", order.id);
        if (queued?.id) await dispatchGoSamkaDelivery(queued.id);
      })
      .catch(() => null);
    return res.json({ success: true, order: operationsJson(order) });
  } catch (error) { return fail(res, error); }
};

export const uploadReceipt = async (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({ success: false, message: "Choose a receipt image to upload." });
    const purchaseAmountKobo = Number(req.body.purchaseAmountKobo);
    if (!Number.isSafeInteger(purchaseAmountKobo) || purchaseAmountKobo < 0) return res.status(400).json({ success: false, message: "Enter the receipt amount in kobo." });
    await assertReceiptUploadAllowed(req.admin, req.params.orderId);
    const upload = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ folder: "melachow/go/receipts", resource_type: "image", type: "authenticated", allowed_formats: ["jpg", "jpeg", "png", "webp"], transformation: [{ width: 1800, height: 1800, crop: "limit", quality: "auto:good" }] }, (error, result) => error ? reject(error) : resolve(result));
      stream.end(req.file.buffer);
    });
    const receipt = await uploadShoppingReceipt(req.admin, req.params.orderId, { publicId: upload.public_id, reference: req.body.reference || "", purchaseAmountKobo });
    return res.status(201).json({ success: true, receipt: operationsJson({ id: receipt.id, purchaseAmount: receipt.purchaseAmount, receiptReference: receipt.receiptReference, uploadedAt: receipt.uploadedAt }) });
  } catch (error) { return fail(res, error); }
};

export const orderReceipts = async (req, res) => {
  try {
    const rows = await listShoppingReceipts(req.params.orderId);
    const receipts = rows.map((row) => ({ id: row.id, purchaseAmount: row.purchaseAmount, receiptReference: row.receiptReference, uploadedAt: row.uploadedAt, agent: row.agent, url: cloudinary.utils.private_download_url(row.receiptImage, "jpg", { expires_at: Math.floor(Date.now() / 1000) + 300, resource_type: "image", type: "authenticated" }) }));
    return res.json({ success: true, receipts: operationsJson(receipts) });
  } catch (error) { return fail(res, error); }
};

export const operationsOrders = async (req, res) => {
  try { return res.json({ success: true, orders: operationsJson(await listOperationsOrders({ status: req.query.status, branchId: req.query.branchId })) }); }
  catch (error) { return fail(res, error); }
};

export const operationsParcels = async (req, res) => {
  try { return res.json({ success: true, parcels: operationsJson(await listOperationsParcels({ status: req.query.status })) }); }
  catch (error) { return fail(res, error); }
};

export const deliveryIssues = async (req, res) => {
  try { return res.json({ success: true, issues: operationsJson(await listGoDeliveryIssues(req.admin)) }); }
  catch (error) { return fail(res, error); }
};

export const resolveDeliveryIssue = async (req, res) => {
  try { return res.json({ success: true, issue: operationsJson(await resolveGoDeliveryIssue(req.admin, req.params.service, req.params.orderId, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const assignOrder = async (req, res) => {
  try { return res.json({ success: true, ...operationsJson(await assignShoppingOrder(req.admin, req.params.orderId, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const allocateFloat = async (req, res) => {
  try { return res.status(201).json({ success: true, allocation: operationsJson(await allocateShoppingFloat(req.admin, req.params.orderId, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const branches = async (_req, res) => {
  try { return res.json({ success: true, branches: operationsJson(await listShoppingBranches()) }); }
  catch (error) { return fail(res, error); }
};

export const createBranch = async (req, res) => {
  try { return res.status(201).json({ success: true, branch: operationsJson(await createShoppingBranch(req.admin, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const updateBranch = async (req, res) => {
  try {
    const current = await prisma.shoppingBranch.findUnique({ where: { id: req.params.branchId } });
    if (!current) return res.status(404).json({ success: false, message: "Branch not found." });
    const body = req.body || {};
    const latitude = Number(body.latitude ?? current.latitude);
    const longitude = Number(body.longitude ?? current.longitude);
    const capacity = Number(body.capacity ?? current.capacity);
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || !Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isInteger(capacity) || capacity < 1 || capacity > 10000) return res.status(400).json({ success: false, message: "Branch coordinates or capacity are invalid." });
    const radiusKm = Number(body.coverage?.radiusKm ?? current.coverage?.radiusKm ?? 15);
    if (!Number.isFinite(radiusKm) || radiusKm < 0.1 || radiusKm > 100) return res.status(400).json({ success: false, message: "Branch coverage radius must be between 0.1 and 100 km." });
    const branch = await prisma.shoppingBranch.update({ where: { id: current.id }, data: { name: String(body.name ?? current.name).trim().slice(0, 160), address: String(body.address ?? current.address).trim().slice(0, 500), latitude, longitude, capacity, coverage: { radiusKm }, operationalStatus: body.operationalStatus === "inactive" ? "inactive" : "active" } });
    const postgisSynced = await syncShoppingBranchPoint(branch).catch(() => false);
    await prisma.goAuditEvent.create({ data: { actorId: req.postgresAdminId || null, actorRole: req.admin.role, action: "shopping.branch.updated", entityType: "ShoppingBranch", entityId: branch.id, details: { operationalStatus: branch.operationalStatus, postgisSynced } } });
    return res.json({ success: true, branch: operationsJson(branch) });
  } catch (error) { return fail(res, error); }
};

const ALLOWED_STORE_CATEGORIES = new Set([
  "local_market",
  "groceries",
  "supermarket",
  "pharmacy",
  "gadgets",
  "warehouse",
  "other",
]);

const normalizeStoreCategory = (val) => {
  const s = String(val || "local_market").trim().toLowerCase();
  return ALLOWED_STORE_CATEGORIES.has(s) ? s : "local_market";
};

export const categories = async (_req, res) => {
  try {
    await ensureGoFulfillmentSchema();
    const rows = await prisma.shoppingCategory.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: { _count: { select: { products: true } } },
    });
    return res.json({ success: true, categories: rows });
  }
  catch (error) { return fail(res, error); }
};

export const saveCategory = async (req, res) => {
  try {
    await ensureGoFulfillmentSchema();
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const slug = slugify(body.slug || name);
    if (name.length < 2 || name.length > 120 || !slug) return res.status(400).json({ success: false, message: "Category name is invalid." });
    const data = {
      name,
      slug,
      description: String(body.description || "").slice(0, 1000),
      image: String(body.image || "").slice(0, 2000),
      storeCategory: normalizeStoreCategory(body.storeCategory),
      parentCategoryId: body.parentCategoryId || null,
      isActive: body.isActive !== false,
      sortOrder: Number.isInteger(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
    };
    const category = req.params.categoryId
      ? await prisma.shoppingCategory.update({ where: { id: req.params.categoryId }, data })
      : await prisma.shoppingCategory.create({ data });
    return res.status(req.params.categoryId ? 200 : 201).json({ success: true, category });
  } catch (error) { return fail(res, error); }
};

export const products = async (req, res) => {
  try {
    await ensureGoFulfillmentSchema();
    const rows = await prisma.shoppingProduct.findMany({
      include: {
        category: { select: { id: true, name: true, storeCategory: true } },
        branchProducts: {
          include: {
            branch: { select: { id: true, name: true } },
            fulfillmentSource: {
              select: {
                id: true,
                name: true,
                sourceType: true,
                storeCategory: true,
                parentSourceId: true,
                phone: true,
                whatsappPhone: true,
                address: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 250,
    });
    return res.json({ success: true, products: operationsJson(rows) });
  } catch (error) { return fail(res, error); }
};

const sanitizeProductVariants = (rawVariants) => {
  if (!Array.isArray(rawVariants)) return [];
  const seenIds = new Set();
  return rawVariants
    .slice(0, 20)
    .map((v, idx) => {
      const label = String(v?.label || v?.name || "").trim().slice(0, 60);
      if (!label) return null;
      const rawPrice = v?.priceKobo != null
        ? String(v.priceKobo)
        : v?.priceNaira != null && Number.isFinite(Number(v.priceNaira))
          ? String(Math.round(Number(v.priceNaira) * 100))
          : null;
      if (!rawPrice || !/^\d+$/.test(rawPrice) || BigInt(rawPrice) <= 0n) return null;
      let id = String(v?.id || `var_${idx + 1}_${slugify(label) || Date.now()}`).trim().slice(0, 64);
      while (seenIds.has(id)) id = `${id}_${idx + 1}`;
      seenIds.add(id);
      return {
        id,
        label,
        priceKobo: rawPrice,
        isAvailable: v?.isAvailable !== false,
      };
    })
    .filter(Boolean);
};

const resolveProductImages = async (rawImages, fallbackSingleImage = "") => {
  const candidates = [];
  if (Array.isArray(rawImages)) {
    for (const entry of rawImages) {
      const s = String(entry || "").trim();
      if (s) candidates.push(s);
    }
  }
  const single = String(fallbackSingleImage || "").trim();
  if (candidates.length === 0 && single) {
    candidates.push(single);
  }
  const uniqueRaw = [...new Set(candidates)].slice(0, 8);
  const uploaded = await Promise.all(
    uniqueRaw.map(async (item) => {
      if (item.startsWith("data:image/")) {
        try {
          const res = await cloudinary.uploader.upload(item, {
            folder: "melachow/go/products",
            resource_type: "image",
            transformation: [{ width: 1200, height: 1200, crop: "limit", quality: "auto:good" }],
          });
          if (res?.secure_url) return res.secure_url;
        } catch (err) {
          console.warn("[GoCatalogue] Cloudinary product image upload failed:", err?.message);
        }
        return item.slice(0, 400000);
      }
      if (/^https?:\/\//i.test(item) || item.startsWith("/")) {
        return item.slice(0, 2000);
      }
      return null;
    })
  );
  return [...new Set(uploaded.filter(Boolean))];
};

export const saveProduct = async (req, res) => {
  try {
    await ensureGoFulfillmentSchema();
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const slug = slugify(body.slug || name);
    const variants = sanitizeProductVariants(body.variants);
    const unit = String(body.unit ?? (variants[0]?.label || "")).trim();
    if (name.length < 2 || name.length > 160 || !slug || !body.categoryId || !unit || unit.length > 40) {
      return res.status(400).json({ success: false, message: "Product details are invalid. Name, category, and unit are required." });
    }
    const resolvedImages = await resolveProductImages(body.images, body.image);
    const data = {
      name,
      slug,
      description: String(body.description || "").slice(0, 2000),
      image: resolvedImages[0] || "",
      images: resolvedImages,
      categoryId: String(body.categoryId),
      unit,
      brand: String(body.brand || "").slice(0, 120) || null,
      variants,
      isActive: body.isActive !== false,
    };

    const product = req.params.productId
      ? await prisma.shoppingProduct.update({ where: { id: req.params.productId }, data })
      : await prisma.shoppingProduct.create({ data });

    // Optional inline branch pricing when creating/editing a product
    const availableVariantPrices = variants
      .filter((v) => v.isAvailable !== false)
      .map((v) => BigInt(v.priceKobo));
    const fallbackVariantMinKobo = availableVariantPrices.length > 0
      ? availableVariantPrices.reduce((min, cur) => (cur < min ? cur : min))
      : null;

    let inlinePriceKobo = null;
    if (body.priceKobo != null && String(body.priceKobo).trim() !== "") {
      inlinePriceKobo = parseKobo(body.priceKobo, "Product price");
    } else if (body.priceNaira != null && String(body.priceNaira).trim() !== "") {
      const nairaVal = Number(body.priceNaira);
      if (!Number.isFinite(nairaVal) || nairaVal < 0) {
        return res.status(400).json({ success: false, message: "Product price must be a valid amount in Naira." });
      }
      inlinePriceKobo = BigInt(Math.round(nairaVal * 100));
    } else if (fallbackVariantMinKobo !== null) {
      inlinePriceKobo = fallbackVariantMinKobo;
    }

    const fulfillmentSourceId = safeUuid(body.fulfillmentSourceId);
    let resolvedSourceBranchId = null;
    if (fulfillmentSourceId) {
      const src = await prisma.goFulfillmentSource.findUnique({
        where: { id: fulfillmentSourceId },
        select: { id: true, branchId: true },
      });
      if (!src) {
        return res.status(400).json({ success: false, message: "Selected seller or store was not found." });
      }
      resolvedSourceBranchId = src.branchId;
    }

    const applyToAllBranches = body.applyToAllBranches === true || body.branchId === "__all__";
    const targetBranchIds = [];
    if (applyToAllBranches) {
      const activeBranches = await prisma.shoppingBranch.findMany({
        where: { operationalStatus: "active" },
        select: { id: true },
      });
      targetBranchIds.push(...activeBranches.map((b) => b.id));
    } else if (Array.isArray(body.branchIds) && body.branchIds.length > 0) {
      targetBranchIds.push(...body.branchIds.map(String).filter(Boolean));
    } else if (body.branchId && String(body.branchId).trim()) {
      targetBranchIds.push(String(body.branchId).trim());
    } else if (resolvedSourceBranchId) {
      targetBranchIds.push(resolvedSourceBranchId);
    }

    if (inlinePriceKobo !== null && targetBranchIds.length > 0) {
      const availabilityStatus = ["available", "limited", "unavailable"].includes(String(body.availabilityStatus || "available"))
        ? String(body.availabilityStatus || "available")
        : "available";
      await Promise.all(
        [...new Set(targetBranchIds)].map((branchId) => {
          const sourceForBranch =
            fulfillmentSourceId && (!resolvedSourceBranchId || resolvedSourceBranchId === branchId)
              ? fulfillmentSourceId
              : body.fulfillmentSourceId === null || body.fulfillmentSourceId === ""
                ? null
                : undefined;
          return prisma.branchProduct.upsert({
            where: { branchId_productId: { branchId, productId: product.id } },
            create: {
              branchId,
              productId: product.id,
              price: inlinePriceKobo,
              availabilityStatus,
              ...(sourceForBranch ? { fulfillmentSourceId: sourceForBranch } : {}),
            },
            update: {
              price: inlinePriceKobo,
              availabilityStatus,
              ...(sourceForBranch !== undefined ? { fulfillmentSourceId: sourceForBranch } : {}),
            },
          });
        })
      );
    }

    const hydrated = await prisma.shoppingProduct.findUnique({
      where: { id: product.id },
      include: {
        category: { select: { id: true, name: true, storeCategory: true } },
        branchProducts: {
          include: {
            branch: { select: { id: true, name: true } },
            fulfillmentSource: { select: { id: true, name: true, sourceType: true, storeCategory: true, parentSourceId: true } },
          },
        },
      },
    });

    return res.status(req.params.productId ? 200 : 201).json({ success: true, product: operationsJson(hydrated || product) });
  } catch (error) { return fail(res, error); }
};

export const saveBranchProduct = async (req, res) => {
  try {
    await ensureGoFulfillmentSchema();
    const { branchId, productId } = req.params;
    const price = parseKobo(req.body?.priceKobo, "Product price");
    const availabilityStatus = String(req.body?.availabilityStatus || "available");
    if (!new Set(["available", "limited", "unavailable"]).has(availabilityStatus)) return res.status(400).json({ success: false, message: "Availability status is invalid." });
    const hasSourceField = Object.prototype.hasOwnProperty.call(req.body || {}, "fulfillmentSourceId");
    const fulfillmentSourceId = hasSourceField ? safeUuid(req.body?.fulfillmentSourceId) : undefined;
    const row = await prisma.branchProduct.upsert({
      where: { branchId_productId: { branchId, productId } },
      create: { branchId, productId, price, availabilityStatus, availabilityNotes: String(req.body?.availabilityNotes || "").slice(0, 500) || null, ...(fulfillmentSourceId !== undefined ? { fulfillmentSourceId } : {}) },
      update: { price, availabilityStatus, availabilityNotes: String(req.body?.availabilityNotes || "").slice(0, 500) || null, ...(fulfillmentSourceId !== undefined ? { fulfillmentSourceId } : {}) },
      include: { fulfillmentSource: { select: { id: true, name: true, sourceType: true } } },
    });
    await prisma.goAuditEvent.create({ data: { actorId: req.postgresAdminId || null, actorRole: req.admin.role, action: "shopping.branch_product.updated", entityType: "BranchProduct", entityId: row.id, details: { branchId, productId, priceKobo: String(price), availabilityStatus, fulfillmentSourceId: row.fulfillmentSourceId || null } } });
    return res.json({ success: true, branchProduct: operationsJson(row) });
  } catch (error) { return fail(res, error); }
};

export const agents = async (_req, res) => {
  try { return res.json({ success: true, agents: operationsJson(await listAgentProfiles()) }); }
  catch (error) { return fail(res, error); }
};

export const saveAgent = async (req, res) => {
  try { return res.json({ success: true, agent: operationsJson(await upsertAgentProfile(req.admin, req.body || {})) }); }
  catch (error) { return fail(res, error); }
};

export const getPricingPolicies = async (_req, res) => {
  try {
    await ensureGoPricingSchema();
    return res.json({ success: true, policies: operationsJson(await prisma.goPricingPolicy.findMany({ orderBy: { service: "asc" } })) });
  }
  catch (error) { return fail(res, error); }
};

export const savePricingPolicy = async (req, res) => {
  try {
    await ensureGoPricingSchema();
    const service = String(req.params.service || "").toUpperCase();
    if (!new Set(["SHOP", "SEND"]).has(service)) return res.status(400).json({ success: false, message: "Pricing service must be SHOP or SEND." });
    const body = req.body || {};
    const optional = (key) => parseKobo(body[key], key, true);
    const rawWeight = body.maximumWeightGrams;
    const maximumWeightGrams = rawWeight == null || rawWeight === "" ? null : Number(rawWeight);
    if (maximumWeightGrams !== null && (!Number.isInteger(maximumWeightGrams) || maximumWeightGrams < 1 || maximumWeightGrams > 100000)) {
      return res.status(400).json({ success: false, message: "Maximum parcel weight is invalid." });
    }
    const rawIncludedDist = body.includedDistanceMeters;
    const includedDistanceMeters = rawIncludedDist == null || rawIncludedDist === "" ? null : Number(rawIncludedDist);
    if (includedDistanceMeters !== null && (!Number.isInteger(includedDistanceMeters) || includedDistanceMeters < 0 || includedDistanceMeters > 1000000)) {
      return res.status(400).json({ success: false, message: "Included distance is invalid." });
    }

    const actorUuid = safeUuid(req.postgresAdminId || req.admin?.id);
    let scheduleData = {};
    if (service === "SEND") {
      const hhmm = /^([01]\d|2[0-3]):([0-5]\d)$/;
      const enforceOperatingHours = body.enforceOperatingHours !== false;
      const openTime = String(body.openTime || "08:00").trim();
      const closeTime = String(body.closeTime || "19:00").trim();
      if (!hhmm.test(openTime) || !hhmm.test(closeTime)) {
        return res.status(400).json({ success: false, message: "Open and close times must use valid HH:mm format (e.g. 08:00 and 19:00)." });
      }
      if (enforceOperatingHours && openTime === closeTime) {
        return res.status(400).json({ success: false, message: "Open time and close time cannot be the same when schedule hours are enabled." });
      }
      const scheduleType = body.scheduleType === "weekly" ? "weekly" : "daily";
      const rawDays = Array.isArray(body.openDays) ? body.openDays : [0, 1, 2, 3, 4, 5, 6];
      const openDays = [...new Set(rawDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
      if (scheduleType === "weekly" && openDays.length === 0) {
        return res.status(400).json({ success: false, message: "Select at least one open day for weekly parcel delivery hours." });
      }
      scheduleData = {
        enforceOperatingHours,
        openTime,
        closeTime,
        scheduleType,
        openDays: openDays.length > 0 ? openDays : [0, 1, 2, 3, 4, 5, 6],
        isManuallyClosed: body.isManuallyClosed === true,
      };
    }

    const baseData = {
      isEnabled: body.isEnabled === true,
      baseFee: optional("baseFeeKobo"),
      includedDistanceMeters,
      perKilometerFee: optional("perKilometerFeeKobo"),
      minimumFee: optional("minimumFeeKobo"),
      maximumFee: optional("maximumFeeKobo"),
      serviceFee: optional("serviceFeeKobo"),
      maximumWeightGrams,
      maximumDimensions: body.maximumDimensions == null ? Prisma.DbNull : body.maximumDimensions,
      prohibitedItems: Array.isArray(body.prohibitedItems) ? body.prohibitedItems.slice(0, 100).map(String) : [],
      restrictedItems: Array.isArray(body.restrictedItems) ? body.restrictedItems.slice(0, 100).map(String) : [],
      restrictionsPolicyVersion: String(body.restrictionsPolicyVersion || "1").slice(0, 40),
      ...scheduleData,
      updatedBy: actorUuid,
    };

    if (baseData.maximumFee !== null && baseData.minimumFee !== null && baseData.maximumFee < baseData.minimumFee) {
      return res.status(400).json({ success: false, message: "Maximum fee cannot be lower than minimum fee." });
    }
    if (baseData.isEnabled && [baseData.baseFee, baseData.includedDistanceMeters, baseData.perKilometerFee, baseData.minimumFee, baseData.maximumFee, baseData.serviceFee].some((value) => value === null)) {
      return res.status(400).json({ success: false, message: "Complete every required fee before enabling this pricing policy." });
    }

    const policy = await prisma.goPricingPolicy.upsert({
      where: { service },
      create: { service, ...baseData },
      update: baseData,
    });
    await prisma.goAuditEvent.create({
      data: {
        actorId: actorUuid,
        actorRole: String(req.admin?.role || "admin"),
        action: "go.pricing_policy.updated",
        entityType: "GoPricingPolicy",
        entityId: policy.id,
        details: { service, isEnabled: policy.isEnabled, restrictionsPolicyVersion: policy.restrictionsPolicyVersion },
      },
    }).catch((auditErr) => console.warn("[GoOperations] Pricing audit log skipped:", auditErr?.message));

    return res.json({ success: true, policy: operationsJson(policy) });
  } catch (error) { return fail(res, error); }
};

export const demandAlerts = async (req, res) => {
  try {
    const data = await listGoDemandAlerts({
      reason: req.query?.reason ? String(req.query.reason) : "ALL",
      limit: req.query?.limit ? Number(req.query.limit) : 100,
    });
    return res.json({ success: true, ...data });
  } catch (error) { return fail(res, error); }
};

export const verifyOrderPayment = async (req, res) => {
  try {
    const service = String(req.body?.service || req.query?.service || "shop").toLowerCase();
    const result =
      service === "send"
        ? await adminReconcileParcelPayment(req.params.orderId)
        : await adminReconcileShoppingPayment(req.params.orderId);
    return res.json({ success: true, ...operationsJson(result) });
  } catch (error) { return fail(res, error); }
};

export const fulfillmentSources = async (req, res) => {
  try {
    const sources = await listFulfillmentSources({
      branchId: req.query?.branchId || null,
      sourceType: req.query?.sourceType || null,
      includeInactive: req.query?.includeInactive !== "false",
    });
    return res.json({ success: true, sources: operationsJson(sources) });
  } catch (error) { return fail(res, error); }
};

export const saveFulfillmentSourceHandler = async (req, res) => {
  try {
    const saved = await saveFulfillmentSource(req.admin, req.params.sourceId || null, req.body || {});
    return res.status(req.params.sourceId ? 200 : 201).json({ success: true, source: operationsJson(saved) });
  } catch (error) { return fail(res, error); }
};

export const bulkAssignSourceProducts = async (req, res) => {
  try {
    const result = await bulkAssignProductsToSource(req.admin, req.body || {});
    return res.json({ success: true, ...operationsJson(result) });
  } catch (error) { return fail(res, error); }
};

export const fulfillmentSourceLedger = async (req, res) => {
  try {
    const data = await listSourceLedger(req.params.sourceId, req.query?.limit);
    return res.json({ success: true, ...operationsJson(data) });
  } catch (error) { return fail(res, error); }
};

export const goSourceLedger = async (req, res) => {
  try {
    const data = await listAllSourceLedger(req.query || {});
    return res.json({ success: true, ...operationsJson(data) });
  } catch (error) { return fail(res, error); }
};

export const initiateFulfillmentSourcePayout = async (req, res) => {
  try {
    const data = await initiateSourcePayout(req.admin, req.params.sourceId, req.body || {});
    return res.json({ success: true, ...operationsJson(data) });
  } catch (error) { return fail(res, error); }
};

export const verifyFulfillmentSourcePayout = async (req, res) => {
  try {
    const data = await verifySourcePayout(req.params.sourceId, req.params.entryId);
    return res.json({ success: true, ...operationsJson(data) });
  } catch (error) { return fail(res, error); }
};

export const updateOrderPickupSource = async (req, res) => {
  try {
    const order = await updateOrderPickupConfig(req.admin, req.params.orderId, req.body || {});
    return res.json({ success: true, order: operationsJson(order) });
  } catch (error) { return fail(res, error); }
};

export const goFinanceSummary = async (req, res) => {
  try {
    const data = await getGoFinanceSummary({
      branchId: req.query?.branchId || null,
      days: req.query?.days ? Number(req.query.days) : 90,
    });
    return res.json({ success: true, ...operationsJson(data) });
  } catch (error) { return fail(res, error); }
};

export const runMarketerPayoutSweep = async (req, res) => {
  try {
    const result = await triggerScheduledPayouts("marketer", {
      triggeredByAdminId: safeUuid(req.postgresAdminId || req.admin?.id),
      triggerSource: "manual",
    });
    return res.json({
      success: true,
      message: result?.marketerCount
        ? `Queued T+1 auto-payout for ${result.marketerCount} partnered marketer(s).`
        : "No eligible partnered marketers with available balance and verified bank details right now.",
      ...(result || {}),
    });
  } catch (error) { return fail(res, error); }
};
