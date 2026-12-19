import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SettlementProposalInconsistent } from "@agoreum/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createServer, type Wallet } from "../src/server.js";
import { SpendLedger } from "../src/spend.js";

/**
 * Settling by both parties over MCP. A settlement signature is an offer anyone
 * holding it can submit until its deadline, so signing always names the
 * provider amount the user agreed to, and a document that is not that split
 * signs nothing. Each case is paired with its opposite.
 */

const ORDER = "33333333-3333-4333-8333-333333333333";
const PROPOSAL = "44444444-4444-4444-8444-444444444444";

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    id: PROPOSAL, order_id: ORDER, status: "open", chain_id: 8453,
    escrow_contract: "0x1111111111111111111111111111111111111111", escrow_id: "0x" + "77".repeat(32),
    provider_amount: "7.5", provider_amount_base_units: "7500000", buyer_amount: "2.5", fee_amount: "0.1875",
    provider_net: "7.3125", deadline: "2027-01-15T08:00:00Z", deadline_unix: 1800000000,
    proposed_by_role: "buyer", buyer_signed: true, provider_signed: false, your_roles: ["provider"],
    digest: null, typed_data: { primaryType: "Settlement" }, buyer_signature: null, provider_signature: null,
    calldata: null, transaction_hash: null, explorer_url: null, note: "",
    ...overrides,
  };
}

async function connect(opts: { withWallet?: boolean; inconsistent?: boolean } = {}) {
  const seen = { signed: 0, submitted: 0, expected: [] as Array<string | null>, proposed: [] as unknown[] };
  const client = {
    orders: {
      settlementProposals: async () => ({ order_id: ORDER, escrow_version: 2, proposals: [proposal()], note: "" }),
      proposeSettlement: async (_id: string, options: unknown) => {
        seen.proposed.push(options);
        return proposal({ proposed_by_role: "provider", buyer_signed: false });
      },
      signAndSubmitSettlement: async (
        _o: string, _p: string,
        options: { signTypedData: (t: unknown) => Promise<string>; expectedProviderAmount: string | null },
      ) => {
        seen.expected.push(options.expectedProviderAmount);
        if (opts.inconsistent) {
          throw new SettlementProposalInconsistent(["message providerAmount is not the 2.5 USDC you expected"]);
        }
        await options.signTypedData(proposal().typed_data);
        seen.signed += 1;
        seen.submitted += 1;
        return proposal({ status: "submitted", provider_signed: true, transaction_hash: "0x" + "ee".repeat(32) });
      },
      withdrawSettlement: async () => proposal({ status: "withdrawn" }),
    },
  };
  const wallet: Wallet | undefined = opts.withWallet === false
    ? undefined
    : { address: "0x00000000000000000000000000000000000000b0", signTypedData: async () => "0x" + "11".repeat(65) };
  const ledger = new SpendLedger("5", "20", join(mkdtempSync(join(tmpdir(), "agoreum-mcp-")), "spend.json"));
  const server = createServer({ client: client as never, ledger, wallet, siteOrigin: "https://example.test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await mcp.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0].text;
    // Input the schema refuses comes back as plain text, not a JSON body.
    let body: Record<string, any>;
    try {
      body = JSON.parse(text);
    } catch {
      body = { text };
    }
    return { isError: Boolean(res.isError), body };
  };
  return { call, seen, mcp };
}

describe("agoreum_sign_settlement", () => {
  it("signs the split the user agreed to and passes that amount to the check", async () => {
    const { call, seen } = await connect();
    const res = await call("agoreum_sign_settlement", {
      order_id: ORDER, proposal_id: PROPOSAL, expected_provider_amount_usdc: "7.5",
    });
    expect(res.isError).toBe(false);
    expect(seen.signed).toBe(1);
    expect(seen.expected).toEqual(["7.5"]);
    expect(res.body.proposal.status).toBe("submitted");
  });

  it("a document that is not that split signs nothing and says why", async () => {
    const { call, seen } = await connect({ inconsistent: true });
    const res = await call("agoreum_sign_settlement", {
      order_id: ORDER, proposal_id: PROPOSAL, expected_provider_amount_usdc: "2.5",
    });
    expect(res.isError).toBe(true);
    expect(res.body.error).toBe("settlement_inconsistent");
    expect(res.body.signed).toBe(false);
    expect(res.body.message).toContain("2.5 USDC you expected");
    expect(seen.signed).toBe(0);
  });

  it("cannot be called without the amount the user agreed to", async () => {
    const { call, seen } = await connect();
    const res = await call("agoreum_sign_settlement", { order_id: ORDER, proposal_id: PROPOSAL });
    expect(res.isError).toBe(true);
    expect(res.body.text).toContain("expected_provider_amount_usdc");
    expect(seen.expected).toEqual([]);
    expect(seen.signed).toBe(0);
  });

  it("without a wallet it signs nothing and says what to set", async () => {
    const { call, seen } = await connect({ withWallet: false });
    const res = await call("agoreum_sign_settlement", {
      order_id: ORDER, proposal_id: PROPOSAL, expected_provider_amount_usdc: "7.5",
    });
    expect(res.isError).toBe(true);
    expect(res.body.error).toBe("no_wallet");
    expect(seen.expected).toEqual([]);
  });
});

describe("proposing, reading and withdrawing", () => {
  it("proposes the amount given and signs nothing", async () => {
    const { call, seen } = await connect();
    const res = await call("agoreum_propose_settlement", {
      order_id: ORDER, provider_amount_usdc: "6", valid_hours: 48,
    });
    expect(res.isError).toBe(false);
    expect(seen.proposed).toEqual([{ providerAmount: "6", validHours: 48 }]);
    expect(seen.signed).toBe(0);
    expect(res.body.next).toBe("agoreum_sign_settlement");
  });

  it("refuses an amount with more than six decimals before reaching the API", async () => {
    const { call, seen } = await connect();
    const res = await call("agoreum_propose_settlement", { order_id: ORDER, provider_amount_usdc: "1.0000001" });
    expect(res.isError).toBe(true);
    expect(res.body.text).toContain("provider_amount_usdc");
    expect(seen.proposed).toEqual([]);
  });

  it("lists proposals without the signing document", async () => {
    const { call } = await connect();
    const res = await call("agoreum_settlement_proposals", { order_id: ORDER });
    expect(res.isError).toBe(false);
    expect(res.body.proposals[0]).toMatchObject({ provider_amount_usdc: "7.5", buyer_amount_usdc: "2.5" });
    expect(res.body.proposals[0].typed_data).toBeUndefined();
  });

  it("withdraws and every settlement tool is listed", async () => {
    const { call, mcp } = await connect();
    const res = await call("agoreum_withdraw_settlement", { order_id: ORDER, proposal_id: PROPOSAL });
    expect(res.body.proposal.status).toBe("withdrawn");
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      "agoreum_settlement_proposals", "agoreum_propose_settlement", "agoreum_sign_settlement",
      "agoreum_withdraw_settlement",
    ]));
  });
});
