import { describe, expect, it, vi } from "vitest";
import { isWriteConflict, retryOnWriteConflict } from "@/lib/prisma-retry";

describe("retryOnWriteConflict", () => {
  it("recognises only P2034", () => {
    expect(isWriteConflict({ code: "P2034" })).toBe(true);
    expect(isWriteConflict({ code: "P2002" })).toBe(false);
    expect(isWriteConflict(null)).toBe(false);
    expect(isWriteConflict("P2034")).toBe(false);
  });

  it("retries a conflict with exponential backoff and returns the committed result", async () => {
    const sleep = vi.fn((ms: number) => Promise.resolve(void ms));
    vi.spyOn(Math, "random").mockReturnValue(0);
    const work = vi.fn()
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce({ code: "P2034" })
      .mockResolvedValueOnce("ok");
    await expect(retryOnWriteConflict(work, { baseDelayMs: 10, sleep })).resolves.toBe("ok");
    expect(work).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20]);
    vi.restoreAllMocks();
  });

  it("is bounded and rethrows the last conflict; other errors are not retried", async () => {
    const sleep = vi.fn((ms: number) => Promise.resolve(void ms));
    const conflict = vi.fn().mockRejectedValue({ code: "P2034" });
    await expect(retryOnWriteConflict(conflict, { attempts: 3, sleep })).rejects.toEqual({ code: "P2034" });
    expect(conflict).toHaveBeenCalledTimes(3);
    const other = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(retryOnWriteConflict(other, { sleep })).rejects.toThrow("boom");
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("uses a real timer by default", async () => {
    const work = vi.fn().mockRejectedValueOnce({ code: "P2034" }).mockResolvedValueOnce(1);
    await expect(retryOnWriteConflict(work, { baseDelayMs: 1 })).resolves.toBe(1);
  });
});
