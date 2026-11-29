import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/**
 * Sends one tools/call the way a 2026-07-28 client does: no session and no
 * handshake. The protocol version and client details ride along on every
 * request, in the headers and in params._meta.
 */
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: { isError?: boolean; structuredContent?: Record<string, string> };
  };
}

describe("the server keeps no state between requests", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // All 20 requests are in flight at the same time.
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! 👋 Welcome to Stockroom's MCP server.`,
      );
    });
  });
});

describe("get_time", () => {
  it("defaults to Asia/Karachi", async () => {
    const reply = await callTool(1, "get_time", {});
    expect(reply.result.structuredContent?.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for an unknown timezone", async () => {
    const reply = await callTool(1, "get_time", { timezone: "Mars/Base" });
    expect(reply.result.isError).toBe(true);
  });
});
