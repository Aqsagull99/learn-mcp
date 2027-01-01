import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, companyOf, connect, mcp, ORIGIN, signUp } from "../oauth";
import { asDedicatedOwnerFor, asOwnerFor } from "../test-env";

// Company tools (step 7, instruction 5): list_my_companies, settings in Neon
// cached in KV, and admin-only invite_member and remove_member, with the
// invitee accepting on a signed-in page.

const emailOf = async (userId: string) =>
  (await env.DB.prepare('select "email" from "user" where "id" = ?').bind(userId).first<string>("email")) ?? "";

const verifyEmail = (userId: string) => env.DB.prepare('update "user" set "emailVerified" = 1 where "id" = ?').bind(userId).run();

const demote = (userId: string) => env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(userId).run();

/** Posts to the accept endpoint as a browser on this site would. */
async function accept(cookie: string | null, invitationId: string, origin: string | null = ORIGIN) {
  const response = await exports.default.fetch(`${ORIGIN}/accept-invitation`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
    body: JSON.stringify({ invitationId }),
  });
  return { status: response.status, body: (await response.json()) as { message: string; companyName?: string } };
}

const invitationIdFrom = (acceptUrl: string) => new URL(acceptUrl).searchParams.get("id") ?? "";

const FULL_SETTINGS = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 };

describe("list_my_companies", () => {
  it("lists the caller's companies, marks this connection's, and says how to switch", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    // Ali also joins Sara's company; his token still speaks for his own.
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), await companyOf(sara.userId), ali.userId, Date.now())
      .run();
    const token = await connect(ali.cookie);
    const current = (await callTool(token, "who_am_i")).structuredContent.orgId;

    const result = await callTool(token, "list_my_companies");
    expect(result.structuredContent.companies).toHaveLength(2);
    expect(result.structuredContent.companies.filter((c: { current: boolean }) => c.current)).toHaveLength(1);
    expect(result.content[0].text).toContain("connect again");
    // Listing never changes the company the token speaks for.
    expect((await callTool(token, "who_am_i")).structuredContent.orgId).toBe(current);
  });
});

describe("company settings", () => {
  it("says a new company has no settings yet, without an error or a default", async () => {
    const sara = await signUp("sara");
    const result = await callTool(await connect(sara.cookie), "get_company_settings");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.settings).toBeNull();
    expect(result.content[0].text).toContain("no settings yet");
  });

  it("needs all three settings the first time, then accepts a partial change", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    const first = await callTool(token, "update_company_settings", { currency: "PKR" });
    expect(first.isError).toBe(true);
    expect(first.content[0].text).toContain("all three");

    expect((await callTool(token, "update_company_settings", FULL_SETTINGS)).isError).toBeFalsy();
    const changed = await callTool(token, "update_company_settings", { sales_threshold: 75000 });
    expect(changed.structuredContent.settings).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 75000 });
    expect(changed.structuredContent.settings.updated_by).toBe(sara.userId);
  });

  it("refuses bad values with a message the model can act on", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    for (const bad of [{ currency: "rupees" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, {}]) {
      expect((await callTool(token, "update_company_settings", bad)).isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("lets every member read the settings but only an admin change them", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    await callTool(token, "update_company_settings", FULL_SETTINGS);
    await demote(sara.userId);

    const refused = await callTool(token, "update_company_settings", { currency: "USD" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403");
    expect((await callTool(token, "get_company_settings")).structuredContent.settings.currency).toBe("PKR");
  });

  it("caches them in KV under the company's key, and clears the cache on update", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    const key = `org:${company}:settings`;
    const token = await connect(sara.cookie);
    await callTool(token, "update_company_settings", FULL_SETTINGS);
    expect(await env.SETTINGS_CACHE.get(key)).toBeNull();

    await callTool(token, "get_company_settings");
    expect(await env.SETTINGS_CACHE.get(key, "json")).toMatchObject(FULL_SETTINGS);

    await callTool(token, "update_company_settings", { currency: "USD" });
    expect(await env.SETTINGS_CACHE.get(key)).toBeNull();
    expect((await callTool(token, "get_company_settings")).structuredContent.settings.currency).toBe("USD");
  });

  it("ignores a cached copy that isn't valid settings and reads Neon instead", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    const token = await connect(sara.cookie);
    await callTool(token, "update_company_settings", FULL_SETTINGS);
    await env.SETTINGS_CACHE.put(`org:${company}:settings`, JSON.stringify({ currency: "XXX" }));
    expect((await callTool(token, "get_company_settings")).structuredContent.settings.currency).toBe("PKR");
  });

  it("keeps each company's settings, in Neon and in KV, to that company", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    const saraToken = await connect(sara.cookie);
    const aliToken = await connect(ali.cookie);
    await callTool(saraToken, "update_company_settings", FULL_SETTINGS);
    await callTool(saraToken, "get_company_settings");

    expect((await callTool(aliToken, "get_company_settings")).structuredContent.settings).toBeNull();
    expect(await env.SETTINGS_CACHE.get(`org:${await companyOf(ali.userId)}:settings`)).toBeNull();
    // Neon holds a row for Sara's company only. (The owner role skips row-level
    // security, so these counts filter by company themselves.)
    const rowsFor = (orgId: string) =>
      asOwnerFor(orgId, async (client) =>
        (await client.query<{ n: number }>("select count(*)::int as n from company_settings where org_id = $1", [orgId])).rows[0].n,
      );
    expect(await rowsFor(await companyOf(sara.userId))).toBe(1);
    expect(await rowsFor(await companyOf(ali.userId))).toBe(0);
  });

  it("stores an enterprise company's settings in its own database", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`)
      .bind(company)
      .run();
    const token = await connect(sara.cookie);
    expect((await callTool(token, "update_company_settings", FULL_SETTINGS)).isError).toBeFalsy();

    const rows = (asOwner: typeof asOwnerFor) =>
      asOwner(company, async (client) =>
        (await client.query<{ n: number }>("select count(*)::int as n from company_settings where org_id = $1", [company])).rows[0].n,
      );
    expect(await rows(asDedicatedOwnerFor)).toBe(1);
    expect(await rows(asOwnerFor)).toBe(0);
  });
});

describe("invite_member and accepting an invitation", () => {
  it("is admins only", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    await demote(sara.userId);
    for (const [tool, args] of [
      ["invite_member", { email: "new@example.com" }],
      ["remove_member", { email: "new@example.com" }],
    ] as const) {
      const result = await callTool(token, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0].text, tool).toContain("403 Forbidden");
    }
  });

  it("returns a link to share, renews it when inviting again, and refuses an existing member", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    const first = await callTool(token, "invite_member", { email: "New.Person@Example.com" });
    expect(first.structuredContent).toMatchObject({ email: "new.person@example.com", role: "member", renewed: false });
    expect(first.structuredContent.acceptUrl).toMatch(new RegExp(`^${ORIGIN}/accept-invitation\\?id=`));
    expect(first.content[0].text).toContain("No email was sent");

    const again = await callTool(token, "invite_member", { email: "new.person@example.com", role: "admin" });
    expect(again.structuredContent).toMatchObject({ role: "admin", renewed: true, acceptUrl: first.structuredContent.acceptUrl });

    const self = await callTool(token, "invite_member", { email: await emailOf(sara.userId) });
    expect(self.isError).toBe(true);
    expect(self.content[0].text).toContain("already a member");
  });

  it("is accepted only by a signed-in user whose verified email matches it", async () => {
    const sara = await signUp("sara");
    const hina = await signUp("hina");
    const bilal = await signUp("bilal");
    const saraCompany = await companyOf(sara.userId);
    const invited = await callTool(await connect(sara.cookie), "invite_member", { email: await emailOf(hina.userId) });
    const id = invitationIdFrom(invited.structuredContent.acceptUrl);

    // No session, or a request from another site: refused before anything is read.
    expect((await accept(null, id)).status).toBe(401);
    expect((await accept(hina.cookie, id, "https://evil.example")).status).toBe(403);
    expect((await accept(hina.cookie, id, null)).status).toBe(403);

    // The right person, but the email isn't verified: this server can't prove it.
    const unverified = await accept(hina.cookie, id);
    expect(unverified.status).toBe(403);
    expect(unverified.body.message).toContain("isn't verified");

    // Someone else, even verified, gets the same reply as for an id that doesn't exist.
    await verifyEmail(bilal.userId);
    const wrong = await accept(bilal.cookie, id);
    const missing = await accept(bilal.cookie, "no-such-invitation");
    expect(wrong).toEqual(missing);
    expect(wrong.status).toBe(404);

    await verifyEmail(hina.userId);
    const joined = await accept(hina.cookie, id);
    expect(joined.status).toBe(200);
    expect(joined.body.message).toContain("connect again");
    const row = await env.DB.prepare('select "role" from "member" where "userId" = ? and "organizationId" = ?')
      .bind(hina.userId, saraCompany)
      .first<string>("role");
    expect(row).toBe("member");

    // Used once only.
    expect((await accept(hina.cookie, id)).status).toBe(404);
  });

  it("refuses an expired invitation", async () => {
    const sara = await signUp("sara");
    const hina = await signUp("hina");
    await verifyEmail(hina.userId);
    const invited = await callTool(await connect(sara.cookie), "invite_member", { email: await emailOf(hina.userId) });
    const id = invitationIdFrom(invited.structuredContent.acceptUrl);
    await env.DB.prepare('update "invitation" set "expiresAt" = ? where "id" = ?').bind(Date.now() - 1000, id).run();
    expect((await accept(hina.cookie, id)).status).toBe(404);
  });

  it("refuses an invitation whose sender was removed or demoted since, and removing them cancels it", async () => {
    const boss = await signUp("inv-boss");
    const company = await companyOf(boss.userId);
    const verified = async (name: string) => {
      const person = await signUp(name);
      await env.DB.prepare('update "user" set "emailVerified" = 1 where "id" = ?').bind(person.userId).run();
      return person;
    };
    const setRole = (userId: string, role: string) =>
      env.DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind(role, userId, company).run();
    const sender = await signUp("inv-sender");
    await env.DB.prepare(`update "member" set "organizationId" = ?, "role" = 'admin' where "userId" = ?`).bind(company, sender.userId).run();
    const senderToken = await connect(sender.cookie);
    const invite = async (person: { userId: string }) =>
      invitationIdFrom((await callTool(senderToken, "invite_member", { email: await emailOf(person.userId), role: "admin" })).structuredContent.acceptUrl);
    const [first, second] = [await verified("inv-first"), await verified("inv-second")];
    const [firstId, secondId] = [await invite(first), await invite(second)];

    await setRole(sender.userId, "member");
    expect((await accept(first.cookie, firstId)).status).toBe(404);
    // The same link works while its sender is an admin, so the refusal was about the sender.
    await setRole(sender.userId, "admin");
    expect((await accept(first.cookie, firstId)).status).toBe(200);

    const removed = await callTool(await connect(boss.cookie), "remove_member", { email: await emailOf(sender.userId) });
    expect(removed.isError, removed.content[0].text).toBeFalsy();
    expect(await env.DB.prepare('select "status" from "invitation" where "id" = ?').bind(secondId).first("status")).toBe("canceled");
    expect((await accept(second.cookie, secondId)).status).toBe(404);
  });

  it("serves the accept page with the same strict headers as the sign-in pages", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/accept-invitation?id=x`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await response.text();
  });
});

describe("remove_member", () => {
  /** Sara (admin) and Hina, a member of Sara's company only, connected to it. */
  async function saraAndHina() {
    const sara = await signUp("sara");
    const hina = await signUp("hina");
    const company = await companyOf(sara.userId);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(hina.userId).run();
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), company, hina.userId, Date.now())
      .run();
    return { sara, hina, company, saraToken: await connect(sara.cookie), hinaToken: await connect(hina.cookie) };
  }

  it("ends the removed member's access on their next call, and deletes their tokens for the company", async () => {
    const { hina, company, saraToken, hinaToken } = await saraAndHina();
    expect((await callTool(hinaToken, "who_am_i")).structuredContent.orgId).toBe(company);

    const removed = await callTool(saraToken, "remove_member", { email: await emailOf(hina.userId) });
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent.role).toBe("member");

    const next = await mcp(hinaToken, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings");
    expect(next.status).toBe(403);
    await next.text();
    const refreshTokens = await env.DB.prepare('select count(*) as n from "oauthRefreshToken" where "userId" = ? and "referenceId" = ?')
      .bind(hina.userId, company)
      .first<number>("n");
    expect(refreshTokens).toBe(0);
  });

  it("won't remove the caller, and gives one reply for an unknown email and another company's member", async () => {
    const { sara, saraToken } = await saraAndHina();
    const self = await callTool(saraToken, "remove_member", { email: await emailOf(sara.userId) });
    expect(self.isError).toBe(true);
    expect(self.content[0].text).toContain("can't remove yourself");

    const outsider = await signUp("outsider");
    const other = await callTool(saraToken, "remove_member", { email: await emailOf(outsider.userId) });
    const unknown = await callTool(saraToken, "remove_member", { email: "nobody@example.com" });
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toBe(unknown.content[0].text);
    // The outsider is still in their own company.
    expect(await companyOf(outsider.userId)).toBeTruthy();
  });
});
