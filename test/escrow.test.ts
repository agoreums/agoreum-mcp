/**
 * Paying and settling on the direct escrow rail, the default rail for a service. The server sends approve then createEscrow with the local wallet, within
 * the spend limits, and refuses before sending anything when the escrow already
 * exists, the contract is paused, the wallet is short, or the instructions'
 * encoding disagrees with their fields. Settling goes through the same sender.
 * The instruction vector is the one apps/api/tests/test_funding_transactions.py
 * holds to the contract's ABI.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { transactionFromOptions } from "@agoreum/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createServer, type Wallet } from "../src/server.js";
import { formatUsdc, SpendLedger } from "../src/spend.js";

const ORDER = "66666666-6666-4666-8666-666666666666";
const ESCROW = "0x5e2f0b6f1c3a4d8e9b7a6c5d4e3f2a1b0c9d8e7f";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ESCROW_ID = "0x" + "00".repeat(16) + "66".repeat(16);
const APPROVE_DATA =
  "0x095ea7b3" +
  "0000000000000000000000005e2f0b6f1c3a4d8e9b7a6c5d4e3f2a1b0c9d8e7f" +
  "0000000000000000000000000000000000000000000000000000000002720069";
const CREATE_ESCROW_DATA =
  "0xae6d5d16" +
  "0000000000000000000000000000000066666666666666666666666666666666" +
  "0000000000000000000000000bd63110306b2f5552d0f9943d5f6c97f4363840" +
  "000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913" +
  "0000000000000000000000000000000000000000000000000000000002720069" +
  "0000000000000000000000000000000000000000000000000000000000093a80" +
  "0000000000000000000000000000000000000000000000000000000000127500";
const RELEASE_DATA = "0x67d42a8b0000000000000000000000000000000066666666666666666666666666666666";

type Setup = {
  status?: string;
  onchain?: string;
  paused?: boolean;
  amount?: string;
  releaseOpen?: boolean;
  sender?: boolean;
  balance?: bigint | null;
  maxOrder?: string;
};

function instructions(amount: string) {
  return {
    order_id: ORDER, order_reference: "AGO-1", settlement_rail: "escrow", chain_id: 8453, network_name: "Base",
    escrow_contract: ESCROW, token_address: USDC, token_symbol: "USDC", token_decimals: 6, escrow_id: ESCROW_ID,
    provider_address: "0x0BD63110306b2f5552d0F9943d5f6C97f4363840", amount: "41.025641", amount_base_units: amount,
    delivery_window_seconds: 604800, auto_release_window_seconds: 1209600, create_escrow_selector: "0xae6d5d16",
    transactions: [
      { step: "approve", to: USDC, data: APPROVE_DATA, value: "0" },
      { step: "create_escrow", to: ESCROW, data: CREATE_ESCROW_DATA, value: "0" },
    ],
  };
}

function options(s: Setup) {
  const action = (name: string, selector: string, available: boolean, calldata: string | null) => ({
    action: name, available, who: "x", reason: available ? null : "Not yet.", available_at: available ? null : "2026-10-20T00:00:00Z",
    function: name, selector, calldata, contract: null,
    arguments: [{ name: "escrowId", type: "bytes32", value: ESCROW_ID }],
  });
  return {
    order_id: ORDER, order_reference: "AGO-1", settlement_rail: "escrow", chain_id: 8453, network_name: "Base",
    escrow_contract: ESCROW, escrow_id: ESCROW_ID, onchain_status: s.onchain ?? "none", contract_paused: s.paused ?? false,
    your_roles: ["buyer"], explorer_url: "https://basescan.org", note: "",
    actions: [
      action("release", "0x67d42a8b", s.releaseOpen ?? true, RELEASE_DATA),
      action("refund", "0x7249fbb6", false, null),
      action("dispute", "0x84146b9d", true, null),
    ],
  };
}

async function connect(s: Setup = {}) {
  const sent: Array<{ chainId: number; to: string; data: string }> = [];
  const fake = {
    orders: {
      get: async (id: string) => ({ id, reference: "AGO-1", status: s.status ?? "pending_payment", settlement_rail: "escrow", total_amount: "41.025641", currency: "USDC" }),
      paymentInstructions: async () => instructions(s.amount ?? "41025641"),
      settlementOptions: async () => options(s),
      settlementTransaction: async (_id: string, action: "release" | "refund" | "dispute", reason?: string) =>
        transactionFromOptions(options(s) as never, action, reason),
    },
  };
  const wallet: Wallet = {
    address: "0x00000000000000000000000000000000000000b0",
    signTypedData: async () => "0x" + "11".repeat(65),
    ...(s.sender === false ? {} : {
      sendTransaction: async (tx: { chainId: number; to: string; data: string }) => {
        sent.push(tx);
        return "0x" + String(sent.length).repeat(64);
      },
    }),
  };
  const ledger = new SpendLedger(s.maxOrder ?? "50", "100", join(mkdtempSync(join(tmpdir(), "agoreum-mcp-")), "spend.json"));
  const balanceOf = s.balance === undefined ? undefined : async () => s.balance ?? null;
  const server = createServer({ client: fake as never, ledger, wallet, siteOrigin: "https://example.test", balanceOf });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: Boolean(res.isError), body: JSON.parse((res.content as Array<{ text: string }>)[0].text) };
  };
  return { call, sent, ledger };
}

describe("paying on the direct escrow rail", () => {
  it("sends approve then createEscrow from the local wallet and records the spend", async () => {
    const { call, sent, ledger } = await connect({ balance: 100_000_000n });
    const res = await call("agoreum_pay_order", { order_id: ORDER, expected_chain_id: 8453, expected_amount_usdc: "41.025641" });
    expect(res.isError).toBe(false);
    expect(sent).toEqual([
      { chainId: 8453, to: USDC, data: APPROVE_DATA },
      { chainId: 8453, to: ESCROW, data: CREATE_ESCROW_DATA },
    ]);
    expect(res.body.sent.map((t: { step: string }) => t.step)).toEqual(["approve", "create_escrow"]);
    expect(res.body.held_by_escrow).toBe(ESCROW);
    expect(res.body.note).toContain("agoreum_wait_for_funding");
    expect(formatUsdc(ledger.spentToday())).toBe("41.025641");
  });

  const refusals: Array<[string, Setup, Record<string, unknown>, string]> = [
    ["an escrow that already exists", { onchain: "funded" }, {}, "already_on_chain"],
    ["a paused contract", { paused: true }, {}, "contract_paused"],
    ["a wallet that cannot cover it", { balance: 1_000_000n }, {}, "insufficient_usdc"],
    ["a payment above the per-order limit", { maxOrder: "5" }, {}, "order_over_limit"],
    ["instructions whose encoding disagrees with their amount", { amount: "1" }, {}, "instructions_inconsistent"],
    ["an order no longer awaiting payment", { status: "funded" }, {}, "not_awaiting_payment"],
    ["another chain than expected", {}, { expected_chain_id: 84532 }, "unexpected_chain"],
  ];
  for (const [label, setup, extra, code] of refusals) {
    it(`refuses ${label} and sends nothing`, async () => {
      const { call, sent, ledger } = await connect(setup);
      const res = await call("agoreum_pay_order", { order_id: ORDER, ...extra });
      expect(res.isError).toBe(true);
      expect(res.body.error).toBe(code);
      expect(sent).toEqual([]);
      expect(ledger.spentToday()).toBe(0n);
    });
  }

  it("without a sender it returns the transactions to send instead", async () => {
    const { call, sent } = await connect({ sender: false });
    const res = await call("agoreum_pay_order", { order_id: ORDER });
    expect(res.body.paid).toBe(false);
    expect(res.body.instructions.transactions).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("previews the escrow, the two calls, the balance and the gas, and sends nothing", async () => {
    const { call, sent } = await connect({ balance: 100_000_000n });
    const res = await call("agoreum_preview_payment", { order_id: ORDER });
    expect(res.body.amount_usdc).toBe("41.025641");
    expect(res.body.held_by_escrow).toBe(ESCROW);
    expect(res.body.transactions).toEqual([{ step: "approve", to: USDC }, { step: "create_escrow", to: ESCROW }]);
    expect(res.body.enough_usdc).toBe(true);
    expect(res.body.gas).toContain("ETH");
    expect(sent).toEqual([]);
  });
});

describe("settling with the local wallet", () => {
  it("releases with one call to the escrow", async () => {
    const { call, sent } = await connect();
    const res = await call("agoreum_settle_order", { order_id: ORDER, action: "release" });
    expect(res.isError).toBe(false);
    expect(sent).toEqual([{ chainId: 8453, to: ESCROW, data: RELEASE_DATA }]);
    expect(res.body.transaction_hash).toBe("0x" + "1".repeat(64));
  });

  it("refuses an exit that is not open yet, with the API's reason, and sends nothing", async () => {
    const { call, sent } = await connect();
    const res = await call("agoreum_settle_order", { order_id: ORDER, action: "refund" });
    expect(res.body.error).toBe("not_available");
    expect(res.body.message).toContain("Not yet.");
    expect(res.body.available_at).toBe("2026-10-20T00:00:00Z");
    expect(sent).toEqual([]);
  });

  it("asks for a dispute's reason, then sends the encoded dispute", async () => {
    const { call, sent } = await connect();
    expect((await call("agoreum_settle_order", { order_id: ORDER, action: "dispute" })).body.error).toBe("reason_required");
    expect(sent).toEqual([]);
    const res = await call("agoreum_settle_order", { order_id: ORDER, action: "dispute", reason: "Nothing was delivered." });
    expect(res.isError).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.startsWith("0x84146b9d" + "0000000000000000000000000000000066666666666666666666666666666666")).toBe(true);
  });
});
