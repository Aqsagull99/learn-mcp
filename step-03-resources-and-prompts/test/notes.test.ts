import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

interface ToolReply {
  isError?: boolean;
  content: { type: string; text: string }[];
  // `any` because each tool returns a different shape; the tests check the fields they need.
  structuredContent?: Record<string, any>;
}

/**
 * Sends one tools/call the way a 2026-07-28 client does: no session and no
 * handshake. The protocol version and client details ride along on every
 * request, in the headers and in params._meta.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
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
      id: 1,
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
  const json = (await response.json()) as { result: ToolReply };
  return json.result;
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      title: "Wants a price list",
      body: "Spoke to Ali. Send the price list on Friday.",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent?.note.id as string;
    expect(id).toMatch(/^note_[a-z0-9]{8}$/);
    expect(created.structuredContent?.note.priority).toBe("normal"); // the default

    const read = await callTool("get_note", { id });
    expect(read.structuredContent?.note.body).toBe("Spoke to Ali. Send the price list on Friday.");

    const listed = await callTool("list_notes", {});
    expect(listed.structuredContent?.notes.map((n: { id: string }) => n.id)).toContain(id);
    // The list carries summaries only, never the full body.
    expect(listed.structuredContent?.notes[0].body).toBeUndefined();

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent?.deletedId).toBe(id);

    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("list_notes");
  });

  it("filters the list by account, ignoring case", async () => {
    await callTool("create_note", { account: "Lahore Mart", title: "Follow up", body: "Call back next week." });
    await callTool("create_note", { account: "Karachi Foods", title: "New order", body: "50 cartons of rice." });

    const listed = await callTool("list_notes", { account: "lahore mart" });
    const accounts = listed.structuredContent?.notes.map((n: { account: string }) => n.account);
    expect(accounts).toContain("Lahore Mart");
    expect(accounts).not.toContain("Karachi Foods");
  });

  it("rejects bad input before it reaches KV", async () => {
    const badPriority = await callTool("create_note", {
      account: "Karachi Foods",
      title: "Urgent",
      body: "Call now.",
      priority: "urgent", // not one of low, normal, high
    });
    expect(badPriority.isError).toBe(true);

    const badId = await callTool("get_note", { id: "123" });
    expect(badId.isError).toBe(true);
  });

  it("explains a missing note instead of crashing on delete", async () => {
    const reply = await callTool("delete_note", { id: "note_00000000" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("nothing was deleted");
  });

  it("gives 20 concurrent creates 20 different notes", async () => {
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool("create_note", { account: `Shop ${i}`, title: `Note ${i}`, body: `Body ${i}` }),
      ),
    );
    const ids = new Set(replies.map((r) => r.structuredContent?.note.id));
    expect(ids.size).toBe(20);
    replies.forEach((reply, i) => expect(reply.structuredContent?.note.account).toBe(`Shop ${i}`));
  });
});
