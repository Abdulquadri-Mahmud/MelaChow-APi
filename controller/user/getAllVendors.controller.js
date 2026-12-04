import Vendor from "../../model/vendor/vendor.model.js";
import prisma from "../../config/prisma.js";
import { usePostgresReads } from "../../services/postgres/compat.js";
import { getGlobalDeliveryConfig } from "../../services/deliveryPricing.service.js";

/**
 * @desc    Get all active vendors
 * @route   GET /api/user/vendors
 * @access  Public
 */
export const getAllVendors = async (req, res) => {
    try {
        if (usePostgresReads()) {
            const now = new Date();
            const [vendors, globalConfig] = await Promise.all([
                prisma.vendor.findMany({
                    where: {
                        active: true,
                        suspended: false,
                        isApproved: true,
                        isLive: true,
                        deletedAt: null,
                    },
                    include: {
                        city: true,
                        state: true,
                        vendorDeliveryPromos: {
                            where: {
                                isActive: true,
                                OR: [{ startsAt: null }, { startsAt: { lte: now } }],
                                AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
                            },
                            orderBy: { createdAt: "desc" },
                        },
                    },
                    orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
                }),
                getGlobalDeliveryConfig(),
            ]);

            const fallbackFeeNaira = Number(globalConfig.fallbackFlatFeeNaira || 400);
            const vendorsWithFee = vendors.map((vendor) => {
                const promo = vendor.vendorDeliveryPromos.find((row) => row.maxOrders == null || row.usedOrders < row.maxOrders) || null;
                const address = vendor.address && typeof vendor.address === "object" ? vendor.address : {};
                return {
                    _id: vendor.legacyMongoId || vendor.id,
                    storeName: vendor.storeName,
                    storeSlug: vendor.storeSlug,
                    storeDescription: vendor.storeDescription,
                    logo: vendor.logo,
                    address: {
                        ...address,
                        city: vendor.city?.name || vendor.requestedCity || address.city || "",
                        state: vendor.state?.name || vendor.requestedState || address.state || "",
                    },
                    fullAddress: address.street || address.addressLine || "",
                    rating: vendor.rating,
                    ratingCount: vendor.ratingCount,
                    cuisineTypes: vendor.cuisineTypes,
                    openingHours: vendor.openingHours,
                    deliveryRadiusKm: vendor.deliveryRadiusKm,
                    acceptsDelivery: vendor.acceptsDelivery,
                    deliveryFee: promo
                        ? 0
                        : Math.round(Number(vendor.platformDeliveryFeeOverride ?? fallbackFeeNaira * 100) / 100),
                    hasActiveDeliveryPromo: Boolean(promo),
                    locationStatus: vendor.locationStatus,
                    createdAt: vendor.createdAt,
                };
            });

            return res.json({
                success: true,
                count: vendorsWithFee.length,
                vendors: vendorsWithFee,
            });
        }
        // 1. Fetch Active Vendors
        // We select public fields only for privacy/security
        // 1. Fetch Active Vendors
        // Removed kyc.verifiedAt check to allow unverified vendors (for dev/testing)
        const filter = {
            active: true,
            suspended: false,
            isApproved: true,
            isLive: true,
        };

        console.log("🔍 Fetching vendors with filters:", filter);

        const vendors = await Vendor.find(filter)
            .populate("cityId", "name platformDeliveryFee")
            .select("storeName storeSlug storeDescription logo address fullAddress rating ratingCount cuisineTypes openingHours deliveryRadiusKm acceptsDelivery platformDeliveryFeeOverride")
            .sort({ rating: -1, createdAt: -1 })
            .lean();

        // 2. Resolve precise delivery fee for each vendor
        const vendorsWithFee = vendors.map(v => {
            let deliveryFee = 0;
            if (v.platformDeliveryFeeOverride != null && v.platformDeliveryFeeOverride > 0) {
                deliveryFee = v.platformDeliveryFeeOverride;
            } else {
                deliveryFee = v.cityId?.platformDeliveryFee || 0;
            }
            return {
                ...v,
                deliveryFee
            };
        });

        // 3. Format Response
        return res.json({
            success: true,
            count: vendorsWithFee.length,
            vendors: vendorsWithFee,
        });
    } catch (error) {
        console.error("GetAllVendors Error:", error);
        return res.status(500).json({
            success: false,
            message: "Server Error",
        });
    }
};
