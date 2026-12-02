import "../config/env.js";
import prisma from "../config/prisma.js";
import { syncAllVendorsToSamka } from "../services/logistics/samkaBusinessSync.service.js";

const run = async () => {
  try {
    const result = await syncAllVendorsToSamka();
    console.log(
      `[samka:sync-businesses] Synced ${result.synced} restaurant(s) across ${result.batches} batch(es).`
    );
  } catch (error) {
    console.error("[samka:sync-businesses] Sync failed:", error.message, error.responseBody || "");
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
};

run();
