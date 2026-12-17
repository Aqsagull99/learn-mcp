import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type ImportMessage, ImportInputError, IMPORT_COLUMNS, MAX_CSV_CHARS, MAX_IMPORT_ROWS, planImport, type RejectedRow, sendGroups, toMessages } from "./import-shapes";
import { CREATES } from "./order-tools";
import { writeLimit } from "./rate-limit";
import { envelopeOf, forTenant, type TenantContext } from "./tenant";
import { adminsOnly, safely, toolError } from "./tool-helpers";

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
  for (const group of sendGroups(messages)) {
    await env.ORDER_IMPORTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const })));
  }
}

export function registerImportTools(server: McpServer, ctx: TenantContext): void {
  const { orgId } = ctx;

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Admins only. Imports many past orders at once from CSV text, in the background. " +
        `The first row must be exactly: ${IMPORT_COLUMNS.join(",")}. ` +
        "One row is one order line: rows with the same order_ref become one order, and must share its order_date (YYYY-MM-DD, not in the future) and customer (exact name or email). " +
        `quantity is a whole number; unit_price is the price paid, or empty to use today's list price. At most ${MAX_IMPORT_ROWS} rows and ${MAX_CSV_CHARS.toLocaleString("en-US")} characters: split bigger files. ` +
        "It answers at once with an import_id while the orders are written in the background. Rows that can't be read are rejected right away, with the reason; " +
        "unknown customers or products are found later. Call get_import_status with the import_id to see progress and every failed row. " +
        "Use create_order for a single new order instead.",
      inputSchema: z
        .object({
          csv: z
            .string()
            .min(1, "Send the CSV text.")
            .max(MAX_CSV_CHARS, `At most ${MAX_CSV_CHARS.toLocaleString("en-US")} characters in one import. Split the file and import each part.`)
            .describe(`The whole CSV file as text, header first: ${IMPORT_COLUMNS.join(",")}`),
        })
        .strict(),
      outputSchema: bulkImportOutput,
      // It adds orders and changes nothing that exists, so it isn't destructive.
      // Sending the same CSV twice imports it twice, so it isn't idempotent.
      annotations: CREATES,
    },
    async ({ csv }) => {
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
          console.error(JSON.stringify({ event: "import_queue_error", orgId, importId, message: String(error).slice(0, 200) }));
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
