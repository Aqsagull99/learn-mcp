import { tracing } from "cloudflare:workers";
import { errorCode } from "./log";

/*
 * The only file that makes spans. A log line says what happened; a trace says
 * where the time went, as spans inside one request (step 17, OBSERVABILITY.md).
 *
 * Cloudflare already makes a span for each fetch, D1, KV and Durable Object
 * call. Ours cover what it can't name: a tool call, a database transaction, a
 * queue message and a Workflow step.
 *
 * The log's rules hold here too: ids, codes, names from our own code and
 * counts only. Never an argument, a row, an email or an error's own text.
 */
export type Attributes = Record<string, string | number | boolean | undefined>;

/** Adds facts to the span while its work runs, for what is known only at the end. */
export type Note = (attributes: Attributes) => void;

/** Runs the work inside a span. A failure is marked with the error's code and thrown on, unchanged. */
export function traced<T>(name: string, attributes: Attributes, work: (note: Note) => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work((more) => void span.setAttributes(more));
    } catch (error) {
      // Not recordException(): it would keep the message, which can quote a row.
      span.setAttribute("error.type", errorCode(error)).setStatus({ code: "error" });
      throw error;
    }
  });
}
