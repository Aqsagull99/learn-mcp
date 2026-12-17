**Live MCP URL:** https://learn-mcp-step-04.aqsagull.workers.dev/mcp

# Step 04 notes: Sign-in with Better Auth and D1

**Defence video:** https://drive.google.com/file/d/1UHALrZq8iQIuN1YoXmIvxBHF8IInDb0e/view

The step 3 notes server, now behind OAuth sign-in. Every user belongs to a company (a tenant) with a role, and sees only their own notes. A first sign-in creates a personal company, with the user as its admin.

| Tool | Who may call it | What it does |
| --- | --- | --- |
| `who_am_i` | Everyone | Shows the user ID, company ID and role this connection is signed in as |
| `list_company_members` | Admins only | Lists the people in the caller's company; a member gets a clear "403 Forbidden" error |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Everyone | The step 2 notes tools, now limited to the caller's own notes |

The `note://{id}` resource and the `summarize_notes` prompt from step 3 stay, and they read only the caller's own notes too.

## How sign-in works

1. Claude or ChatGPT calls `/mcp` without a token and gets **401** with a `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource/mcp`.
2. That document names the authorization server, `/api/auth` (Better Auth). Its metadata says it supports Client ID Metadata Documents.
3. The client identifies itself (see below) and sends the person to `/sign-in`. They sign in or create an account, choose a company at `/select-company` if they belong to more than one, and allow access at `/consent`.
4. Better Auth issues a signed access token (JWT) whose audience is this server's `/mcp`, with the chosen company inside it as `org_id`.
5. On every request to `/mcp`, `requireMcpAuth` checks the token's signature, issuer, audience and expiry. Then `src/identity.ts` looks up the user's **current** role in D1's `member` table. If they were removed from the company, the request gets 403; if they were demoted, the next call already sees it.

Plugins used: `mcp()` from `@better-auth/mcp` (the OAuth server itself, so no separate `oauthProvider()`), `cimd()` from `@better-auth/cimd`, `jwt()` and `organization()`. D1 holds only auth data: users, sessions, companies, members, OAuth clients and tokens.

## Where the company comes from (tenant isolation)

- The company and the user come **only from the verified token**, never from a tool argument. A test sends `orgId` and `userId` as extra arguments and checks they change nothing.
- Every note key is built in one place, `src/tenant.ts`: `org:<orgId>:user:<userId>:note:<noteId>`. Tools only read and write inside that prefix, and `list_notes` lists only that prefix, so another user's note can't come back.
- Proof: `test/isolation.test.ts` checks that one user can't read, list, delete or attach (as a resource) another user's note, including two users in the same company.

## How Claude and ChatGPT register

The 2026-07-28 spec prefers **Client ID Metadata Documents (CIMD)**: the client's ID is an HTTPS URL to a JSON file that describes it, so there is nothing to register in advance. **Dynamic Client Registration (DCR)** stays switched on only as the fallback the spec still allows.

**Both clients used CIMD.** On 7 December 2026, after connecting both, I listed the registered clients in the live D1 database (a read-only query). A CIMD client's ID is an `https://` URL, and a DCR client's ID would be a random string made by the server:

```bash
npx wrangler d1 execute DB --remote --command "select clientId, name, createdAt from oauthClient"
```

| Client | `clientId` | Registered (UTC) | Method |
| --- | --- | --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | 2026-12-07 04:26 | CIMD |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | 2026-12-07 04:44 | CIMD |

There were no other rows, so the DCR fallback has not been used yet. Claude's **Add custom connector** dialog also showed this before connecting: **Sign-in method: OAuth (Detected)** and **OAuth client: Claude's OAuth client (CIMD)** (`claude-connector-cimd.png`).

The server fetches metadata documents only from `https://claude.ai` and `https://chatgpt.com` on the default port, and refuses redirects (301, 302, 303, 307, 308), so it can't be sent to another host. It lets **304 Not Modified** through, because the CIMD plugin revalidates its cached copy with `If-None-Match` and expects the 304 back. `test/cimd-fetch.test.ts` checks each case.

## Security choices

- **Closed endpoints:** HTTP routes that change membership (invite, add, remove, change role) and that manage OAuth clients and consents return 404. Members are added with a D1 command in this step, because emails aren't verified yet.
- **Rate limit:** sign-in and sign-up are rate-limited, counted in D1 so the limit holds across every copy of the Worker, by Cloudflare's `cf-connecting-ip` header, which a caller can't fake.
- **Refresh tokens** work once (`refreshTokenReuseInterval: 0`).
- **Sign-in pages** send a strict Content-Security-Policy, refuse to be framed, and show the client's self-reported name only as text.
- **Secrets:** `BETTER_AUTH_SECRET` is a Wrangler secret in production and in `.dev.vars` locally. Only `.dev.vars.example`, with a placeholder, is in git.
- **Known and accepted:** anyone can create an account (each gets only an empty personal company), DCR is open for older clients, and the "resources changed" notification reaches every listener but carries no data.

## Run, test and deploy

Run every command from inside `step-04-auth/`.

```bash
npm install
cp .dev.vars.example .dev.vars   # then put your own random BETTER_AUTH_SECRET in it
npm run migrate:local            # creates the auth tables in local D1
npm run typecheck
npm test                         # 49 tests in the Workers runtime
npm run dev                      # http://localhost:8787/mcp
```

Deploying (once per account): set the secret with `npx wrangler secret put BETTER_AUTH_SECRET`, apply the migrations with `npm run migrate:remote`, then run `npm run deploy`.

To change the auth plugins, regenerate the schema with `npm run auth:generate` and add it as a new migration.

## What I saw in the clients

Tested on 7 December 2026 against the live server, with one Stockroom account (an admin of its own personal company) used in both clients.

| Screenshot | What it shows |
| --- | --- |
| `claude-connector-cimd.png` | Claude detects OAuth and picks its CIMD client |
| `sign-in.png` | The server's own "Sign in to Stockroom" page, creating the account |
| `consent.png` | The "Allow access?" page, naming Claude as the app |
| `claude.png` | Claude: `who_am_i` (role admin) and `create_note` (Karachi Foods, high priority) |
| `claude-notes-members.png` | Claude: `list_notes` and `list_company_members` |
| `chatgpt.png` | ChatGPT: `list_notes` shows the same note saved from Claude |
| `chatgpt-admin.png` | ChatGPT: "who is company admin?" |
| `chatgpt-members.png` | ChatGPT: `list_company_members` |

- **Sign-in:** signing in to my own server through OAuth was new for me, and connecting it to Claude and ChatGPT was an amazing experience.
- **The same note in both clients:** the note I saved from Claude showed up in ChatGPT, because both were signed in to the same Stockroom account. This surprised me. It made me think how far LLMs have already come, and how far behind I had been working until now.

## One change I made to what Claude proposed

**The 304 fix.** Claude's code that fetches a client's metadata document refused every 3xx status as a redirect, so it treated **304 Not Modified** as a redirect too. But 304 means "nothing has changed, use your cached copy", not "go somewhere else". So when Better Auth checked a cached client document again, sign-in could fail. Claude found this in an audit I asked for before step 05. I approved the fix, which lets 304 through and still refuses real redirects (301, 302, 303, 307, 308), and `test/cimd-fetch.test.ts` checks each case.

## Reflection

- **What I learned:** I learned that a 304 response means the CIMD document has not changed, so the cached copy can be used, while redirects must be refused for security.
- **What was hard, and how I got past it:** I sometimes forget theory, but practical work helps me remember; next time, I will make short notes and test each concept myself.
- **What I will learn next on my own:** In Step 05, I want to learn how to design relational database tables and connect them using SQL relationships.

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 A

This is the answer key from the Step 04 README (checked against it, all fifteen match). The practice questions are not graded.
