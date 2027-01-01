import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  envelopeOf,
  resolveTenant,
  type TenantContext,
  TenantError,
  tenantEnvelopeSchema,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";
import { companyOf, signUp } from "../oauth";

const ctx = (orgId = "org_a", userId = "user_1"): TenantContext =>
  Object.freeze({ orgId, userId, role: "member", tier: "shared", requestId: "req_1" });

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ctx(), "settings")).toBe("org:org_a:settings");
    expect(tenantKey(ctx(), "cache", "sales", "2026-01")).toBe("org:org_a:cache:sales:2026-01");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(ctx("org_a"), "settings")).not.toBe(tenantKey(ctx("org_b"), "settings"));
  });

  it("refuses a part that could pose as another level of the key", () => {
    // Without this, "x:org:org_b" could make a key that looks like it names another company.
    expect(() => tenantKey(ctx(), "x:org:org_b")).toThrow("must not contain ':'");
    expect(() => tenantKey(ctx(), "")).toThrow("non-empty");
  });

  it("needs at least one part, and a company", () => {
    expect(() => tenantKey(ctx())).toThrow("at least one part");
    expect(() => tenantKey(ctx(""), "settings")).toThrow("orgId");
  });

  it("refuses a key longer than Workers KV allows", () => {
    expect(() => tenantKey(ctx(), "x".repeat(600))).toThrow("512 bytes");
  });
});

describe("tenantObjectName", () => {
  it("names one person's object inside their company", () => {
    expect(tenantObjectName(ctx("org_a", "user_1"))).toBe("org:org_a:user:user_1");
  });

  it("names a company-wide object by the company alone", () => {
    expect(tenantObjectName(ctx("org_a", "user_1"), "company")).toBe("org:org_a");
  });

  it("gives the same person different objects in different companies", () => {
    expect(tenantObjectName(ctx("org_a", "user_1"))).not.toBe(tenantObjectName(ctx("org_b", "user_1")));
  });

  it("refuses ids that could pose as another level of the name", () => {
    expect(() => tenantObjectName(ctx("org_a:user:x"))).toThrow("must not contain ':'");
    expect(() => tenantObjectName(ctx("org_a", ""))).toThrow("userId");
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, the user and the request, and nothing else", () => {
    expect(envelopeOf({ ...ctx(), role: "admin", tier: "enterprise" })).toEqual({ orgId: "org_a", userId: "user_1", requestId: "req_1" });
  });

  it("parses an envelope and refuses one with missing or extra fields", () => {
    const envelope = envelopeOf(ctx());
    expect(tenantEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
    expect(tenantEnvelopeSchema.safeParse({ orgId: "org_a", userId: "user_1" }).success).toBe(false);
    // A role travelling with the work would be trusted later; it must be re-read instead.
    expect(tenantEnvelopeSchema.safeParse({ ...envelope, role: "admin" }).success).toBe(false);
  });
});

describe("resolveTenant", () => {
  it("builds a frozen context from the token and the membership table", async () => {
    const sara = await signUp("sara");
    const orgId = await companyOf(sara.userId);
    const tenant = await resolveTenant(env.DB, { sub: sara.userId, org_id: orgId }, "req_42");
    expect(tenant).toEqual({ orgId, userId: sara.userId, role: "admin", tier: "shared", requestId: "req_42" });
    expect(Object.isFrozen(tenant)).toBe(true);
  });

  it("answers 401 when the token names no user or no company", async () => {
    for (const claims of [{ sub: "user_1" }, { org_id: "org_a" }, { sub: "", org_id: "org_a" }, { sub: "user_1", org_id: 7 }]) {
      const error = await resolveTenant(env.DB, claims, "req").catch((e: unknown) => e);
      expect(error, JSON.stringify(claims)).toBeInstanceOf(TenantError);
      expect((error as TenantError).status).toBe(401);
    }
  });

  it("answers 403 for a company the user doesn't belong to", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    const error = await resolveTenant(env.DB, { sub: ali.userId, org_id: await companyOf(sara.userId) }, "req").catch((e: unknown) => e);
    expect((error as TenantError).status).toBe(403);
  });

  it("reads the tier from the tenants table, shared when there is no row", async () => {
    const sara = await signUp("sara");
    const orgId = await companyOf(sara.userId);
    const claims = { sub: sara.userId, org_id: orgId };
    expect((await resolveTenant(env.DB, claims, "req")).tier).toBe("shared");

    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_TEST')`)
      .bind(orgId)
      .run();
    expect((await resolveTenant(env.DB, claims, "req")).tier).toBe("enterprise");
  });

  it("refuses a tenants row that breaks the tier rules", async () => {
    const sara = await signUp("sara");
    const orgId = await companyOf(sara.userId);
    const insert = (tier: string, binding: string | null) =>
      env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, ?, ?)`)
        .bind(orgId, tier, binding)
        .run()
        .then(() => "inserted", (e: Error) => e.message);
    expect(await insert("enterprise", null)).toContain("CHECK");
    expect(await insert("shared", "HYPERDRIVE_TEST")).toContain("CHECK");
    expect(await insert("gold", null)).toContain("CHECK");
  });

  it("reads a plain member as a member, from the table and not the token", async () => {
    const sara = await signUp("sara");
    const orgId = await companyOf(sara.userId);
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(sara.userId).run();
    // A role claim in the token is ignored: only the membership table decides.
    expect((await resolveTenant(env.DB, { sub: sara.userId, org_id: orgId, role: "admin" }, "req")).role).toBe("member");
  });

  it("treats any admin role in a list of roles as admin", async () => {
    const sara = await signUp("sara");
    const orgId = await companyOf(sara.userId);
    await env.DB.prepare(`update "member" set "role" = 'member,admin' where "userId" = ?`).bind(sara.userId).run();
    expect((await resolveTenant(env.DB, { sub: sara.userId, org_id: orgId }, "req")).role).toBe("admin");
  });
});
