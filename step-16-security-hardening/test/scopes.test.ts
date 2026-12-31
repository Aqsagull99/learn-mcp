import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { ALL_SCOPES, SCOPES, withoutCredentials } from "../src/scopes";
import { callTool, companyOf, connect, FULL_SCOPE, mcp, ORIGIN, signUp } from "./oauth";

// Tokens and scopes (step 16, risk 3 in SECURITY.md): who a token was made for,
// how long it lives, and what it lets the connected app do.

const ADMIN_TOOLS = ["add_policy_document", "approve_report", "bulk_import_orders", "invite_member", "list_company_members", "remove_member", "update_company_playbook", "update_company_settings"];
const WRITE_TOOLS = ["add_to_draft", "clear_draft", "create_order", "generate_sales_report", "start_sales_report", "submit_draft"];

let person: Awaited<ReturnType<typeof signUp>>;
let orgId: string;
let readOnly: string;

beforeAll(async () => {
  person = await signUp("scopes");
  orgId = await companyOf(person.userId);
  readOnly = await connect(person.cookie, `openid ${SCOPES.read}`);
});

/** A token signed with this server's own key, with some claims changed: only the claims can be wrong. */
async function signedToken(change: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const auth = createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
  const payload = { iss: `${ORIGIN}/api/auth`, aud: `${ORIGIN}/mcp`, sub: person.userId, azp: "test-client", org_id: orgId, scope: ALL_SCOPES.join(" "), iat: now, exp: now + 600, ...change };
  const { token } = await auth.api.signJWT({ body: { payload } });
  return token;
}

const callWith = async (token: string, name = "who_am_i") => {
  const response = await mcp(token, "tools/call", { name, arguments: {} }, name);
  return { status: response.status, challenge: response.headers.get("www-authenticate") ?? "", text: await response.text() };
};

describe("the token must be for this server, from this server, and still valid", () => {
  it("accepts a token with the right claims (control for the tests below)", async () => {
    expect((await callWith(await signedToken())).status).toBe(200);
  });

  it.each([
    ["another server's audience", { aud: "https://other.example/mcp" }],
    ["this origin, but not /mcp", { aud: ORIGIN }],
    ["no audience", { aud: undefined }],
    ["another issuer", { iss: "https://evil.example/api/auth" }],
    ["an expiry in the past", { iat: 1_700_000_000, exp: 1_700_000_600 }],
  ])("answers 401 with a challenge for %s", async (_name, change) => {
    const { status, challenge } = await callWith(await signedToken(change));
    expect(status).toBe(401);
    expect(challenge).toContain("resource_metadata=");
  });

  it("answers 401 with a challenge for a token with no company", async () => {
    const { status, challenge, text } = await callWith(await signedToken({ org_id: undefined }));
    expect(status).toBe(401);
    expect(challenge).toContain('error="invalid_token"');
    expect(text).toContain("Connect again");
  });

  it("names the scopes to ask for in the first 401, without offline_access", async () => {
    const response = await mcp(null, "tools/list", {});
    await response.text();
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(`scope="${ALL_SCOPES.join(" ")}"`);
    expect(challenge).not.toContain("offline_access");
  });

  it("gives access tokens that last one hour", async () => {
    const claims = JSON.parse(atob(readOnly.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(3600);
  });
});

describe("each tool needs its own scope", () => {
  it("lets a read-only app read, and refuses every other tool with 403 insufficient_scope", async () => {
    const list = JSON.parse(await (await mcp(readOnly, "tools/list", {})).text()).result.tools as { name: string }[];
    const refused: string[] = [];
    for (const { name } of list) {
      const { status, challenge } = await callWith(readOnly, name);
      if (status !== 403) continue;
      expect(challenge, name).toContain('error="insufficient_scope"');
      expect(challenge, name).toContain("resource_metadata=");
      expect(challenge, name).toContain(ADMIN_TOOLS.includes(name) ? `scope="${SCOPES.read} ${SCOPES.admin}"` : `scope="${SCOPES.read} ${SCOPES.write}"`);
      refused.push(name);
    }
    // A new tool that isn't read-only and has no scope would be missing here.
    expect(refused.sort()).toEqual([...ADMIN_TOOLS, ...WRITE_TOOLS].sort());
    expect(list.length).toBe(29);
  });

  it("refuses everything, even tools/list, to a token without the read scope", async () => {
    const token = await signedToken({ scope: `openid ${SCOPES.admin}` });
    const response = await mcp(token, "tools/list", {});
    await response.text();
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
  });

  it("covers the tasks and events methods, which aren't tools", async () => {
    for (const [method, needed] of [
      ["tasks/update", SCOPES.write],
      ["tasks/cancel", SCOPES.write],
      ["events/subscribe", SCOPES.webhooks],
      ["events/unsubscribe", SCOPES.webhooks],
    ]) {
      const response = await mcp(readOnly, method, {});
      await response.text();
      expect(response.status, method).toBe(403);
      expect(response.headers.get("www-authenticate"), method).toContain(needed);
    }
    const list = await mcp(readOnly, "events/list", {});
    await list.text();
    expect(list.status).toBe(200);
  });

  it("doesn't let the admin scope replace the admin role", async () => {
    const other = await signUp("scoped-member");
    const token = await connect(other.cookie, FULL_SCOPE);
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(other.userId).run();
    const result = await callTool(token, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only company admins");
  });

  it("refuses to give out a scope this server doesn't have", async () => {
    await expect(connect(person.cookie, `${SCOPES.read} stockroom:everything`)).rejects.toThrow("invalid_scope");
  });
});

describe("older clients and token passthrough", () => {
  it("checks scopes for a client on the 2025-11-25 protocol too", async () => {
    for (const [method, params] of [["tools/call", { name: "clear_draft", arguments: {} }], ["tasks/cancel", { taskId: crypto.randomUUID() }]] as const) {
      const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", authorization: `Bearer ${readOnly}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      await response.text();
      expect(response.status, method).toBe(403);
      expect(response.headers.get("www-authenticate"), method).toContain(SCOPES.write);
    }
  });

  it("takes the user's token out before any tool sees the request", async () => {
    const request = new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: "Bearer secret", dpop: "proof", cookie: "session=1", accept: "application/json" }, body: "{}" });
    const cleaned = withoutCredentials(request);
    expect([...cleaned.headers.keys()].sort()).toEqual(["accept", "content-type"].filter((name) => request.headers.has(name)));
    expect(await cleaned.text()).toBe("{}");
  });
});

describe("the consent page", () => {
  it("shows the address and permissions the app asked for", async () => {
    const html = await (await exports.default.fetch(`${ORIGIN}/consent`)).text();
    expect(html).toContain('asked.get("redirect_uri")');
    expect(html).toContain("a program on your own computer");
    for (const scope of ALL_SCOPES) expect(html).toContain(scope);
  });
});
