import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { databaseFor, type TenantContext, withDedicatedDatabase } from "../../src/tenant";
import { seedSales } from "../fixture";
import { callTool, companyOf, connect, signUp } from "../oauth";
import { asDedicatedOwnerFor, asOwnerFor } from "../test-env";

// The tenant router (step 7, instruction 4): shared-tier companies use the
// shared database, an enterprise company uses its own (HYPERDRIVE_ACME, the
// stockroom_acme database on the test branch), and no tool can tell which.

const enterprise = (orgId = "org_big"): TenantContext =>
  Object.freeze({ orgId, userId: "user_1", role: "member", tier: "enterprise", requestId: "req" });

/** Puts a company on a tier, as the operator would. */
async function setTier(orgId: string, tier: "shared" | "enterprise", binding: string | null = null) {
  await env.DB.prepare(`delete from "tenants" where "org_id" = ?`).bind(orgId).run();
  if (tier === "enterprise") {
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', ?)`)
      .bind(orgId, binding)
      .run();
  }
}

const ordersIn = (asOwner: typeof asOwnerFor, orgId: string) =>
  asOwner(orgId, async (client) => (await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0].n);

describe("databaseFor", () => {
  it("sends a shared-tier company to the shared database", () => {
    expect(databaseFor({ ...enterprise(), tier: "shared" })).toBe(env.HYPERDRIVE.connectionString);
  });

  it("sends an enterprise company to its own database", () => {
    const url = databaseFor(withDedicatedDatabase(enterprise(), "HYPERDRIVE_ACME"));
    expect(url).toBe(env.HYPERDRIVE_ACME.connectionString);
    expect(url).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("fails closed for a missing, malformed or unknown binding, and never falls back to the shared database", () => {
    expect(() => databaseFor(enterprise())).toThrow("no valid database binding");
    for (const binding of ["HYPERDRIVE", "DB", "BETTER_AUTH_SECRET", "hyperdrive_acme", "HYPERDRIVE_ACME;x"]) {
      expect(() => databaseFor(withDedicatedDatabase(enterprise(), binding)), binding).toThrow("no valid database binding");
    }
    expect(() => databaseFor(withDedicatedDatabase(enterprise(), "HYPERDRIVE_NOT_THERE"))).toThrow("not configured on this Worker");
  });

  it("gives no dedicated database to a shared-tier company", () => {
    expect(() => withDedicatedDatabase({ ...enterprise(), tier: "shared" }, "HYPERDRIVE_ACME")).toThrow("Only an enterprise company");
  });
});

describe("an enterprise company", () => {
  it("reads its sales from its own database, through the same tools", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    await setTier(company, "enterprise", "HYPERDRIVE_ACME");
    await seedSales(company, "dedicated");
    const token = await connect(sara.cookie);

    const answer = await callTool(token, "answer_business_question", { question: "average_order_value" });
    expect(answer.structuredContent.rows[0].orders).toBe(3);
    const listed = await callTool(token, "list_orders");
    expect(listed.structuredContent.matching.orders).toBe(3);
    // Nothing of this company is in the shared database.
    expect(await ordersIn(asOwnerFor, company)).toBe(0);
  });

  it("writes new orders to its own database only", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    await setTier(company, "enterprise", "HYPERDRIVE_ACME");
    await seedSales(company, "dedicated");
    const token = await connect(sara.cookie);

    const order = await callTool(token, "create_order", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 2 }] });
    expect(order.isError).toBeFalsy();
    expect(await ordersIn(asDedicatedOwnerFor, company)).toBe(4);
    expect(await ordersIn(asOwnerFor, company)).toBe(0);
  });

  it("sees the shared database again when moved back to the shared tier, on the very next call", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    await setTier(company, "enterprise", "HYPERDRIVE_ACME");
    await seedSales(company, "dedicated");
    const token = await connect(sara.cookie);
    expect((await callTool(token, "list_orders")).structuredContent.matching.orders).toBe(3);

    // Its rows were never copied to the shared database, so there it has none.
    await setTier(company, "shared");
    expect((await callTool(token, "list_orders")).structuredContent.matching.orders).toBe(0);
  });

  it("gets an error, not the shared database, when its binding is wrong", async () => {
    const sara = await signUp("sara");
    const company = await companyOf(sara.userId);
    // Data in the shared database that a fallback would wrongly show.
    await seedSales(company, "shared");
    await setTier(company, "enterprise", "HYPERDRIVE_NOT_THERE");
    const token = await connect(sara.cookie);

    const result = await callTool(token, "list_orders");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("HYPERDRIVE");
  });
});

describe("two companies on different tiers", () => {
  it("never see each other's rows", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    const big = await companyOf(sara.userId);
    const small = await companyOf(ali.userId);
    await setTier(big, "enterprise", "HYPERDRIVE_ACME");
    await seedSales(big, "dedicated");
    await seedSales(small, "shared");
    const saraToken = await connect(sara.cookie);
    const aliToken = await connect(ali.cookie);

    // Both have three orders, each in its own database.
    expect((await callTool(saraToken, "list_orders")).structuredContent.matching.orders).toBe(3);
    expect((await callTool(aliToken, "list_orders")).structuredContent.matching.orders).toBe(3);
    // And neither company has a row in the other's database.
    expect(await ordersIn(asOwnerFor, big)).toBe(0);
    expect(await ordersIn(asDedicatedOwnerFor, small)).toBe(0);
  });
});

describe("tools don't know their tier", () => {
  it("has no tier, binding or connection logic in any tool file", () => {
    // Only the tenant module (and db.ts below it) may know where a company's data lives.
    const sources = import.meta.glob("../../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const toolFiles = Object.entries(sources).filter(([file]) => /(-tools|questions|tool-helpers)\.ts$/.test(file));
    expect(toolFiles.length).toBeGreaterThanOrEqual(5);
    const knows = toolFiles.flatMap(([file, source]) =>
      [...source.matchAll(/\b(tier|enterprise|HYPERDRIVE\w*|databaseFor|inTenantTransaction|withClient|connectionString)\b/gi)].map(
        (m) => `${file}: ${m[0]}`,
      ),
    );
    expect(knows).toEqual([]);
  });
});
