import { log, serverFault } from "./log";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type ImportMessage, ImportInputError, IMPORT_COLUMNS, MAX_CSV_CHARS, MAX_IMPORT_ROWS, planImport, type RejectedRow, sendGroups, toMessages } from "./import-shapes";
import { CREATES } from "./order-tools";
import { writeLimit } from "./rate-limit";
import { envelopeOf, forTenant, type TenantContext } from "./tenant";
import { adminsOnly, READ_ONLY, safely, toolError } from "./tool-helpers";
import { NEEDS } from "./scopes";
import { traced } from "./trace";
import { confirm, confirmationToken } from "./confirm";

/** How many rejected rows the reply lists; the rest are counted (get_import_status has them all). */
const REJECTED_SHOWN = 20;

/** A new import, queued. $1 company, $2 import, $3 user, $4 rows, $5 orders. */
export const INSERT_IMPORT_SQL = `
  insert into imports (org_id, import_id, created_by, total_rows, total_orders)
  values ($1, $2::uuid, $3, $4, $5)`;

/** Rows rejected while reading the CSV, recorded at once. $1 company, $2 import, then one array per column. */
export const INSERT_REJECTED_ROWS_SQL = `
  insert into import_rows (org_id, import_id, row_no, order_ref, outcome, reason)
  select $1, $2::uuid, r.row_no, r.order_ref, 'failed', r.reason
  from unnest($3::int[], $4::text[], $5::text[]) as r(row_no, order_ref, reason)`;

/** Stops an import that couldn't be queued. $1 company, $2 import, $3 reason. */
export const REFUSE_IMPORT_SQL = `
  update imports set status = 'refused', refused_reason = $3
  where org_id = $1 and import_id = $2::uuid and status = 'queued'`;

const rejectedRowSchema = z.object({ row: z.number().int(), reason: z.string() });

const bulkImportOutput = z.object({
  import_id: z.string().describe("Pass this to get_import_status to follow the import."),
  rows: z.number().int().describe("Data rows in the CSV."),
  orders_queued: z.number().int().describe("Orders sent to be imported in the background."),
  rows_queued: z.number().int(),
  rows_rejected: z.number().int().describe("Rows that will not be imported, found while reading the CSV."),
  rejected: z.array(rejectedRowSchema).describe(`The first ${REJECTED_SHOWN} rejected rows and why.`),
  messages: z.number().int().describe("Queue messages the orders were sent in (about 50 rows each)."),
});

/** Sends every message, in groups that fit one sendBatch call. */
async function sendAll(messages: ImportMessage[]): Promise<void> {
  await traced("queue.send", { "messaging.destination.name": "order-imports", "messaging.batch.message_count": messages.length }, async () => {
    for (const group of sendGroups(messages)) {
      await env.ORDER_IMPORTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const })));
    }
  });
}

export function registerImportTools(server: McpServer, ctx: TenantContext): void {
  const { orgId } = ctx;

  server.registerTool(
    "bulk_import_orders",
    {
      scopeChallenge: NEEDS.admin,
      title: "Import orders from a CSV",
      description:
        "Admins only. Imports many past orders at once from CSV text, in the background. " +
        `The first row must be exactly: ${IMPORT_COLUMNS.join(",")}. ` +
        "One row is one order line: rows with the same order_ref become one order, and must share its order_date (YYYY-MM-DD, not in the future) and customer (exact name or email). " +
        `quantity is a whole number; unit_price is the price paid, or empty to use today's list price. At most ${MAX_IMPORT_ROWS} rows and ${MAX_CSV_CHARS.toLocaleString("en-US")} characters: split bigger files. ` +
        "Imported orders can't be edited or deleted, so it asks the user to confirm first. " +
        "It then answers at once with an import_id while the orders are written in the background. Rows that can't be read are rejected right away, with the reason; " +
        "unknown customers or products are found later. Call get_import_status with the import_id to see progress and every failed row. " +
        "Use create_order for a single new order instead.",
      inputSchema: z
        .object({
          csv: z
            .string()
            .min(1, "Send the CSV text.")
            .max(MAX_CSV_CHARS, `At most ${MAX_CSV_CHARS.toLocaleString("en-US")} characters in one import. Split the file and import each part.`)
            .describe(`The whole CSV file as text, header first: ${IMPORT_COLUMNS.join(",")}`),
          confirmation_token: confirmationToken,
        })
        .strict(),
      outputSchema: bulkImportOutput,
      // It adds orders and changes nothing that exists, so it isn't destructive.
      // Sending the same CSV twice imports it twice, so it isn't idempotent.
      annotations: CREATES,
    },
    async (args, req) => {
      const { csv } = args;
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      // The role was read from the database on this request (src/tenant.ts).
      if (ctx.role !== "admin") return adminsOnly("import orders in bulk");

      let plan;
      try {
        plan = planImport(csv);
      } catch (error) {
        if (error instanceof ImportInputError) return toolError(`Nothing was imported: ${error.message}`);
        throw error;
      }

      if (plan.orders.length > 0) {
        const rows = plan.orders.reduce((n, o) => n + o.lines.length, 0);
        const dates = plan.orders.map((o) => o.orderDate).sort();
        const message =
          `This records ${plan.orders.length} order(s) (${rows} of ${plan.totalRows} rows) dated ${dates[0]} to ${dates[dates.length - 1]} in your company's sales. ` +
          "Recorded orders can't be edited or deleted, and importing the same file twice records them twice.";
        const stop = await confirm(ctx, req, { tool: "bulk_import_orders", args, message, word: "import" });
        if (stop) return stop;
      }

      const importId = crypto.randomUUID();
      const messages = toMessages(plan.orders, importId, envelopeOf(ctx));

      // Record the import and its rejected rows first, in one transaction: the
      // consumer refuses a message whose import isn't in the company's database.
      const recorded = await safely(() =>
        forTenant(ctx, async (client) => {
          await client.query(INSERT_IMPORT_SQL, [orgId, importId, ctx.userId, plan.totalRows, plan.orders.length]);
          if (plan.rejected.length > 0) {
            await client.query(INSERT_REJECTED_ROWS_SQL, [
              orgId,
              importId,
              plan.rejected.map((r: RejectedRow) => r.row),
              plan.rejected.map((r: RejectedRow) => r.orderRef),
              plan.rejected.map((r: RejectedRow) => r.reason.slice(0, 300)),
            ]);
          }
        }),
      );
      if (!recorded.ok) return recorded.error;

      if (messages.length > 0) {
        try {
          await sendAll(messages);
        } catch (error) {
          log("import_queue_error", { orgId, importId, code: serverFault(error) }, "error");
          // Stop the import, so any message that did get through writes nothing.
          await safely(() =>
            forTenant(ctx, (client) =>
              client.query(REFUSE_IMPORT_SQL, [orgId, importId, "The orders couldn't be sent to the background queue. Nothing more will be imported; start the import again."]),
            ),
          );
          return toolError(`The import ${importId} couldn't be started: the background queue didn't answer. Nothing was imported. Try again in a minute.`);
        }
      }

      const rowsQueued = plan.orders.reduce((n, o) => n + o.lines.length, 0);
      const summary = {
        import_id: importId,
        rows: plan.totalRows,
        orders_queued: plan.orders.length,
        rows_queued: rowsQueued,
        rows_rejected: plan.rejected.length,
        rejected: plan.rejected.slice(0, REJECTED_SHOWN).map((r) => ({ row: r.row, reason: r.reason })),
        messages: messages.length,
      };

      const lines = [
        plan.orders.length > 0
          ? `Import ${importId} started: ${plan.orders.length} order(s) (${rowsQueued} of ${plan.totalRows} rows) are being imported in the background.`
          : `Import ${importId}: none of the ${plan.totalRows} rows can be imported, so nothing was queued.`,
      ];
      if (plan.rejected.length > 0) {
        lines.push(`${plan.rejected.length} row(s) were rejected while reading the CSV:`);
        lines.push(...summary.rejected.map((r) => `- ${r.reason}`));
        if (plan.rejected.length > REJECTED_SHOWN) lines.push(`- ...and ${plan.rejected.length - REJECTED_SHOWN} more.`);
      }
      if (plan.orders.length > 0) lines.push(`Call get_import_status with import_id ${importId} to follow it until it finishes.`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: summary };
    },
  );
}

/** How many failed rows get_import_status lists one by one; above this it summarizes them by reason. */
const FAILURES_SHOWN = 20;
/** With many failures: the first rows listed, and the most common reasons counted. */
const FAILURES_SAMPLED = 10;
const REASONS_SHOWN = 10;

/**
 * One of the caller's own imports: the one named, or their latest. $1 company,
 * $2 user, $3 import id or null. created_by = $2 keeps another admin's imports
 * out, and row-level security keeps other companies' out.
 */
export const FIND_IMPORT_SQL = `
  select import_id::text as import_id, total_rows, total_orders, status, refused_reason, created_at
  from imports
  where org_id = $1 and created_by = $2 and ($3::uuid is null or import_id = $3::uuid)
  order by created_at desc
  limit 1`;

/** Progress so far. $1 company, $2 import. */
export const IMPORT_COUNTS_SQL = `
  select count(*) filter (where outcome = 'imported')::int as imported,
         count(*) filter (where outcome = 'failed')::int as failed,
         count(distinct order_id)::int as orders
  from import_rows
  where org_id = $1 and import_id = $2::uuid`;

/** The first failed rows. $1 company, $2 import, $3 how many. */
export const IMPORT_FAILURES_SQL = `
  select row_no, reason
  from import_rows
  where org_id = $1 and import_id = $2::uuid and outcome = 'failed'
  order by row_no
  limit $3`;

/**
 * Failed rows grouped by reason, most common first, for an import with many.
 * Every reason starts "row N: ", which is cut off so equal reasons group.
 * $1 company, $2 import, $3 how many reasons.
 */
export const IMPORT_FAILURE_SUMMARY_SQL = `
  select regexp_replace(reason, '^row [0-9]+: ', '') as reason, count(*)::int as rows, min(row_no)::int as first_row
  from import_rows
  where org_id = $1 and import_id = $2::uuid and outcome = 'failed'
  group by 1
  order by 2 desc, 3
  limit $3`;

const importStatusOutput = z.object({
  import_id: z.string(),
  state: z
    .enum(["running", "finished", "refused"])
    .describe("running: rows are still being imported. finished: every row was imported or failed. refused: the import was stopped; see refused_reason."),
  finished: z.boolean().describe("True when nothing more will change: finished or refused."),
  started_at: z.string(),
  rows_total: z.number().int(),
  rows_imported: z.number().int(),
  rows_failed: z.number().int(),
  rows_pending: z.number().int().describe("Rows with no outcome yet. Rows still pending on a refused import will not be imported."),
  orders_imported: z.number().int(),
  refused_reason: z.string().nullable(),
  failures: z
    .array(rejectedRowSchema)
    .describe(`Failed rows and why: all of them up to ${FAILURES_SHOWN}, otherwise the first ${FAILURES_SAMPLED}.`),
  failure_summary: z
    .array(z.object({ reason: z.string(), rows: z.number().int(), first_row: z.number().int() }))
    .describe(`Only when more than ${FAILURES_SHOWN} rows failed: the ${REASONS_SHOWN} most common reasons, with how many rows each.`),
});
type ImportStatus = z.infer<typeof importStatusOutput>;

interface ImportRecord {
  import_id: string;
  total_rows: number;
  status: "queued" | "refused";
  refused_reason: string | null;
  created_at: Date;
}

/** Reads one of the caller's imports and its progress, in one read-only transaction. */
async function readImportStatus(ctx: TenantContext, importId: string | null): Promise<ImportStatus | null> {
  return forTenant(
    ctx,
    async (client) => {
      const found = (await client.query<ImportRecord>(FIND_IMPORT_SQL, [ctx.orgId, ctx.userId, importId])).rows[0];
      if (!found) return null;
      const id = found.import_id;
      const counts = (await client.query<{ imported: number; failed: number; orders: number }>(IMPORT_COUNTS_SQL, [ctx.orgId, id])).rows[0];
      const many = counts.failed > FAILURES_SHOWN;
      const failures = (
        await client.query<{ row_no: number; reason: string }>(IMPORT_FAILURES_SQL, [ctx.orgId, id, many ? FAILURES_SAMPLED : FAILURES_SHOWN])
      ).rows.map((r) => ({ row: r.row_no, reason: r.reason }));
      const summary = many
        ? (await client.query<{ reason: string; rows: number; first_row: number }>(IMPORT_FAILURE_SUMMARY_SQL, [ctx.orgId, id, REASONS_SHOWN])).rows
        : [];

      const done = counts.imported + counts.failed;
      const state = found.status === "refused" ? "refused" : done >= found.total_rows ? "finished" : "running";
      return {
        import_id: id,
        state,
        finished: state !== "running",
        started_at: new Date(found.created_at).toISOString(),
        rows_total: found.total_rows,
        rows_imported: counts.imported,
        rows_failed: counts.failed,
        rows_pending: Math.max(0, found.total_rows - done),
        orders_imported: counts.orders,
        refused_reason: found.refused_reason,
        failures,
        failure_summary: summary,
      };
    },
    { readOnly: true },
  );
}

/** A short text version of the status, for the model and for clients that don't read structured content. */
function statusText(s: ImportStatus): string {
  const head = {
    running: `Import ${s.import_id} is still running: ${s.rows_imported + s.rows_failed} of ${s.rows_total} rows done, ${s.rows_pending} to go. Check again in a few seconds.`,
    finished: `Import ${s.import_id} is finished: ${s.rows_imported} of ${s.rows_total} rows imported as ${s.orders_imported} order(s), ${s.rows_failed} failed.`,
    refused: `Import ${s.import_id} was stopped: ${s.refused_reason ?? "no reason recorded"} ${s.rows_imported} row(s) were imported before it stopped, ${s.rows_failed} failed, and ${s.rows_pending} will not be imported.`,
  }[s.state];
  const lines = [head];
  if (s.failure_summary.length > 0) {
    lines.push(`${s.rows_failed} rows failed. The most common reasons:`);
    lines.push(...s.failure_summary.map((r) => `- ${r.rows} row(s), first row ${r.first_row}: ${r.reason}`));
  } else if (s.failures.length > 0) {
    lines.push("Failed rows:", ...s.failures.map((r) => `- ${r.reason}`));
  }
  if (s.rows_failed > 0 && s.finished) lines.push("Fix the failed rows and import just those rows again.");
  return lines.join("\n");
}

export function registerImportStatusTool(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "get_import_status",
    {
      scopeChallenge: NEEDS.read,
      title: "Check an order import",
      description:
        "Shows the progress of one of your own order imports (started with bulk_import_orders): rows imported, rows failed with the reason for each, " +
        "and whether it is finished. Give the import_id it returned, or leave it out for your latest import. " +
        "Only imports you started yourself are shown. When many rows failed, it lists the first ones and counts the rest by reason.",
      inputSchema: z
        .object({
          import_id: z.uuid("An import_id looks like 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed: the id bulk_import_orders returned.").optional()
            .describe("The import_id bulk_import_orders returned. Leave it out for your latest import."),
        })
        .strict(),
      outputSchema: importStatusOutput,
      annotations: READ_ONLY,
    },
    async ({ import_id }) => {
      const read = await safely(() => readImportStatus(ctx, import_id ?? null));
      if (!read.ok) return read.error;
      // The same answer whether the import doesn't exist or isn't the caller's: nothing to learn from it.
      if (!read.value) {
        return toolError(
          import_id
            ? `No import ${import_id} among the imports you started. Check the id, or leave it out to see your latest import.`
            : "You haven't started any order import yet. Use bulk_import_orders to start one.",
        );
      }
      return { content: [{ type: "text" as const, text: statusText(read.value) }], structuredContent: read.value };
    },
  );
}
