import { describe, expect, it } from "vitest";
import { groupBy } from "@/lib/group-by";

describe("groupBy", () => {
  it("collects items under their key and keeps the order", () => {
    const rows = [{ k: "b", n: 1 }, { k: "a", n: 2 }, { k: "b", n: 3 }];
    expect([...groupBy(rows, (row) => row.k)]).toEqual([
      ["b", [{ k: "b", n: 1 }, { k: "b", n: 3 }]],
      ["a", [{ k: "a", n: 2 }]],
    ]);
  });

  it("returns an empty map for no items", () => {
    expect(groupBy([], (item) => item).size).toBe(0);
  });
});
