import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, companyOf, connect, mcp, ORIGIN, signUp } from "./oauth";

describe("/mcp requires sign-in", () => {
  it("answers 401 without a token and says where to sign in", async () => {
    const response = await mcp(null, "tools/list", {});
    await response.text();
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("rejects a made-up token", async () => {
    const response = await mcp("not-a-real-token", "tools/list", {});
    await response.text();
    expect(response.status).toBe(401);
  });

  it("serves the sign-in, company and consent pages", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      const response = await exports.default.fetch(`${ORIGIN}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      await response.text();
    }
  });
});

describe("a signed-in connection", () => {
  it("knows the user, their company and their role, all from the token", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);

    const result = await callTool(token, "who_am_i");
    expect(result.structuredContent).toEqual({ userId: sara.userId, orgId: await companyOf(sara.userId), role: "admin", tier: "shared" });
  });

  it("sees a demotion on the very next call", async () => {
    const ali = await signUp("ali");
    const token = await connect(ali.cookie);
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(ali.userId).run();

    const result = await callTool(token, "who_am_i");
    expect(result.structuredContent.role).toBe("member");
  });

  it("is refused once the user is removed from the company", async () => {
    const hina = await signUp("hina");
    const token = await connect(hina.cookie);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(hina.userId).run();

    const response = await mcp(token, "tools/call", { name: "who_am_i", arguments: {} }, "who_am_i");
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});

describe("closed management endpoints", () => {
  it("does not let a signed-in user create or list OAuth clients", async () => {
    const { cookie } = await signUp("bilal");
    for (const path of ["/oauth2/create-client", "/oauth2/get-clients"]) {
      const response = await exports.default.fetch(`${ORIGIN}/api/auth${path}`, {
        method: path.endsWith("create-client") ? "POST" : "GET",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: path.endsWith("create-client") ? JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) : undefined,
      });
      await response.text();
      expect(response.status, path).toBe(404);
    }
  });
});
