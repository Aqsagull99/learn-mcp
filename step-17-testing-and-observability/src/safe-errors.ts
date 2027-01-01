import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { log, serverFault } from "./log";
import type { TenantContext } from "./tenant";
import { toolError } from "./tool-helpers";

/**
 * The last net for errors nobody expected (step 16, risk 13 in SECURITY.md).
 *
 * Left alone, the SDK sends a thrown error's own message to the client, and
 * that text can hold a database address or a row's values. This wraps every
 * tool and method registered after it: the caller gets a fixed sentence with
 * the request's id, and the log gets the same id with the error's code.
 * A ProtocolError is an answer we wrote on purpose, so it passes through.
 */
export function hideUnexpectedErrors(server: McpServer, ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): void {
  type Handler = (...args: unknown[]) => unknown;
  const message = `Something went wrong on the server, and the work may not have finished. Check before trying again. Reference: ${ctx.requestId}`;
  const report = (name: string, error: unknown) =>
    log("unexpected_error", { name, code: serverFault(error), orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId }, "error");

  // Both SDK methods are overloaded generics; the wrappers pass everything but the handler through unchanged.
  const registerTool = server.registerTool.bind(server) as unknown as (name: string, config: object, handler: Handler) => unknown;
  server.registerTool = ((name: string, config: object, handler: Handler) =>
    registerTool(name, config, async (...args) => {
      try {
        return await handler(...args);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        report(name, error);
        return toolError(message);
      }
    })) as unknown as McpServer["registerTool"];

  const lowLevel = server.server;
  const setHandler = lowLevel.setRequestHandler.bind(lowLevel) as unknown as (method: string, ...rest: unknown[]) => void;
  lowLevel.setRequestHandler = ((method: string, ...rest: unknown[]) => {
    const handler = rest.pop() as Handler;
    setHandler(method, ...rest, async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        report(method, error);
        throw new ProtocolError(-32603, message);
      }
    });
  }) as unknown as typeof lowLevel.setRequestHandler;
}
