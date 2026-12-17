import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import { connectorUrl, ownerUrl } from "./test-env";

/** Runs one statement as the connector role and returns "ok" or Postgres's error message. */
const asConnector = (sql: string) =>
  withClient(connectorUrl, (client) => client.query(sql).then(() => "ok", (e: Error) => e.message));

describe("the connector role the Worker uses", () => {
  it("is the role behind the Worker's HYPERDRIVE binding", async () => {
    const rows = await withClient(connectorUrl, async (client) => (await client.query<{ u: string }>("select current_user as u")).rows);
    expect(rows[0].u).toBe("stockroom_connector");
  });

  it("has no BYPASSRLS and no other power over the database", async () => {
    // Read as the owner, so the check doesn't depend on what the connector may see.
    const rows = await withClient(ownerUrl, async (client) =>
      (
        await client.query(
          `select rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication,
                  (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships
           from pg_roles r where rolname = 'stockroom_connector'`,
        )
      ).rows,
    );
    expect(rows).toHaveLength(1);
    // BYPASSRLS would skip every row-level security policy (prompt 6).
    expect(rows[0].rolbypassrls).toBe(false);
    expect(rows[0]).toMatchObject({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
    // Not in neon_superuser or any other group it could inherit rights from.
    expect(rows[0].memberships).toBe(0);
  });

  it("can read the business tables", async () => {
    for (const table of ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"]) {
      expect(await asConnector(`select count(*) from ${table}`), table).toBe("ok");
    }
  });

  it("can't change the schema", async () => {
    expect(await asConnector("create table public.sneaky (id int)")).toContain("permission denied");
    expect(await asConnector("alter table public.orders add column sneaky int")).toMatch(/must be owner|permission denied/);
    expect(await asConnector("drop table public.order_items")).toMatch(/must be owner|permission denied/);
  });

  it("can't update, delete or truncate business rows", async () => {
    expect(await asConnector("update public.products set list_price = 1")).toContain("permission denied");
    expect(await asConnector("delete from public.orders")).toContain("permission denied");
    expect(await asConnector("truncate public.order_items")).toContain("permission denied");
  });

  it("can't reach the migration history or the other staging tables", async () => {
    expect(await asConnector("select * from public.schema_migrations")).toContain("permission denied");
    expect(await asConnector("select * from staging.sales_1nf")).toContain("permission denied");
  });
});
