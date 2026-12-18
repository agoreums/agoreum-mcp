/**
 * Spend limits, enforced before the agent's key signs anything.
 *
 * An agent that can be talked into paying will eventually be talked into
 * paying the wrong thing. Design A (escrow-only allowances) bounds that on
 * chain; until it ships, this bounds it at the one point every payment through
 * this server passes: before the signature exists. Two limits, both on by
 * default:
 *
 *   AGOREUM_MAX_ORDER_USDC   the most one authorization may be for (default 5)
 *   AGOREUM_MAX_DAILY_USDC   the most authorized per UTC day (default 20)
 *
 * The amount checked is the one in the authorization about to be signed, not
 * the order total the API reports: the signature is what moves money.
 *
 * Paying the same order twice counts once. A retry after a lost response
 * resubmits the same signed authorization, which the escrow collects once, so
 * it must not consume the daily limit twice.
 *
 * A payment reserves its amount before anything else happens (`reserve`):
 * checking first and recording after the payment let two payments sent at once
 * both pass the check and together exceed the daily limit (outside report,
 * 2026-12-15). The check and the record are one synchronous step, so nothing
 * else in this process runs between them.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const USDC_DECIMALS = 6n;

export function toBaseUnits(usdc: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(usdc.trim());
  if (!match) throw new Error(`not a USDC amount with at most 6 decimals: ${JSON.stringify(usdc)}`);
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(Number(USDC_DECIMALS), "0"));
  return whole * 10n ** USDC_DECIMALS + fraction;
}

export function formatUsdc(base: bigint): string {
  const whole = base / 10n ** USDC_DECIMALS;
  const fraction = (base % 10n ** USDC_DECIMALS).toString().padStart(Number(USDC_DECIMALS), "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

type LedgerFile = { days: Record<string, Record<string, string>> };

export class SpendLimitError extends Error {
  constructor(message: string, readonly code: "order_over_limit" | "daily_limit_reached") {
    super(message);
  }
}

export class SpendLedger {
  readonly maxOrder: bigint;
  readonly maxDaily: bigint;

  constructor(
    maxOrderUsdc: string,
    maxDailyUsdc: string,
    readonly path: string = join(homedir(), ".agoreum", "mcp-spend.json"),
    private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
  ) {
    this.maxOrder = toBaseUnits(maxOrderUsdc);
    this.maxDaily = toBaseUnits(maxDailyUsdc);
  }

  private read(): LedgerFile {
    try {
      return JSON.parse(readFileSync(this.path, "utf-8")) as LedgerFile;
    } catch {
      return { days: {} };
    }
  }

  spentToday(): bigint {
    const day = this.read().days[this.today()] ?? {};
    return Object.values(day).reduce((sum, v) => sum + BigInt(v), 0n);
  }

  /** Throws SpendLimitError if signing `amount` for `orderId` would break a limit. */
  check(orderId: string, amount: bigint): void {
    if (amount > this.maxOrder) {
      throw new SpendLimitError(
        `This payment is ${formatUsdc(amount)} USDC, above the per-order limit of ${formatUsdc(this.maxOrder)} USDC ` +
          "(AGOREUM_MAX_ORDER_USDC). Nothing was signed.",
        "order_over_limit",
      );
    }
    const day = this.read().days[this.today()] ?? {};
    if (day[orderId] !== undefined) return; // a retry of the same order
    const after = this.spentToday() + amount;
    if (after > this.maxDaily) {
      throw new SpendLimitError(
        `Paying ${formatUsdc(amount)} USDC would bring today's total to ${formatUsdc(after)} USDC, above the daily ` +
          `limit of ${formatUsdc(this.maxDaily)} USDC (AGOREUM_MAX_DAILY_USDC, UTC day). Nothing was signed.`,
        "daily_limit_reached",
      );
    }
  }

  /**
   * Check and record in one synchronous step, before any await. The returned
   * `release` undoes the reservation; call it only when nothing was signed or
   * sent. A payment that fails after that keeps its reservation, because its
   * authorization may still be collected.
   */
  reserve(orderId: string, amount: bigint): { release: () => void } {
    this.check(orderId, amount);
    const existed = (this.read().days[this.today()] ?? {})[orderId] !== undefined;
    if (!existed) this.record(orderId, amount);
    let released = false;
    return {
      release: () => {
        if (existed || released) return;
        released = true;
        this.forget(orderId);
      },
    };
  }

  private forget(orderId: string): void {
    const file = this.read();
    const day = file.days[this.today()];
    if (!day || day[orderId] === undefined) return;
    delete day[orderId];
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(file, null, 2));
  }

  record(orderId: string, amount: bigint): void {
    const file = this.read();
    const key = this.today();
    const days = Object.keys(file.days).sort().slice(-6); // keep a week
    const kept: LedgerFile = { days: Object.fromEntries(days.map((d) => [d, file.days[d]])) };
    kept.days[key] = { ...(kept.days[key] ?? {}), [orderId]: amount.toString() };
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(kept, null, 2));
  }
}
