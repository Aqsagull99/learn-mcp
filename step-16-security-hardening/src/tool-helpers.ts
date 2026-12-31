import { z } from "zod";
import { HIDDEN_TEXT_MESSAGE, noHiddenText } from "./untrusted";

/** A value in a result row. Numbers and text only, so the result stays plain JSON. */
export const cell = z.union([z.string(), z.number(), z.null()]);
export const rowSchema = z.record(z.string(), cell);
export type Row = z.infer<typeof rowSchema>;

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A recoverable error the model can read and act on, instead of a thrown exception. */
export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** The refusal for a member who calls an admin-only tool. The role was read from the database on this request. */
export const adminsOnly = (what: string) =>
  toolError(`403 Forbidden: only company admins can ${what}. Ask an admin of your company.`);

/**
 * A problem with what the user asked for (an unknown customer, say), found
 * while the tool runs. Thrown inside a transaction it rolls everything back,
 * and safely() turns it into a tool error with this exact message, which says
 * what to change.
 */
export class ToolInputError extends Error {}

/** Runs a database call, turning a failure into an error the model can explain to the user. */
export async function safely<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    if (error instanceof ToolInputError) return { ok: false as const, error: toolError(error.message) };
    // No rows in logs or errors (book lesson 19.10). Postgres puts row values in
    // an error's detail ("Key (org_id, email)=(...) already exists"), and its
    // message can quote them too, so the log keeps only what names the problem:
    // the error code and which constraint or table. The model gets a short,
    // fixed message with nothing from the database in it.
    const pgError = error as Error & { code?: string; constraint?: string; table?: string };
    console.error(
      JSON.stringify({ event: "sales_tool_error", code: pgError.code ?? "unknown", constraint: pgError.constraint, table: pgError.table }),
    );
    return { ok: false as const, error: toolError("The sales database didn't answer just now. Try again in a moment.") };
  }
}

/** How many parameters a query uses ($1 ... $n). Postgres refuses extra ones. */
export const parameterCount = (sql: string) => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));

/** Rows as a short text table for the model, capped so a reply stays small. */
export function asText(rows: Row[], cap = 25): string {
  if (rows.length === 0) return "(no rows)";
  const shown = rows.slice(0, cap).map((row) => Object.entries(row).map(([k, v]) => `${k}: ${v}`).join(" · "));
  return shown.map((line) => `- ${line}`).join("\n") + (rows.length > cap ? `\n… and ${rows.length - cap} more` : "");
}

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-03-31.")
  // JavaScript reads 2026-02-30 as 2 March, so a real date is one that comes back the same.
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Not a real date.")
  .refine((value) => value >= "2000-01-01" && value <= "2100-12-31", "Use a date from 2000 to 2100.");

/** Text to search for: trimmed, with a length range and nothing hidden in it. */
export const searchText = (min: number, max: number, tooShort: string, tooLong: string) =>
  z.string().trim().min(min, tooShort).max(max, tooLong).refine(noHiddenText, HIDDEN_TEXT_MESSAGE);

/** The error for 'from' after 'to', shared by every tool with a date range. */
export function dateRangeError(from?: string, to?: string) {
  return from && to && from > to ? toolError(`'from' (${from}) is after 'to' (${to}). Swap them and try again.`) : null;
}
