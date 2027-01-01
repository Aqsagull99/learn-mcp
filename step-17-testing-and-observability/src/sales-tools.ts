import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { COMPARISON_NAMES, COMPARISONS, QUESTION_NAMES, QUESTIONS } from "./questions";
import { forTenant, type TenantContext } from "./tenant";
import { asText, dateRangeError, isoDate, parameterCount, READ_ONLY, type Row, rowSchema, safely } from "./tool-helpers";
import { NEEDS } from "./scopes";

// The tables describe_schema explains. A fixed list, so it never reaches outside the design.
const SCHEMA_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

// describe_schema's queries. Exported, like every query a tool runs, so
// test/query-check.test.ts can run each one as a role that skips row-level
// security and prove its own org_id filter is there.

/** The design itself (no company rows): columns of the five tables. $1 the table names. */
export const SCHEMA_COLUMNS_SQL = `
  select table_name,
         column_name || ' ' || data_type || case when is_nullable = 'NO' then ' not null' else '' end as column
  from information_schema.columns
  where table_schema = 'public' and table_name = any($1::text[])
  order by table_name, ordinal_position`;

/** The design itself (no company rows): keys and checks of the five tables. $1 the table names. */
export const SCHEMA_CONSTRAINTS_SQL = `
  select rel.relname as table_name, pg_get_constraintdef(con.oid) as definition
  from pg_constraint con
  join pg_class rel     on rel.oid = con.conrelid
  join pg_namespace nsp on nsp.oid = rel.relnamespace
  where nsp.nspname = 'public' and rel.relname = any($1::text[]) and con.contype in ('p', 'f', 'u', 'c')
  order by rel.relname, con.contype desc, con.conname`;

/** Row counts for the caller's company. One fixed statement: table names are never built from input. $1 company. */
export const SCHEMA_COUNTS_SQL = `
  select (select count(*) from customers   where org_id = $1)::int as customers,
         (select count(*) from categories  where org_id = $1)::int as categories,
         (select count(*) from products    where org_id = $1)::int as products,
         (select count(*) from orders      where org_id = $1)::int as orders,
         (select count(*) from order_items where org_id = $1)::int as order_items`;

/**
 * The three read-only sales tools. Every query is fixed SQL in src/questions.ts
 * or here, filtered by the caller's company, which comes from the verified
 * token. No tool takes a company id, and none accepts SQL. Each runs through
 * forTenant(), so row-level security filters it a second time.
 */
export function registerSalesTools(server: McpServer, ctx: TenantContext): void {
  const { orgId } = ctx;
  const run = <T>(work: (client: Client) => Promise<T>) => forTenant(ctx, work, { readOnly: true });

  server.registerTool(
    "describe_schema",
    {
      scopeChallenge: NEEDS.read,
      title: "Describe the sales database",
      description:
        "Describe the design of the company's sales database: its five tables (customers, categories, products, " +
        "orders, order_items), their columns, primary keys, foreign keys and other constraints, and how many rows " +
        "the signed-in user's company has in each. Use it when the user asks how the data is organized, what a " +
        "table holds, or how tables are linked. It returns no sales figures: use answer_business_question for those.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.string()).describe("Each column as 'name type', with 'not null' where it applies."),
            constraints: z.array(z.string()).describe("Primary key, foreign keys, unique and check rules."),
            rowsInMyCompany: z.number(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const result = await safely(() =>
        run(async (client) => {
          const columns = await client.query<{ table_name: string; column: string }>(SCHEMA_COLUMNS_SQL, [SCHEMA_TABLES]);
          const constraints = await client.query<{ table_name: string; definition: string }>(SCHEMA_CONSTRAINTS_SQL, [SCHEMA_TABLES]);
          const counts = await client.query<Record<(typeof SCHEMA_TABLES)[number], number>>(SCHEMA_COUNTS_SQL, [orgId]);
          return SCHEMA_TABLES.map((table) => ({
            table,
            columns: columns.rows.filter((r) => r.table_name === table).map((r) => r.column),
            constraints: constraints.rows.filter((r) => r.table_name === table).map((r) => r.definition),
            rowsInMyCompany: counts.rows[0][table],
          }));
        }),
      );
      if (!result.ok) return result.error;

      const tables = result.value;
      const text = tables
        .map((t) => `${t.table} (${t.rowsInMyCompany} rows)\n  columns: ${t.columns.join(", ")}\n  rules: ${t.constraints.join("; ")}`)
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      scopeChallenge: NEEDS.read,
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions from the signed-in user's company sales, optionally for a date range. " +
        "Pick the question that matches what the user asked: " +
        QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].description})`).join("; ") +
        ". Amounts are in the company's currency. If none of the ten fits, say so instead of picking a close one. " +
        // Three of the ten are also what get_sales_summary charts: send those there, so the user gets the chart.
        "For revenue by month, the top products or the best customers, prefer get_sales_summary, which shows the " +
        "same numbers as a chart; to see individual orders, use list_orders, which shows them as a table.",
      inputSchema: z
        .object({
          question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
          from: isoDate.optional().describe("Only count orders on or after this date, for example 2026-01-01."),
          to: isoDate.optional().describe("Only count orders on or before this date, for example 2026-03-31."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(5)
            .describe("For top, best, largest and inactive lists: how many rows to return, 1 to 20. Defaults to 5."),
        })
        .strict(),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(rowSchema),
      }),
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      const rangeError = dateRangeError(from, to);
      if (rangeError) return rangeError;

      const { title, sql } = QUESTIONS[question];
      const values = [orgId, from ?? null, to ?? null, limit].slice(0, parameterCount(sql));
      const result = await safely(() => run(async (client) => (await client.query<Row>(sql, values)).rows));
      if (!result.ok) return result.error;

      const rows = result.value;
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
      return {
        content: [{ type: "text", text: `${title}${period}:\n${asText(rows)}` }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, rows },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      scopeChallenge: NEEDS.read,
      title: "Compare the flat spreadsheet with the normalized tables",
      description:
        "Ask the same question of the company's old flat sales spreadsheet (staging.flat_sales) and of the normalized " +
        "tables, and show where the answers differ and why. Use it when the user asks why the database was normalized, " +
        "why the old spreadsheet gave wrong or contradictory answers (for example a customer with two cities), or what " +
        "an update, insert or delete anomaly is. Comparisons: " +
        COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].title})`).join("; ") +
        ".",
      inputSchema: z
        .object({ comparison: z.enum(COMPARISON_NAMES).describe("Which comparison to run.") })
        .strict(),
      outputSchema: z.object({
        comparison: z.string(),
        title: z.string(),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        differences: z.array(z.string()),
        explanation: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ comparison }) => {
      const { title, explanation, flatSql, normalizedSql } = COMPARISONS[comparison];
      const result = await safely(() =>
        run(async (client) => ({
          flat: (await client.query<Row>(flatSql, [orgId])).rows,
          normalized: (await client.query<Row>(normalizedSql, [orgId])).rows,
        })),
      );
      if (!result.ok) return result.error;

      const { flat, normalized } = result.value;
      const differences = findDifferences(comparison, flat, normalized);
      const text =
        `${title}\n\nFlat spreadsheet:\n${asText(flat)}\n\nNormalized tables:\n${asText(normalized)}\n\n` +
        `Differences:\n${differences.length ? differences.map((d) => `- ${d}`).join("\n") : "- none"}\n\nWhy: ${explanation}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { comparison, title, flat, normalized, differences, explanation },
      };
    },
  );
}

/** Plain-language differences between the two answers, so the model doesn't have to work them out. */
function findDifferences(comparison: keyof typeof COMPARISONS, flat: Row[], normalized: Row[]): string[] {
  if (comparison === "total_revenue") {
    const flatRow = flat[0] ?? {};
    const flatRevenue = Number(flatRow.revenue ?? 0);
    const realRevenue = Number(normalized[0]?.revenue ?? 0);
    if (flatRevenue === realRevenue) return [];
    return [
      `The flat table totals ${flatRevenue.toFixed(2)}, the normalized tables ${realRevenue.toFixed(2)}: ` +
        `${(realRevenue - flatRevenue).toFixed(2)} is missing because ${flatRow.rows_skipped} row(s) list several products in one cell.`,
    ];
  }

  if (comparison === "units_by_product") {
    const flatUnits = new Map(flat.map((r) => [String(r.product), Number(r.units)]));
    return normalized
      .filter((r) => (flatUnits.get(String(r.product)) ?? 0) !== Number(r.units))
      .map((r) => `${r.product}: ${flatUnits.get(String(r.product)) ?? 0} units in the flat table, ${r.units} in the normalized tables.`);
  }

  // customer_cities
  return flat
    .filter((r) => Number(r.city_count) > 1)
    .map((r) => {
      const now = normalized.find((n) => n.customer === r.customer);
      return `${r.customer} has ${r.city_count} cities in the flat table (${r.cities}); the customers table stores one: ${now?.cities ?? "unknown"}.`;
    });
}
