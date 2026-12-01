import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

/**
 * Builds a fresh MCP server. The handler calls this once for every request,
 * so each request gets its own server and nothing leaks from one caller to
 * the next. Anything that must last between calls belongs in a store
 * (KV, D1, Neon or a Durable Object), never in a module-level variable.
 */
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });
  // When a note is created or deleted, tell listening clients that the list
  // of note:// resources changed, so they can fetch it again.
  registerTools(server, () => mcpHandler.notify.resourcesChanged());
  registerResources(server);
  registerPrompts(server);
  return server;
}

// Created once, when the Worker starts. It holds no request data: it only
// knows how to call createServer() for each request that reaches /mcp.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-03 is running. Connect your MCP client to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
