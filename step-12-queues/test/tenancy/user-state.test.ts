import { describe, expect, it } from "vitest";
import { type TenantContext, tenantObjectName } from "../../src/tenant";
import { ownerOf, userStateFor } from "../../src/user-state";

// The same person id in two companies: ids are only unique per company in
// principle, and a user who belongs to two companies has one id in both.
const ctx = (orgId: string, userId = "user_1"): TenantContext =>
  Object.freeze({ orgId, userId, role: "member", tier: "shared", requestId: "req_1" });

/**
 * The error a Durable Object call ends with, or null. A call on a stub returns
 * an RPC promise; catching it here, at once, stops its rejection from also
 * surfacing as an unhandled one.
 */
const failureOf = (call: Promise<unknown>): Promise<unknown> => call.then(
  () => null,
  (error: unknown) => error,
);

const inAcme = ctx("org_acme");
const inBeta = ctx("org_beta");

describe("UserState naming", () => {
  it("names the object after the company and the user", () => {
    expect(tenantObjectName(inAcme)).toBe("org:org_acme:user:user_1");
    expect(tenantObjectName(inBeta)).toBe("org:org_beta:user:user_1");
  });

  it("gives the same user id in two companies two different objects", () => {
    const acme = userStateFor(inAcme);
    const beta = userStateFor(inBeta);
    expect(acme.id.equals(beta.id)).toBe(false);
  });

  it("gives the same person in the same company the same object on every call", () => {
    expect(userStateFor(inAcme).id.equals(userStateFor(ctx("org_acme")).id)).toBe(true);
  });
});

describe("UserState ownership", () => {
  it("records each company's owner in its own object", async () => {
    expect(await userStateFor(inAcme).owner(ownerOf(inAcme))).toEqual({ orgId: "org_acme", userId: "user_1" });
    expect(await userStateFor(inBeta).owner(ownerOf(inBeta))).toEqual({ orgId: "org_beta", userId: "user_1" });
  });

  it("refuses a caller from another company, even with the same user id", async () => {
    const acme = userStateFor(ctx("org_owner_check"));
    await acme.owner(ownerOf(ctx("org_owner_check")));
    // Only a bug in how a name is built could send this call here; the object refuses it anyway.
    const error = await failureOf(acme.owner(ownerOf(ctx("org_intruder"))));
    expect(String(error)).toContain("belongs to another person or company");
  });

  it("refuses another user in the same company", async () => {
    const mine = userStateFor(ctx("org_same", "user_owner"));
    await mine.owner(ownerOf(ctx("org_same", "user_owner")));
    const error = await failureOf(mine.owner(ownerOf(ctx("org_same", "user_other"))));
    expect(String(error)).toContain("belongs to another person or company");
  });
});
