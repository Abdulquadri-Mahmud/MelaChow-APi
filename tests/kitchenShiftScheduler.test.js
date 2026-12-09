import { describe, expect, it, jest } from "@jest/globals";

const vendorFindMany = jest.fn().mockResolvedValue([]);
jest.unstable_mockModule("../config/prisma.js", () => ({
  default: { vendor: { findMany: vendorFindMany } },
}));

const { runKitchenShiftAutoScheduler } = await import("../services/kitchenShiftScheduler.service.js");

describe("Kitchen shift auto-scheduler", () => {
  it("filters vendors using the Prisma Vendor.active field", async () => {
    await expect(runKitchenShiftAutoScheduler()).resolves.toBe(0);
    expect(vendorFindMany).toHaveBeenCalledWith({
      where: { active: true },
      select: { id: true, metadata: true },
    });
  });
});
