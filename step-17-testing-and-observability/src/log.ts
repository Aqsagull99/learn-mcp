/*
 * The only file that writes to the log (step 16, risks 12 and 13 in
 * SECURITY.md). test/secrets.test.ts fails if another file in src/ calls console.
 *
 * Rules: ids, codes and counts only. Never a token, a password, a connection
 * string, a tool's arguments, a customer's details or an error's own text,
 * because databases and libraries quote values in their messages.
 */

type Level = "log" | "warn" | "error";

/** A second lock, in case a value with a secret or an email in it is ever passed by mistake. */
const SECRET_SHAPES = [
  /\bBearer\s+\S+/gi,
  /\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, // a signed token (JWT)
  /\bwhsec_\S+/g, // a webhook signing secret
  /\bpostgres(ql)?:\/\/\S+/gi, // a database connection string
  /\bv1\.[\w-]{8,}\.[\w.-]+/g, // a sealed confirmation
  /[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/g, // an email address
];

export const redact = (text: string) => SECRET_SHAPES.reduce((clean, shape) => clean.replace(shape, "[removed]"), text);

/** Writes one JSON line: { event, ...fields }. */
export function log(event: string, fields: Record<string, unknown> = {}, level: Level = "log"): void {
  const clean = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typeof value === "string" ? redact(value) : value]));
  console[level](JSON.stringify({ event, ...clean }));
}

/** What may be logged about an error: its code ("23505", "ECONNREFUSED") or its class name, never its message. */
export function errorCode(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  const plain = (value: unknown) => /^\w{1,60}$/.test(String(value ?? ""));
  return plain(code) ? String(code) : plain(name) ? String(name) : "unknown";
}
