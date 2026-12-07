import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { noteKeys } from "../src/tenant";
import type { NoteSummary } from "../src/tools";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";

// One KV list call returns at most 1,000 keys. These tests store more than
// that for one user, so the notes span two pages.
const FILLER = 1_000;
const TOTAL = FILLER + 3;

let token = "";
let otherToken = "";

/** Writes a note straight to KV, the way create_note stores it. */
async function putNote(prefix: string, summary: NoteSummary) {
  await env.NOTES.put(`${prefix}${summary.id}`, JSON.stringify({ ...summary, body: "Seeded for the pagination test." }), {
    metadata: summary,
  });
}

beforeAll(async () => {
  const owner = await signUp("pages-owner");
  token = await connect(owner.cookie);
  const { prefix } = noteKeys({ userId: owner.userId, orgId: await companyOf(owner.userId), role: "admin" });

  // KV lists keys in name order, so ids starting "note_a" fill the first page
  // and ids starting "note_z" land on the second.
  const filler = Array.from({ length: FILLER }, (_, i): NoteSummary => ({
    id: `note_a${String(i).padStart(7, "0")}`,
    account: "Karachi Foods",
    title: `Filler ${i}`,
    priority: "normal",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  }));
  const secondPage: NoteSummary[] = [
    // The newest note of all, so it must come first once the pages are merged.
    { id: "note_z0000001", account: "Peshawar Traders", title: "Newest", priority: "high", createdAt: "2026-12-31T00:00:00.000Z" },
    { id: "note_z0000002", account: "Peshawar Traders", title: "Older", priority: "low", createdAt: "2026-06-01T00:00:00.000Z" },
    { id: "note_z0000003", account: "Quetta Mart", title: "Only one", priority: "normal", createdAt: "2026-06-02T00:00:00.000Z" },
  ];
  // In batches of 100, so the local KV isn't flooded with 1,003 writes at once.
  const all = [...filler, ...secondPage];
  for (let i = 0; i < all.length; i += 100) {
    await Promise.all(all.slice(i, i + 100).map((summary) => putNote(prefix, summary)));
  }

  // Another user in another company, to prove the merged pages stay in the owner's prefix.
  otherToken = await connect((await signUp("pages-other")).cookie);
}, 120_000); // writing 1,003 notes to local KV takes longer than the default 10 seconds

describe("notes across more than one KV page", () => {
  it("counts every matching note in total, not just the first page", async () => {
    const reply = await callTool(token, "list_notes", { limit: 50 });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent.total).toBe(TOTAL);
    expect(reply.structuredContent.notes).toHaveLength(50); // the limit still applies
  });

  it("sorts newest first across pages", async () => {
    const reply = await callTool(token, "list_notes", { limit: 3 });
    const ids = reply.structuredContent.notes.map((n: { id: string }) => n.id);
    // note_z0000001 is on the second page, but it is the newest.
    expect(ids[0]).toBe("note_z0000001");
    const dates = reply.structuredContent.notes.map((n: { createdAt: string }) => n.createdAt);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("filters by account across pages", async () => {
    const reply = await callTool(token, "list_notes", { account: "peshawar traders" });
    expect(reply.structuredContent.total).toBe(2);
    expect(reply.structuredContent.notes.map((n: { id: string }) => n.id)).toEqual(["note_z0000001", "note_z0000002"]);
  });

  it("lists every note as a resource, including the second page", async () => {
    const response = await mcp(token, "resources/list", {});
    expect(response.status).toBe(200);
    // `any` because the result is plain JSON; the test checks the fields it needs.
    const { result } = (await response.json()) as { result: any };
    const uris = result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toHaveLength(TOTAL);
    expect(uris).toContain("note://note_z0000003");
  });

  it("keeps another user's list empty", async () => {
    const reply = await callTool(otherToken, "list_notes", {});
    expect(reply.structuredContent.total).toBe(0);
  });
});
