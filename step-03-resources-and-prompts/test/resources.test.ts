import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/** Sends one 2026-07-28 request (no session, no handshake) and returns its result. */
async function rpc(method: string, params: Record<string, unknown>, name?: string) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  // `any` because each method returns a different shape; the tests check the fields they need.
  const json = (await response.json()) as { result: any };
  return json.result;
}

async function createNote(account: string, title: string, body: string): Promise<string> {
  const result = await rpc("tools/call", { name: "create_note", arguments: { account, title, body } }, "create_note");
  return result.structuredContent.note.id;
}

describe("notes as resources", () => {
  it("offers the note://{id} resource template", async () => {
    const result = await rpc("resources/templates/list", {});
    expect(result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists every note as a note:// resource", async () => {
    const id = await createNote("Lahore Mart", "Rice order", "Follow up next Monday.");
    const result = await rpc("resources/list", {});
    const listed = result.resources.find((r: { uri: string }) => r.uri === `note://${id}`);
    expect(listed.title).toBe("Lahore Mart: Rice order");
  });

  it("reads a note as Markdown", async () => {
    const id = await createNote("Karachi Foods", "Price list", "Ali wants it on Friday.");
    const uri = `note://${id}`;
    const result = await rpc("resources/read", { uri }, uri);
    expect(result.contents[0].mimeType).toBe("text/markdown");
    expect(result.contents[0].text).toContain("# Price list");
    expect(result.contents[0].text).toContain("Ali wants it on Friday.");
  });

  it("offers the summarize_notes prompt with an optional account", async () => {
    const result = await rpc("prompts/list", {});
    const prompt = result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt.arguments[0]).toMatchObject({ name: "account", required: false });
  });

  it("writes a prompt message that points the model at the notes tools", async () => {
    const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    expect(all.messages[0].content.text).toContain("all my saved notes");
    expect(all.messages[0].content.text).toContain("list_notes");

    const one = await rpc(
      "prompts/get",
      { name: "summarize_notes", arguments: { account: "Karachi Foods" } },
      "summarize_notes",
    );
    expect(one.messages[0].content.text).toContain('list_notes with account "Karachi Foods"');
  });

  it("drops a deleted note from the resource list", async () => {
    const id = await createNote("Quetta Traders", "Old note", "Delete me.");
    await rpc("tools/call", { name: "delete_note", arguments: { id } }, "delete_note");
    const result = await rpc("resources/list", {});
    expect(result.resources.map((r: { uri: string }) => r.uri)).not.toContain(`note://${id}`);
  });
});
