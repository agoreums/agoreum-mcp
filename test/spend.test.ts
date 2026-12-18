/**
 * The spend ledger reserves before anything else happens (outside report,
 * 2026-12-15): checking first and recording after the payment let two payments
 * sent at once both pass and together exceed the daily limit. Both ends here:
 * the second reservation is refused while the first stands, and fits once the
 * first is released.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SpendLedger, SpendLimitError, toBaseUnits } from "../src/spend.js";

function ledger(maxDaily = "5"): SpendLedger {
  return new SpendLedger("5", maxDaily, join(mkdtempSync(join(tmpdir(), "agoreum-mcp-")), "spend.json"));
}

describe("SpendLedger.reserve", () => {
  it("counts a reservation at once, so a second payment sent alongside it is refused", () => {
    const spend = ledger("5");
    spend.reserve("order-a", toBaseUnits("4"));
    expect(spend.spentToday()).toBe(toBaseUnits("4"));
    expect(() => spend.reserve("order-b", toBaseUnits("4"))).toThrow(SpendLimitError);
  });

  it("frees the amount when released, and only once", () => {
    const spend = ledger("5");
    const first = spend.reserve("order-a", toBaseUnits("4"));
    first.release();
    first.release();
    expect(spend.spentToday()).toBe(0n);
    expect(() => spend.reserve("order-b", toBaseUnits("4"))).not.toThrow();
  });

  it("treats the same order again as the same payment, and its release keeps the first", () => {
    const spend = ledger("5");
    spend.reserve("order-a", toBaseUnits("4"));
    const retry = spend.reserve("order-a", toBaseUnits("4"));
    retry.release();
    expect(spend.spentToday()).toBe(toBaseUnits("4"));
  });

  it("two payments started together: exactly one fits", async () => {
    const spend = ledger("5");
    const results = await Promise.allSettled(
      ["order-a", "order-b"].map(async (order) => {
        const reservation = spend.reserve(order, toBaseUnits("4"));
        await new Promise((resolve) => setTimeout(resolve, 5)); // the payment's awaits
        return reservation;
      }),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(spend.spentToday()).toBe(toBaseUnits("4"));
  });
});
