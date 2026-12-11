import prisma from "../../config/prisma.js";
import { Prisma } from "../../generated/prisma/index.js";

let postgisAvailable;
export const hasPostgis = async () => {
  if (postgisAvailable !== undefined) return postgisAvailable;
  const rows = await prisma.$queryRawUnsafe("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') AS installed");
  postgisAvailable = Boolean(rows[0]?.installed);
  return postgisAvailable;
};

export const syncUserAddressPoint = async ({ id, latitude, longitude }) => {
  if (!(await hasPostgis())) return false;
  await prisma.$executeRaw`UPDATE "user_addresses" SET "location" = ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography WHERE "id" = ${id}::uuid`;
  return true;
};

export const syncVendorPickupPoint = async ({ id, latitude, longitude }) => {
  if (!(await hasPostgis())) return false;
  await prisma.$executeRaw`UPDATE "vendors" SET "pickup_location" = ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography WHERE "id" = ${id}::uuid`;
  return true;
};

export const syncShoppingBranchPoint = async ({ id, latitude, longitude }) => {
  if (!(await hasPostgis())) return false;
  await prisma.$executeRaw`UPDATE "shopping_branches" SET "location" = ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography WHERE "id" = ${id}::uuid`;
  return true;
};

const haversineMeters = (origin, destination) => {
  const lat1 = Number(origin?.latitude);
  const lon1 = Number(origin?.longitude);
  const lat2 = Number(destination?.latitude);
  const lon2 = Number(destination?.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

export const getPostgisBranchDistancesFromAddress = async ({ addressId, branchIds }) => {
  const result = new Map();
  if (!addressId || !branchIds?.length) return result;
  if (await hasPostgis()) {
    const rows = await prisma.$queryRaw(Prisma.sql`
      SELECT b."id"::text AS "branchId",
             ROUND(ST_Distance(b."location", a."location"))::int AS "distanceMeters"
      FROM "shopping_branches" b
      CROSS JOIN "user_addresses" a
      WHERE a."id" = ${addressId}::uuid
        AND b."id"::text IN (${Prisma.join(branchIds.map(String))})
        AND b."location" IS NOT NULL
        AND a."location" IS NOT NULL
    `);
    for (const row of rows) {
      if (row.distanceMeters != null && Number.isFinite(Number(row.distanceMeters))) {
        result.set(String(row.branchId), Number(row.distanceMeters));
      }
    }
  }
  const missingIds = branchIds.map(String).filter((id) => !result.has(id));
  if (missingIds.length) {
    const [address, branches] = await Promise.all([
      prisma.userAddress.findUnique({ where: { id: String(addressId) }, select: { latitude: true, longitude: true } }),
      prisma.shoppingBranch.findMany({ where: { id: { in: missingIds } }, select: { id: true, latitude: true, longitude: true } }),
    ]);
    if (address) {
      for (const branch of branches) {
        const meters = haversineMeters(branch, address);
        if (meters !== null) result.set(String(branch.id), meters);
      }
    }
  }
  return result;
};

export const getPostgisDistanceBetweenPoints = async (origin, destination) => {
  if (await hasPostgis()) {
    const rows = await prisma.$queryRaw`
      SELECT ROUND(ST_Distance(
        ST_SetSRID(ST_MakePoint(${origin.longitude}, ${origin.latitude}), 4326)::geography,
        ST_SetSRID(ST_MakePoint(${destination.longitude}, ${destination.latitude}), 4326)::geography
      ))::int AS "distanceMeters"
    `;
    if (rows[0]?.distanceMeters != null && Number.isFinite(Number(rows[0].distanceMeters))) {
      return Number(rows[0].distanceMeters);
    }
  }
  return haversineMeters(origin, destination);
};

export const getPostgisDistancesFromAddress = async ({ addressId, vendorIds }) => {
  if (!addressId || !vendorIds?.length || !(await hasPostgis())) return new Map();
  const rows = await prisma.$queryRaw(Prisma.sql`
    SELECT v."id"::text AS "vendorId",
           ROUND(ST_Distance(v."pickup_location", a."location"))::int AS "distanceMeters"
    FROM "vendors" v
    CROSS JOIN "user_addresses" a
    WHERE a."id" = ${addressId}::uuid
      AND v."id"::text IN (${Prisma.join(vendorIds.map(String))})
      AND v."pickup_location" IS NOT NULL
      AND a."location" IS NOT NULL
  `);
  return new Map(rows.map((row) => [String(row.vendorId), Number(row.distanceMeters)]));
};

export const getPostgisNearbyVendorIds = async ({ addressId = null, lat = null, lng = null, radiusMeters = 15000 }) => {
  if (!(await hasPostgis())) return null;
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  const hasCoords = Number.isFinite(parsedLat) && Number.isFinite(parsedLng);
  if (!addressId && !hasCoords) return null;

  try {
    const rows = hasCoords
      ? await prisma.$queryRaw(Prisma.sql`
          SELECT v."id"::text AS "vendorId",
                 CASE
                   WHEN v."pickup_location" IS NOT NULL THEN ROUND(ST_Distance(
                     v."pickup_location",
                     ST_SetSRID(ST_MakePoint(${parsedLng}, ${parsedLat}), 4326)::geography
                   ))::int
                   ELSE NULL
                 END AS "distanceMeters"
          FROM "vendors" v
          WHERE v."verified" = true
            AND v."is_approved" = true
            AND v."is_live" = true
            AND v."active" = true
            AND v."suspended" = false
            AND v."deleted_at" IS NULL
            AND (
              v."pickup_location" IS NULL
              OR ST_DWithin(
                v."pickup_location",
                ST_SetSRID(ST_MakePoint(${parsedLng}, ${parsedLat}), 4326)::geography,
                ${Number(radiusMeters)}
              )
            )
        `)
      : await prisma.$queryRaw(Prisma.sql`
          SELECT v."id"::text AS "vendorId",
                 CASE
                   WHEN v."pickup_location" IS NOT NULL AND a."location" IS NOT NULL THEN ROUND(ST_Distance(v."pickup_location", a."location"))::int
                   ELSE NULL
                 END AS "distanceMeters"
          FROM "vendors" v
          CROSS JOIN "user_addresses" a
          WHERE a."id" = ${String(addressId)}::uuid
            AND v."verified" = true
            AND v."is_approved" = true
            AND v."is_live" = true
            AND v."active" = true
            AND v."suspended" = false
            AND v."deleted_at" IS NULL
            AND (
              a."location" IS NULL
              OR v."pickup_location" IS NULL
              OR ST_DWithin(v."pickup_location", a."location", ${Number(radiusMeters)})
            )
        `);
    const vendorIds = [];
    const distanceMap = new Map();
    for (const row of rows) {
      const vid = String(row.vendorId);
      vendorIds.push(vid);
      if (row.distanceMeters != null && Number.isFinite(Number(row.distanceMeters))) {
        distanceMap.set(vid, Number(row.distanceMeters));
      }
    }
    return { vendorIds, distanceMap };
  } catch {
    return null;
  }
};
