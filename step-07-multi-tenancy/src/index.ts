import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { registerAccountTools } from "./account-tools";
import { createAuth } from "./auth";
import { type Identity, IdentityError, resolveIdentity } from "./identity";
import { registerOrderTools } from "./order-tools";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import { registerSalesTools } from "./sales-tools";

/**
 * Builds a fresh MCP server. The handler calls this once for every request,
 * so each request gets its own server and nothing leaks from one caller to
 * the next. The caller's identity arrives with the request (as authInfo),
 * worked out by our own code from a verified token, never from a tool argument.
 */
function createServer({ authInfo }: { authInfo?: { extra?: Record<string, unknown> } }): McpServer {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  // Unreachable through /mcp, which verifies the token first; this stops a wiring mistake.
  if (!identity) throw new Error("No verified identity for this request.");

  const server = new McpServer({ name: "learn-mcp-step-07", version: "0.1.0" });
  // D1 still answers who you are; Neon answers questions about the company's sales.
  registerAccountTools(server, identity, env.DB);
  // Hyperdrive's string reaches a pooled connection as the connector role. It
  // is made for this Worker and works only from inside it.
  registerSalesTools(server, identity, env.HYPERDRIVE.connectionString);
  registerOrderTools(server, identity, env.HYPERDRIVE.connectionString);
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
          let identity: Identity;
          try {
            identity = await resolveIdentity(env.DB, claims);
          } catch (error) {
            if (error instanceof IdentityError) return Response.json({ error: error.message }, { status: 403 });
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
              extra: { identity },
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
