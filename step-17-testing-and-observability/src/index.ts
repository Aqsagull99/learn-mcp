import { errorCode, log } from "./log";
import { requireMcpAuth } from "@better-auth/mcp";
import { bearerAuthChallengeResponse, getOAuthProtectedResourceMetadataUrl, McpServer, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { registerAccountTools } from "./account-tools";
import { audit, audited, readRpc } from "./audit";
import { type Auth, createAuth } from "./auth";
import { registerCompanyTools } from "./company-tools";
import { registerDraftTools } from "./draft-tools";
import { consumeEventQueue } from "./event-consumer";
import { EVENTS_DEAD_LETTER_QUEUE, EVENTS_QUEUE, sweepOutbox } from "./event-outbox";
import { registerEvents } from "./events";
import { consumeQueue } from "./import-consumer";
import { registerImportStatusTool, registerImportTools } from "./import-tools";
import { acceptInvitation, InvitationError } from "./members";
import { registerOrderTools } from "./order-tools";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage } from "./pages";
import { registerPolicyTools } from "./policy-tools";
import { callLimit, pageLimit } from "./rate-limit";
import { registerReportTasks } from "./report-tasks";
import { registerReportTools } from "./report-tools";
import { registerSalesTools } from "./sales-tools";
import { hideUnexpectedErrors } from "./safe-errors";
import { ALL_SCOPES, requireMethodScopes, SCOPES, withoutCredentials } from "./scopes";
import { registerSkills } from "./skills";
import { resolveTenant, type TenantContext, TenantError } from "./tenant";
import { markStoredText } from "./untrusted";
import { registerWidgets } from "./widgets";

// The Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./user-state";
// So is the Workflow class (step 13).
export { SalesReportWorkflow } from "./sales-report-workflow";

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

  const server = new McpServer({ name: "learn-mcp-step-17", version: "0.1.0" });
  // Both first, so they cover everything below. No raw error text reaches a caller (step 16).
  hideUnexpectedErrors(server, ctx);
  // Results that carry stored text say it is data.
  markStoredText(server);
  // D1 answers who you are; Neon answers questions about the company's sales.
  registerAccountTools(server, ctx, env.DB);
  // The tenant module picks the company's database; tools never see a connection string.
  registerSalesTools(server, ctx);
  registerOrderTools(server, ctx);
  // A draft order built over several messages, kept in the person's UserState Durable Object (step 11).
  registerDraftTools(server, ctx);
  // Bulk order imports (step 12): the tool queues the orders; the queue consumer writes them in the background.
  registerImportTools(server, ctx);
  registerImportStatusTool(server, ctx);
  // Yearly sales reports (step 13): the tool starts a Workflow run; the run builds the report in the background.
  registerReportTools(server, ctx);
  // The same reports as MCP tasks (step 14): generate_sales_report, and tasks/get for clients with the Tasks extension.
  registerReportTasks(server, ctx);
  // Search by meaning (step 8): the company's policies and product descriptions, with pgvector.
  registerPolicyTools(server, ctx);
  // Company settings (Neon, cached in KV) and members (Better Auth's tables in D1).
  registerCompanyTools(server, ctx, {
    db: env.DB,
    cache: env.SETTINGS_CACHE,
    adapter: async () => (await createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET }).$context).adapter,
    baseURL: env.BETTER_AUTH_URL,
  });
  // MCP Apps widgets (step 9): React UI served as ui:// resources. They hold no data.
  registerWidgets(server);
  // Skills over MCP (step 10): playbooks that teach the model to use these tools for a whole job.
  registerSkills(server, ctx);
  // Events (step 15): events/list, events/poll and webhook subscribe/unsubscribe.
  registerEvents(server, ctx);
  // Each tool declares its own scope; this adds the tasks/* and events/* methods (step 16).
  requireMethodScopes(server);
  return server;
}

const acceptBody = z.object({ invitationId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }).strict();

/**
 * POST /accept-invitation: the invitee accepts, from the signed-in page. It
 * needs the browser session (not an OAuth token), a request from this site
 * only, and a verified email that matches the invitation (src/members.ts).
 */
async function handleAcceptInvitation(request: Request, makeAuth: () => Auth, origin: string): Promise<Response> {
  // A cookie is sent with any site's form post, so only this site's pages may call it.
  // Checked before Better Auth is built: building it starts database work, and a
  // request that returns before that work ends leaves later requests hanging.
  if (request.headers.get("origin") !== origin) return Response.json({ message: "Open the invitation link on this site." }, { status: 403 });

  const auth = makeAuth();
  const { adapter } = await auth.$context;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return Response.json({ message: "Sign in first, with the email the invitation was sent to." }, { status: 401 });

  if (!(await pageLimit(session.user.id))) {
    return Response.json({ message: "Too many tries. Wait a minute, then open the link again." }, { status: 429, headers: { "retry-after": "60" } });
  }
  const body = acceptBody.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ message: "This invitation link is incomplete. Open the whole link again." }, { status: 400 });

  const record = (orgId: string, result: string) =>
    audit({ orgId, userId: session.user.id, via: "web", action: "accept_invitation", result, requestId: crypto.randomUUID() });
  try {
    const joined = await acceptInvitation(adapter, session.user, body.data.invitationId);
    record(joined.organizationId, "ok");
    return Response.json({
      companyName: joined.companyName,
      role: joined.role,
      message: `You joined ${joined.companyName} as ${joined.role}. To work there, disconnect Stockroom in your AI assistant, connect again and choose ${joined.companyName}.`,
    });
  } catch (error) {
    if (!(error instanceof InvitationError)) throw error;
    // The company isn't named: the invitation may not be this person's, or may not exist.
    record("unknown", "refused");
    return Response.json({ message: error.message }, { status: error.status });
  }
}

// Created once, when the Worker starts. It holds no request data: it only
// knows how to call createServer() for each request that reaches /mcp.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

const PAGES: Record<string, () => Response> = {
  "/sign-in": signInPage,
  "/select-company": selectCompanyPage,
  "/consent": consentPage,
};

async function route(request: Request, env: Env): Promise<Response> {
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

  if (url.pathname === "/accept-invitation") {
    if (request.method === "GET") return acceptInvitationPage();
    if (request.method === "POST") return handleAcceptInvitation(request, makeAuth, new URL(env.BETTER_AUTH_URL).origin);
    return new Response("Method not allowed", { status: 405 });
  }

  if (url.pathname === "/mcp") {
    // requireMcpAuth checks the token's signature, issuer, audience (this /mcp)
    // and expiry. Without a valid token it answers 401 and tells the client
    // where to sign in.
    const resource = `${env.BETTER_AUTH_URL}/mcp`;
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resource));
    const protectedMcp = requireMcpAuth(
      makeAuth(),
      async (req, claims) => {
        // One tenant context per request: company and user from the token,
        // membership, role and tier from D1 on this very request.
        let tenant: TenantContext;
        try {
          tenant = await resolveTenant(env.DB, claims, crypto.randomUUID());
        } catch (error) {
          if (!(error instanceof TenantError)) throw error;
          // 401: this token can never work here, so tell the client to sign in again.
          if (error.status === 401) {
            return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, error.message), { requiredScopes: [...ALL_SCOPES], resourceMetadataUrl });
          }
          // Worth a line: someone who was removed is still trying.
          audit({ orgId: String(claims.org_id ?? "unknown"), userId: String(claims.sub ?? "unknown"), via: "mcp", action: "connect", result: "not_a_member", requestId: crypto.randomUUID() });
          // 403 with no challenge: the person left the company, and no extra scope can fix that.
          return Response.json({ error: error.message }, { status: error.status });
        }
        const forwarded = withoutCredentials(req);
        // The MCP handler checks the Host header, which a Worker request doesn't carry.
        forwarded.headers.set("host", url.host);
        const body: unknown = await forwarded.clone().json().catch(() => null);
        // The protocol has no batches any more. Refused, so one request can't carry many calls past the limit and the audit.
        if (Array.isArray(body)) {
          return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one request at a time." } }, { status: 400 });
        }
        const rpc = readRpc(body);
        const clientId = String(claims.azp ?? claims.client_id ?? "");
        const options = {
          authInfo: {
            token: "", // never needed by the tools, so not passed on
            clientId,
            scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
            expiresAt: claims.exp,
            // Named in the 403 a tool's scope check returns, so the client knows where to ask for more.
            resourceMetadataUrl,
            extra: { tenant },
          },
        };
        return audited(tenant, clientId, rpc, async () => (await callLimit(tenant, rpc)) ?? (await mcpHandler.fetch(forwarded, options)));
      },
      {
        resource,
        // The floor for every request, even tools/list. Each tool then asks for its own scope.
        requiredScopes: [SCOPES.read],
        // Named in the 401. All of them, because not every client can ask for more later.
        challengeScopes: [...ALL_SCOPES],
      },
    );
    return protectedMcp(request);
  }

  // A friendly hint for anyone who opens the Worker's URL in a browser.
  if (url.pathname === "/") {
    return new Response("learn-mcp-step-17 is running. Connect your MCP client to /mcp.\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      // An uncaught error would be logged by the runtime with its full text, so it ends here with only its code.
      log("request_failed", { path: new URL(request.url).pathname, code: errorCode(error) }, "error");
      return Response.json({ error: "Something went wrong on the server. Try again in a moment." }, { status: 500 });
    }
  },

  // Two kinds of background work, told apart by batch.queue:
  //   - events (step 15): references to outbox events, delivered to webhooks.
  //   - bulk order imports (step 12): whole orders, written to Neon.
  async queue(batch, env): Promise<void> {
    if (batch.queue === EVENTS_QUEUE || batch.queue === EVENTS_DEAD_LETTER_QUEUE) {
      await consumeEventQueue(batch, env);
      return;
    }
    await consumeQueue(batch, env);
  },

  // Events (step 15): re-publish outbox rows whose queue send failed after commit.
  async scheduled(_controller, env): Promise<void> {
    await sweepOutbox(env.DB);
  },
} satisfies ExportedHandler<Env>;
