import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createServer, type Wallet } from "../src/server.js";
import { SpendLedger } from "../src/spend.js";

/**
 * Delivering records delivery on chain (internal audit F-3).
 *
 * On contracts with on-chain delivery, auto-release pays a provider without the
 * buyer only once delivery is recorded. Each outcome is paired with its
 * opposite: with a wallet the statement is signed and relayed, without one
 * nothing is signed and the result says what to do; a contract that predates
 * on-chain delivery is "not needed", not a failure.
 */

const ORDER = "55555555-5555-4555-8555-555555555555";

type Mode = "records" | "unsupported" | "refused";

async function connect(mode: Mode, withWallet = true) {
  const seen = { signed: 0, delivered: 0, recorded: 0 };
  const client = {
    orders: {
      deliver: async (id: string) => {
        seen.delivered += 1;
        return { id, reference: "AGO-9", status: "delivered", total_amount: "10.25", currency: "USDC" };
      },
      signAndRecordDelivery: async (id: string, sign: (t: unknown) => Promise<string>) => {
        if (mode === "unsupported") {
          throw Object.assign(new Error("This order settles through a contract that predates on-chain delivery."), {
            code: "delivery_recording_not_supported", status: 409,
          });
        }
        await sign({ primaryType: "Delivery", message: { escrowId: "0x" + "77".repeat(32) } });
        seen.signed += 1;
        if (mode === "refused") {
          throw Object.assign(new Error("That signature is not the provider's statement of delivery."), {
            code: "delivery_signature_invalid", status: 409,
          });
        }
        seen.recorded += 1;
        return { order_id: id, status: "recorded", transaction_hash: "0x" + "ee".repeat(32), explorer_url: null, note: "Recorded." };
      },
    },
  };
  const wallet: Wallet | undefined = withWallet
    ? { address: "0x00000000000000000000000000000000000000b0", signTypedData: async () => "0x" + "11".repeat(65) }
    : undefined;
  const ledger = new SpendLedger("5", "20", join(mkdtempSync(join(tmpdir(), "agoreum-mcp-")), "spend.json"));
  const server = createServer({ client: client as never, ledger, wallet, siteOrigin: "https://example.test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await mcp.callTool({ name, arguments: args });
    return { isError: Boolean(res.isError), body: JSON.parse((res.content as Array<{ text: string }>)[0].text) };
  };
  return { call, seen, mcp };
}

describe("delivering records delivery on chain", () => {
  it("signs and relays the statement when a wallet is configured", async () => {
    const { call, seen } = await connect("records");
    const res = await call("agoreum_deliver_order", { order_id: ORDER, note: "done" });
    expect(res.isError).toBe(false);
    expect(seen).toEqual({ signed: 1, delivered: 1, recorded: 1 });
    expect(res.body.onchain_delivery.status).toBe("recorded");
  });

  it("without a wallet it delivers, signs nothing, and says how to record it", async () => {
    const { call, seen } = await connect("records", false);
    const res = await call("agoreum_deliver_order", { order_id: ORDER });
    expect(res.isError).toBe(false);
    expect(seen.delivered).toBe(1);
    expect(seen.signed).toBe(0);
    expect(res.body.onchain_delivery.status).toBe("not_recorded");
    expect(res.body.onchain_delivery.note).toContain("agoreum_record_delivery");
  });

  it("a contract without on-chain delivery is not needed, not a failure", async () => {
    const { call } = await connect("unsupported");
    const res = await call("agoreum_deliver_order", { order_id: ORDER });
    expect(res.isError).toBe(false);
    expect(res.body.onchain_delivery.status).toBe("not_needed");
  });

  it("a refused signature leaves the delivery standing and reports the refusal", async () => {
    const { call, seen } = await connect("refused");
    const res = await call("agoreum_deliver_order", { order_id: ORDER });
    expect(res.isError).toBe(false);
    expect(seen.delivered).toBe(1);
    expect(res.body.onchain_delivery).toMatchObject({ status: "failed", error: "delivery_signature_invalid" });
  });
});

describe("agoreum_record_delivery", () => {
  it("records with a wallet and is an error without one", async () => {
    const withWallet = await connect("records");
    const ok = await withWallet.call("agoreum_record_delivery", { order_id: ORDER });
    expect(ok.isError).toBe(false);
    expect(ok.body.status).toBe("recorded");

    const without = await connect("records", false);
    const refused = await without.call("agoreum_record_delivery", { order_id: ORDER });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe("no_wallet");
    expect(without.seen.signed).toBe(0);
  });

  it("is listed for agents to find", async () => {
    const { mcp } = await connect("records");
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["agoreum_deliver_order", "agoreum_record_delivery"]));
  });
});
