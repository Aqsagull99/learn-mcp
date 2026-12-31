import { log } from "./log";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { ALL_SCOPES } from "./scopes";
import { oneLine } from "./untrusted";

export interface AuthSettings {
  /** The D1 binding. The migration script passes a local SQLite file instead. */
  database: NonNullable<BetterAuthOptions["database"]>;
  /** The Worker's own origin, for example https://learn-mcp-step-16.<account>.workers.dev */
  baseURL: string;
  /** Signs sessions and encrypts keys. A Worker secret (cf deploy --secrets-file), never in git. */
  secret: string;
}

// The only sites whose client metadata documents this server will fetch.
const CLIENT_METADATA_HOSTS = new Set(["claude.ai", "chatgpt.com"]);

function isAllowedMetadataUrl(value: string): boolean {
  const url = new URL(value);
  return url.protocol === "https:" && url.port === "" && CLIENT_METADATA_HOSTS.has(url.hostname);
}

/**
 * Fetches a client's metadata document. Better Auth asks for a transport that
 * also pins the resolved IP address, which a Worker's fetch cannot do. So we
 * only talk to the fixed hosts above and refuse redirects.
 *
 * 304 Not Modified is not a redirect: the CIMD plugin revalidates its cached
 * copy with If-None-Match and expects the 304 back, so it must pass through.
 * Exported only for the tests.
 */
export async function fetchClientMetadata(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, { ...init, redirect: "manual" });
  if (!isAllowedMetadataUrl(request.url)) throw new Error("This client metadata host is not allowed.");
  const response = await fetch(request);
  const isRedirect = response.status >= 300 && response.status < 400 && response.status !== 304;
  if (isRedirect) throw new Error("Client metadata must not redirect.");
  return response;
}

// The organization plugin's own membership endpoints (invite, accept, remove,
// update roles) stay closed over HTTP. Admins invite and remove members with
// MCP tools, and an invitee accepts on /accept-invitation, all of which write
// through Better Auth's database adapter (src/members.ts).
const OPEN_ORGANIZATION_PATHS = new Set(["/organization/list", "/organization/set-active"]);

// Client and consent management endpoints. Any signed-in user could otherwise
// create or list OAuth clients. Claude and ChatGPT never need them.
const CLOSED_OAUTH_PATHS = new Set([
  "/oauth2/create-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/update-consent",
  "/oauth2/delete-consent",
]);

/**
 * Builds Better Auth. Called once per request, because a Worker may not share
 * database work between requests.
 */
export function createAuth({ database, baseURL, secret }: AuthSettings) {
  const auth = betterAuth({
    appName: "Stockroom",
    baseURL,
    secret,
    database,
    telemetry: { enabled: false },
    // Better Auth passes emails and whole errors as extra arguments, so only its message is kept.
    logger: { level: "warn", log: (level, message) => log("auth_log", { message }, level === "error" ? "error" : "warn") },
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    // Counted in D1, so the limit holds across every copy of the Worker.
    rateLimit: { enabled: true, storage: "database" },
    // Cloudflare sets this header itself, so a caller cannot fake it.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    // The MCP plugin's own token endpoint is used instead of the JWT plugin's.
    disabledPaths: ["/token"],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // ctx.request is only set for real HTTP calls, not for auth.api calls in our code.
        if (!ctx.request) return;
        const closedOrganizationPath = ctx.path.startsWith("/organization/") && !OPEN_ORGANIZATION_PATHS.has(ctx.path);
        if (closedOrganizationPath || CLOSED_OAUTH_PATHS.has(ctx.path)) throw new APIError("NOT_FOUND");
      }),
    },
    databaseHooks: {
      // A display name is free text that admins and their model will read, so it is kept to one short, visible line.
      user: {
        create: { before: async (user) => ({ data: { ...user, name: oneLine(user.name) } }) },
        update: { before: async (user) => ({ data: typeof user.name === "string" ? { ...user, name: oneLine(user.name) } : user }) },
      },
      session: {
        create: {
          // Runs on every sign-in, so a user without a company always gets one.
          before: async (session) => ({
            data: { ...session, activeOrganizationId: await companyForNewSession(session.userId) },
          }),
        },
      },
    },
    plugins: [
      // Signs access tokens and publishes the public keys that verify them.
      jwt({ disableSettingJwtHeader: true }),
      // Companies, members and roles. The person who gets a personal company is its admin.
      organization({ creatorRole: "admin" }),
      // The OAuth server that Claude and ChatGPT send people to.
      mcp({
        resource: `${baseURL}/mcp`,
        loginPage: "/sign-in",
        consentPage: "/consent",
        // What an app may be allowed to do (src/scopes.ts), beside the standard sign-in scopes.
        scopes: ["openid", "profile", "email", "offline_access", ...ALL_SCOPES],
        // A stolen access token works for at most this long.
        accessTokenExpiresIn: 60 * 60,
        // A refresh token works once. The plugin's default allows reuse for 30 seconds.
        refreshTokenReuseInterval: 0,
        // Keep the default resourceSeedScope ("adapter"). "process" shares one
        // promise across requests, and a Worker request can't wait on another
        // request's database work: our tests hung until we removed it.
        // Fallback for clients that don't support Client ID Metadata Documents.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companiesOf(user.id);
            if (!companies.includes(String(session.activeOrganizationId))) return true;
            return companies.length > 1 && !isContinuation;
          },
          // The company is tied to the consent, and from there to the token.
          consentReferenceId: async ({ user, session }) => {
            const active = String(session.activeOrganizationId);
            if (!(await companiesOf(user.id)).includes(active)) {
              throw new APIError("FORBIDDEN", { message: "Choose a company you belong to." });
            }
            return active;
          },
        },
        // org_id is inside the signed token, so a tool never takes it as input.
        customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
      }),
      // The preferred way for a client to identify itself in the 2026-07-28 spec.
      cimd({
        fetchClientMetadataResource: fetchClientMetadata,
        isMetadataDocumentUrlAllowed: isAllowedMetadataUrl,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  async function companiesOf(userId: string): Promise<string[]> {
    const { adapter } = await auth.$context;
    const rows = await adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    return rows.map((row) => row.organizationId);
  }

  /** The company to start in: the only one, a new personal one, or null when the user must choose. */
  async function companyForNewSession(userId: string): Promise<string | null> {
    const companies = await companiesOf(userId);
    if (companies.length > 1) return null;
    if (companies.length === 1) return companies[0];

    const { internalAdapter } = await auth.$context;
    const user = await internalAdapter.findUserById(userId);
    const company = await auth.api.createOrganization({
      body: { name: `${user?.name ?? "My"} (personal)`, slug: `personal-${userId.toLowerCase()}`, userId },
    });
    return company.id;
  }

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
