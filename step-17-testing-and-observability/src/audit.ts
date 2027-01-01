import { CONFIRMATION_META } from "./order-shapes";
import { log } from "./log";
import type { TenantContext } from "./tenant";

/**
 * The audit log (step 16, risk 5 in SECURITY.md): who did what, for which
 * company, when, and how it ended. One JSON line per action, in Workers Logs.
 *
 * It never holds a tool's arguments or its answer, so no customer, email,
 * token or secret can get in. To see what changed, take the requestId or the
 * time to the business tables, which store who made each order, import, report
 * and setting.
 */
export interface AuditEntry {
  orgId: string;
  /** A person's id, or a service identity such as "service:events" when no person is behind the work. */
  userId: string;
  /** Where the action came from: an MCP request, a queue or schedule, or one of our web pages. */
  via: "mcp" | "background" | "web";
  /** The tool's name, or the method or job when no tool is involved. */
  action: string;
  result: string;
  requestId: string;
  /** The connected app, from the verified token. */
  app?: string;
  ms?: number;
  /** Ids, counts and host names only. */
  details?: Record<string, string | number>;
}

export function audit({ details, ...entry }: AuditEntry): void {
  log("audit", { at: new Date().toISOString(), ...entry, ...details });
}

/** The parts of a JSON-RPC request the gate needs. Everything here is what the client sent, so nothing in it is trusted. */
export interface RpcRequest {
  id: string | number | null;
  method: string;
  /** Only for tools/call. */
  tool?: string;
}

/** A name from the client goes into the log only if it looks like one of ours, so nobody can write text of their own there. */
const nameOr = (value: unknown, shape: RegExp, otherwise: string) => (typeof value === "string" && shape.test(value) ? value : otherwise);

export function readRpc(body: unknown): RpcRequest {
  const { id, method, params } = (body ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown } };
  const known = nameOr(method, /^[a-z]+(\/[a-z_]+){0,2}$/i, "unknown");
  return {
    id: typeof id === "string" || typeof id === "number" ? id : null,
    method: known,
    ...(known === "tools/call" ? { tool: nameOr(params?.name, /^[a-z_]{1,64}$/, "unknown") } : {}),
  };
}

/** How a request ended, in one word, from the response we are about to send. */
export async function outcomeOf(response: Response): Promise<string> {
  // The scope check answers 403 before any tool runs.
  if (response.status === 403) return "missing_scope";
  if (response.status === 429) return "rate_limited";
  if (!response.headers.get("content-type")?.includes("application/json")) return response.ok ? "ok" : `http_${response.status}`;

  const { result, error } = (await response.clone().json().catch(() => ({}))) as {
    result?: { isError?: boolean; resultType?: string; content?: { text?: string }[]; _meta?: Record<string, unknown> };
    error?: { code?: number };
  };
  if (error) return `error_${Number(error.code)}`;
  if (result?.resultType === "input_required" || result?._meta?.[CONFIRMATION_META]) return "asked_to_confirm";
  if (result?.resultType === "task") return "started";
  if (result?.isError) {
    const text = result.content?.[0]?.text ?? "";
    if (text.startsWith("403 Forbidden")) return "forbidden";
    return text.startsWith("Rate limit reached") ? "rate_limited" : "refused";
  }
  return response.ok ? "ok" : `http_${response.status}`;
}

/** Runs one MCP request and writes its audit line, however it ends. */
export async function audited(ctx: TenantContext, app: string, rpc: RpcRequest, run: () => Promise<Response>): Promise<Response> {
  const started = Date.now();
  const write = (result: string) =>
    audit({ orgId: ctx.orgId, userId: ctx.userId, via: "mcp", action: rpc.tool ?? rpc.method, result, requestId: ctx.requestId, app, ms: Date.now() - started });
  try {
    const response = await run();
    write(await outcomeOf(response));
    return response;
  } catch (error) {
    write("crashed");
    throw error;
  }
}
