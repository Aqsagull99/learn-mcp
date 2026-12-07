import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { withClient } from "./db";
import type { Identity } from "./identity";
import { COMPARISON_NAMES, COMPARISONS, QUESTION_NAMES, QUESTIONS } from "./questions";
import { tenantOf } from "./tenant";

/** A value in a result row. Numbers and text only, so the result stays plain JSON. */
const cell = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cell);
type Row = z.infer<typeof rowSchema>;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A recoverable error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Runs a database call, turning a failure into an error the model can explain to the user. */
async function safely<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    // The full error goes to the logs; the model gets a short, safe message.
    console.error(JSON.stringify({ event: "sales_tool_error", message: (error as Error).message }));
    return { ok: false as const, error: toolError("The sales database didn't answer just now. Try again in a moment.") };
  }
}

/** How many parameters a query uses ($1 ... $n). Postgres refuses extra ones. */
const parameterCount = (sql: string) => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));

/** Rows as a short text table for the model, capped so a reply stays small. */
function asText(rows: Row[]): string {
  if (rows.length === 0) return "(no rows)";
  const shown = rows.slice(0, 25).map((row) => Object.entries(row).map(([k, v]) => `${k}: ${v}`).join(" · "));
  return shown.map((line) => `- ${line}`).join("\n") + (rows.length > 25 ? `\n… and ${rows.length - 25} more` : "");
}

// The tables describe_schema explains. A fixed list, so it never reaches outside the design.
const SCHEMA_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-03-31.")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Not a real date.");

/**
 * The three read-only sales tools. Every query is fixed SQL in src/questions.ts
 * or here, filtered by the caller's company, which comes from the verified
 * token. No tool takes a company id, and none accepts SQL.
 */
export function registerSalesTools(server: McpServer, identity: Identity, databaseUrl: string): void {
  const { orgId } = tenantOf(identity);
  const run = <T>(work: (client: Client) => Promise<T>) => withClient(databaseUrl, work);

  server.registerTool(
    "describe_schema",
    {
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
          const columns = await client.query<{ table_name: string; column: string }>(
            `select table_name,
                    column_name || ' ' || data_type || case when is_nullable = 'NO' then ' not null' else '' end as column
             from information_schema.columns
             where table_schema = 'public' and table_name = any($1::text[])
             order by table_name, ordinal_position`,
            [SCHEMA_TABLES],
          );
          const constraints = await client.query<{ table_name: string; definition: string }>(
            `select rel.relname as table_name, pg_get_constraintdef(con.oid) as definition
             from pg_constraint con
             join pg_class rel     on rel.oid = con.conrelid
             join pg_namespace nsp on nsp.oid = rel.relnamespace
             where nsp.nspname = 'public' and rel.relname = any($1::text[]) and con.contype in ('p', 'f', 'u', 'c')
             order by rel.relname, con.contype desc, con.conname`,
            [SCHEMA_TABLES],
          );
          // One fixed statement with the company as its only parameter. Table names are never built from input.
          const counts = await client.query<Record<(typeof SCHEMA_TABLES)[number], number>>(
            `select (select count(*) from customers   where org_id = $1)::int as customers,
                    (select count(*) from categories  where org_id = $1)::int as categories,
                    (select count(*) from products    where org_id = $1)::int as products,
                    (select count(*) from orders      where org_id = $1)::int as orders,
                    (select count(*) from order_items where org_id = $1)::int as order_items`,
            [orgId],
          );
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
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions from the signed-in user's company sales, optionally for a date range. " +
        "Pick the question that matches what the user asked: " +
        QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].description})`).join("; ") +
        ". Amounts are in the company's currency. If none of the ten fits, say so instead of picking a close one.",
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
      if (from && to && from > to) return toolError(`'from' (${from}) is after 'to' (${to}). Swap them and try again.`);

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
