#!/usr/bin/env node
/**
 * `npx @agoreum/mcp`: the Agoreum MCP server over stdio.
 *
 * Environment:
 *   AGOREUM_API_KEY              required; mint one at agoreum.xyz, Settings, API keys
 *   AGOREUM_WALLET_PRIVATE_KEY   optional; needed to pay on x402, and for a
 *                                seller to record delivery on chain (the payout
 *                                wallet). Use a wallet signed in to your Agoreum
 *                                account, holding only what you are prepared for
 *                                the agent to spend
 *   AGOREUM_WALLET_KEY_FILE      optional; a file holding that key instead, so
 *                                it is not written into the client's config
 *   AGOREUM_RPC_URL              optional; where the wallet's USDC balance is
 *                                read before signing (default: Base's public RPC)
 *   AGOREUM_MAX_ORDER_USDC       per-payment limit, default 5
 *   AGOREUM_MAX_DAILY_USDC       per-UTC-day limit, default 20
 *   AGOREUM_API_URL              default https://agoreum.xyz/api/v1
 *
 * Nothing here logs to stdout: stdout is the MCP channel.
 */
import { readFileSync } from "node:fs";

import { AgoreumClient } from "@agoreum/sdk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createPublicClient, createWalletClient, erc20Abi, http } from "viem";
import { base, baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

import { createServer, type Wallet } from "./server.js";
import { SpendLedger } from "./spend.js";

async function main(): Promise<void> {
  const apiKey = process.env.AGOREUM_API_KEY?.trim();
  if (!apiKey) {
    process.stderr.write("AGOREUM_API_KEY is required. Mint one at https://agoreum.xyz (Settings, API keys).\n");
    process.exit(2);
  }
  const apiUrl = (process.env.AGOREUM_API_URL ?? "https://agoreum.xyz/api/v1").trim().replace(/\/+$/, "");
  const siteOrigin = new URL(apiUrl).origin;
  // A 15 second timeout and one retry keep an API call well inside a tool's
  // deadline (server.ts), so a slow API reads as an error, not a hang.
  const client = new AgoreumClient({ apiKey, baseUrl: apiUrl, timeout: 15_000, maxRetries: 1 });
  const ledger = new SpendLedger(
    (process.env.AGOREUM_MAX_ORDER_USDC ?? "5").trim(),
    (process.env.AGOREUM_MAX_DAILY_USDC ?? "20").trim(),
  );

  // Public RPCs by default; AGOREUM_RPC_URL overrides for the chain in use.
  const rpcFor = (chainId: number) =>
    process.env.AGOREUM_RPC_URL?.trim() ||
    (chainId === 8453 ? "https://mainnet.base.org" : chainId === 84532 ? "https://sepolia.base.org" : null);

  let wallet: Wallet | undefined;
  // A key file keeps the key out of the client's configuration, which some
  // MCP clients show in settings and logs; the key stays in this process and
  // never reaches the model either way.
  const keyFile = process.env.AGOREUM_WALLET_KEY_FILE?.trim();
  const key = keyFile ? readFileSync(keyFile, "utf-8").trim() : process.env.AGOREUM_WALLET_PRIVATE_KEY?.trim();
  if (key) {
    const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
    wallet = {
      address: account.address,
      signTypedData: (typed) => account.signTypedData(typed as Parameters<typeof account.signTypedData>[0]),
      // Sends from this machine and waits for the receipt, so the second of the
      // two funding calls is only sent once the approval is mined.
      sendTransaction: async ({ chainId, to, data }) => {
        const chain = chainId === 8453 ? base : chainId === 84532 ? baseSepolia : null;
        const url = rpcFor(chainId);
        if (!chain || !url) throw new Error(`Chain ${chainId} is not one this server sends on (Base or Base Sepolia).`);
        const transport = http(url, { timeout: 15_000 });
        const hash = await createWalletClient({ account, chain, transport }).sendTransaction({
          to: to as `0x${string}`, data: data as `0x${string}`, value: 0n,
        });
        const receipt = await createPublicClient({ chain, transport }).waitForTransactionReceipt({ hash, timeout: 20_000 });
        if (receipt.status !== "success") throw new Error(`Transaction ${hash} reverted.`);
        return hash;
      },
    };
  }
  const balanceOf = async (chainId: number, token: string, owner: string): Promise<bigint | null> => {
    const url = rpcFor(chainId);
    if (!url) return null;
    const rpc = createPublicClient({ transport: http(url, { timeout: 8_000 }) });
    return rpc.readContract({ address: token as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [owner as `0x${string}`] });
  };

  const server = createServer({ client, ledger, wallet, siteOrigin, balanceOf });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`agoreum-mcp failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
