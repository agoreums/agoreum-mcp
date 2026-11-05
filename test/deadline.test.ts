import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createServer, DEFAULT_TOOL_DEADLINE_MS } from "../src/server.js";
import { SpendLedger } from "../src/spend.js";

/**
 * Every tool answers inside its deadline.
 *
 * MCP clients commonly give a call 60 seconds; a tool still waiting on the API
 * past that shows the agent a transport timeout that says nothing about what
 * happened. Paired: the same slow API answer is a tool_timeout for an ordinary
 * tool and a normal result for agoreum_wait_for_funding, whose job is waiting,
 * and a fast answer is never cut off.
 */

const ORDER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function connect(apiDelayMs: number) {
  const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), apiDelayMs));
  const client = {
    orders: {
      get: (id: string) => later({ id, reference: "AGO-3", status: "funded", settlement_rail: "escrow", total_amount: "1", currency: "USDC" }),
    },
  };
  const ledger = new SpendLedger("5", "20", join(mkdtempSync(join(tmpdir(), "agoreum-mcp-")), "spend.json"));
  const server = createServer({
    client: client as never, ledger, siteOrigin: "https://example.test", toolDeadlineMs: 60, sleep: async () => undefined,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => {
    const started = Date.now();
    const res = await mcp.callTool({ name, arguments: args });
    return {
      ms: Date.now() - started,
      isError: Boolean(res.isError),
      body: JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>,
    };
  };
}

describe("tool deadlines", () => {
  it("defaults inside a 60 second client window", () => {
    expect(DEFAULT_TOOL_DEADLINE_MS).toBeLessThan(60_000);
    expect(DEFAULT_TOOL_DEADLINE_MS).toBeGreaterThanOrEqual(30_000);
  });

  it("a slow API answer becomes a tool_timeout that says the call may still complete", async () => {
    const call = await connect(300);
    const res = await call("agoreum_get_order", { order_id: ORDER });
    expect(res.isError).toBe(true);
    expect(res.body.error).toBe("tool_timeout");
    expect(String(res.body.message)).toContain("may still complete");
    expect(res.ms).toBeLessThan(300);
  });

  it("a fast answer is not cut off", async () => {
    const call = await connect(5);
    const res = await call("agoreum_get_order", { order_id: ORDER });
    expect(res.isError).toBe(false);
    expect(res.body.status).toBe("funded");
  });

  it("agoreum_wait_for_funding keeps its own timeout", async () => {
    const call = await connect(300);
    const res = await call("agoreum_wait_for_funding", { order_id: ORDER, timeout_seconds: 5 });
    expect(res.isError).toBe(false);
    expect(res.body.funded).toBe(true);
  });
});
