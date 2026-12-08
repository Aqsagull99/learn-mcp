import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { registerAccountTools } from "./account-tools";
import { createAuth } from "./auth";
import { registerOrderTools } from "./order-tools";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import { registerSalesTools } from "./sales-tools";
import { resolveTenant, type TenantContext, TenantError } from "./tenant";

/**
 * Builds a fresh MCP server. The handler calls this once for every request,
 * so each request gets its own server and nothing leaks from one caller to
 * the next. The tenant context arrives with the request (as authInfo), built
 * by the tenant module from a verified token, never from a tool argument, and
 * every tool, resource and prompt registered here receives that one context.
 */
function createServer({ authInfo }: { authInfo?: { extra?: Record<string, unknown> } }): McpServer {
  const ctx = authInfo?.extra?.tenant as TenantContext | undefined;
  // Unreachable through /mcp, which resolves the tenant first; this stops a wiring mistake.
  if (!ctx) throw new Error("No tenant context for this request.");

  const server = new McpServer({ name: "learn-mcp-step-07", version: "0.1.0" });
  // D1 answers who you are; Neon answers questions about the company's sales.
  registerAccountTools(server, ctx, env.DB);
  // The tenant module picks the company's database; tools never see a connection string.
  registerSalesTools(server, ctx);
  registerOrderTools(server, ctx);
  return server;
}

// Created once, when the Worker starts. It holds no request data: it only
// knows how to call createServer() for each request that reaches /mcp.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

const PAGES: Record<string, () => Response> = {
  "/sign-in": signInPage,
  "/select-company": selectCompanyPage,
  "/consent": consentPage,
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // Built only for requests that need it. Building it starts database work,
    // and a request that ends before that work finishes left later requests
    // hanging in our tests (for example after loading a page).
    const makeAuth = () =>
      createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });

    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return makeAuth().handler(request);
    }

    if (request.method === "GET" && PAGES[url.pathname]) {
      return PAGES[url.pathname]();
    }

    if (url.pathname === "/mcp") {
      // requireMcpAuth checks the token's signature, issuer, audience (this /mcp)
      // and expiry. Without a valid token it answers 401 and tells the client
      // where to sign in.
      const protectedMcp = requireMcpAuth(
        makeAuth(),
        async (req, claims) => {
          // One tenant context per request: company and user from the token,
          // membership, role and tier from D1 on this very request.
          let tenant: TenantContext;
          try {
            tenant = await resolveTenant(env.DB, claims, crypto.randomUUID());
          } catch (error) {
            if (error instanceof TenantError) return Response.json({ error: error.message }, { status: error.status });
            throw error;
          }
          // The MCP handler checks the Host header, which a Worker request doesn't carry.
          const forwarded = new Request(req, { headers: new Headers(req.headers) });
          forwarded.headers.set("host", url.host);
          return mcpHandler.fetch(forwarded, {
            authInfo: {
              token: "", // never needed by the tools, so not passed on
              clientId: String(claims.azp ?? claims.client_id ?? ""),
              scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
              extra: { tenant },
            },
          });
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp` },
      );
      return protectedMcp(request);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-07 is running. Connect your MCP client to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
