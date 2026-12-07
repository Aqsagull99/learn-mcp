import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";

/** Two people with their own companies, both connected. */
async function twoUsers() {
  const sara = await signUp("sara");
  const ali = await signUp("ali");
  return {
    sara: { ...sara, token: await connect(sara.cookie) },
    ali: { ...ali, token: await connect(ali.cookie) },
  };
}

async function saveNote(token: string, title: string): Promise<string> {
  const result = await callTool(token, "create_note", { account: "Karachi Foods", title, body: `${title} body` });
  return result.structuredContent.note.id;
}

describe("tenant isolation: each user sees only their own notes", () => {
  it("does not let one user read, list or delete another user's note", async () => {
    const { sara, ali } = await twoUsers();
    const id = await saveNote(sara.token, "Sara's secret price");

    const read = await callTool(ali.token, "get_note", { id });
    expect(read.isError).toBe(true);

    const listed = await callTool(ali.token, "list_notes");
    expect(listed.structuredContent.notes).toEqual([]);

    const deleted = await callTool(ali.token, "delete_note", { id });
    expect(deleted.isError).toBe(true);

    // Sara's note is untouched.
    const stillThere = await callTool(sara.token, "get_note", { id });
    expect(stillThere.structuredContent.note.title).toBe("Sara's secret price");
  });

  it("does not let one user read another user's note as a resource", async () => {
    const { sara, ali } = await twoUsers();
    const id = await saveNote(sara.token, "Sara's resource");
    const uri = `note://${id}`;

    const listed = await (await mcp(ali.token, "resources/list", {})).json<{ result: { resources: { uri: string }[] } }>();
    expect(listed.result.resources.map((r) => r.uri)).not.toContain(uri);

    const read = await (await mcp(ali.token, "resources/read", { uri }, uri)).json<{ result: { contents: { text: string }[] } }>();
    expect(read.result.contents[0].text).toContain("No note with id");
  });

  it("keeps a member's notes apart from an admin's in the same company", async () => {
    const { sara, ali } = await twoUsers();
    // Make Ali a member of Sara's company, and connect him to it.
    const company = await companyOf(sara.userId);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(ali.userId).run();
    await env.DB.prepare(
      `insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`,
    )
      .bind(crypto.randomUUID(), company, ali.userId, Date.now())
      .run();
    const aliInCompany = await connect(ali.cookie);

    await saveNote(sara.token, "Admin's own note");
    const listed = await callTool(aliInCompany, "list_notes");
    expect(listed.structuredContent.notes).toEqual([]);
  });

  it("stores every note under its owner's company and user prefix", async () => {
    const { sara } = await twoUsers();
    const id = await saveNote(sara.token, "Where am I stored?");
    const key = `org:${await companyOf(sara.userId)}:user:${sara.userId}:note:${id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });
});

describe("roles", () => {
  it("lets an admin list the company's members", async () => {
    const { sara } = await twoUsers();
    const result = await callTool(sara.token, "list_company_members");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.members).toHaveLength(1);
    expect(result.structuredContent.members[0].role).toBe("admin");
  });

  it("refuses a member with a clear 403 error", async () => {
    const { ali } = await twoUsers();
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(ali.userId).run();

    const result = await callTool(ali.token, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  });

  it("does not accept a company or user id as tool input", async () => {
    const { ali, sara } = await twoUsers();
    const id = await saveNote(sara.token, "Not yours");
    // Extra arguments are ignored: the tools only read the identity from the token.
    const result = await callTool(ali.token, "get_note", { id, orgId: await companyOf(sara.userId), userId: sara.userId });
    expect(result.isError).toBe(true);
  });
});
