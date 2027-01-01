import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "http://localhost:8787";
let nextIp = 1;

function post(path: string, body: unknown, cookie = "", ip = `192.0.2.${nextIp++}`) {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    // A different address per call, so the rate limit does not interfere.
    headers: { "content-type": "application/json", origin: ORIGIN, cookie, "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
}

async function signUp(name: string) {
  const response = await post("/api/auth/sign-up/email", {
    name,
    email: `${name}@example.com`,
    password: `test-only-${name}-pass`,
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { userId: JSON.parse(text).user.id as string, cookie };
}

describe("sign-up and companies", () => {
  it("gives each new user a company of their own, as its admin", async () => {
    const [sara, ali] = [await signUp("sara"), await signUp("ali")];
    const { results } = await env.DB.prepare("select userId, organizationId, role from member").all();
    const of = (id: string) => results.filter((row) => row.userId === id);

    expect(of(sara.userId)).toHaveLength(1);
    expect(of(ali.userId)).toHaveLength(1);
    expect(of(sara.userId)[0].role).toBe("admin");
    expect(of(sara.userId)[0].organizationId).not.toBe(of(ali.userId)[0].organizationId);
  });

  it("starts every session in that company and never creates a second one", async () => {
    const { userId } = await signUp("hina");
    const again = await post("/api/auth/sign-in/email", { email: "hina@example.com", password: "test-only-hina-pass" });
    await again.text();
    expect(again.status).toBe(200);

    const members = await env.DB.prepare("select organizationId from member where userId = ?").bind(userId).all();
    const sessions = await env.DB.prepare("select activeOrganizationId from session where userId = ?").bind(userId).all();
    expect(members.results).toHaveLength(1);
    expect(sessions.results).toHaveLength(2);
    for (const row of sessions.results) {
      expect(row.activeOrganizationId).toBe(members.results[0].organizationId);
    }
  });

  it("stores a hash, never the password", async () => {
    const { userId } = await signUp("omar");
    const row = await env.DB.prepare("select password from account where userId = ?").bind(userId).first<{ password: string }>();
    expect(row?.password).toBeTruthy();
    expect(row?.password).not.toContain("test-only-omar-pass");
  });

  it("keeps membership changes closed over HTTP, even for an admin", async () => {
    const { cookie } = await signUp("bilal");
    for (const path of ["create", "invite-member", "accept-invitation", "update-member-role", "remove-member", "delete"]) {
      const response = await post(`/api/auth/organization/${path}`, {}, cookie);
      await response.text();
      expect(response.status, path).toBe(404);
    }
    const list = await exports.default.fetch(`${ORIGIN}/api/auth/organization/list`, { headers: { cookie } });
    expect(list.status).toBe(200);
    expect(await list.json()).toHaveLength(1);
  });

  it("refuses a user who tries to switch to someone else's company", async () => {
    const [a, b] = [await signUp("ayesha"), await signUp("zain")];
    const other = await env.DB.prepare("select organizationId from member where userId = ?").bind(b.userId).first();
    const response = await post("/api/auth/organization/set-active", { organizationId: other?.organizationId }, a.cookie);
    await response.text();
    expect(response.status).toBe(403);
  });

  it("slows down repeated sign-in attempts from one address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const body = { email: "nobody@example.com", password: "wrong-password-1" };
      const response = await post("/api/auth/sign-in/email", body, "", "198.51.100.7");
      await response.text();
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
  });
});

describe("OAuth discovery", () => {
  it("tells clients where to sign in for /mcp", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [`${ORIGIN}/api/auth`],
    });
  });

  it("publishes the sign-in server's metadata", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ client_id_metadata_document_supported: true });
  });

  it("asks for a token on /mcp", async () => {
    const response = await post("/mcp", {});
    await response.text();
    expect(response.status).toBe(401);
  });
});
