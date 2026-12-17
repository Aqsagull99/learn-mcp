**Live MCP URL:** https://learn-mcp-step-01.aqsagull.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal, stateless remote MCP server on Cloudflare Workers with two tools:

| Tool | Input | What it returns |
| --- | --- | --- |
| `greet` | `name` (required, 1 to 100 characters) | A friendly welcome message from Stockroom |
| `get_time` | `timezone` (optional IANA name, defaults to `Asia/Karachi`) | The current date and time in that timezone, or a clear error for an unknown timezone |

## How it is built

- `src/index.ts` creates the `createMcpHandler` (from `agents/mcp/server`) **once** at module level and gives it the `createServer()` factory.
- `createServer()` runs on **every request**: it builds a new `McpServer` (MCP SDK v2) and registers the tools, so no request can see another request's data.
- `src/tools.ts` holds both tools, with Zod input and output schemas and `readOnlyHint` / `destructiveHint` annotations.
- The server speaks the 2026-07-28 protocol (no session, no `initialize` handshake) and still answers older 2025 clients through the SDK's stateless fallback.

## Run, test and deploy

Run every command from inside `step-01-hello-world/`.

```bash
npm install          # once
npm run typecheck    # wrangler types && tsc
npm run dev          # local server at http://localhost:8787/mcp
npm test             # Vitest in the Workers runtime
npm run deploy       # publish to Cloudflare (needs `npx wrangler login` first)
```

To inspect the local server, run `npx @modelcontextprotocol/inspector`, pick **Streamable HTTP**, and connect to `http://localhost:8787/mcp`.

## Tests

`test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each response carries its own name. It also checks the `Asia/Karachi` default and the error for an unknown timezone.

**Why the server is built per request:** if one `McpServer` were created at module level, every request reaching that Worker instance would share it. Concurrent requests could get each other's responses, and once users and companies arrive (step 4), one user's data could leak to another.

## Problems I hit on Windows

- **Node 20 was too old.** Wrangler 4 and Vitest 5 need Node 22.12 or later, so I upgraded Node to v26.
- **`workerd.exe` would not start** (exit code `0xC0000135`, a missing DLL). Installing the Microsoft Visual C++ Redistributable fixed it.
- **`@cloudflare/vitest-pool-workers` was renamed** to `@cloudflare/vitest-plugin`, so I used the new package.
- **The first deploy failed** because the account had no `workers.dev` subdomain yet. I created one in the Cloudflare dashboard (Workers & Pages). Wrangler then printed an old subdomain (`aqsagull331`) that never worked, so the real URL is the one shown under **Domains** on the Worker's page in the dashboard (`aqsagull`).

## Connecting the clients

- **claude.ai** (Settings → Connectors → Add custom connector): the first try failed with "Couldn't register with … sign-in service". Removing and re-adding the connector fixed it. I only started `wrangler tail` after the failure, so the logs don't show what caused it. Screenshot: `claude.png`.
- **ChatGPT** (Free plan, chatgpt.com/plugins → Add custom MCP server): it failed with "Couldn't discover OAuth settings" until I set **Authentication** to **No authentication**. Screenshot: `chatgpt.png`.
- When I asked Claude "What time is it in Karachi?", it answered from its own clock, and `wrangler tail` showed no request to my server. It used my `get_time` tool only when I named it. A tool should do something the model can't already do.

## What I would do differently next time

- Check the setup first (Node version, Visual C++ Redistributable, Cloudflare account and `workers.dev` subdomain) before writing any code, so the build isn't stopped halfway.
- Learn each part before moving on (what the Worker, Wrangler, the handler and each tool do), instead of letting everything get built at once and understanding it afterwards.
- Trust the logs (`wrangler tail`) and the dashboard over what a tool prints or what a chat answer looks like. Both the wrong URL and the "unused" `get_time` were only clear from there.
- Break a test on purpose early, so I know what a failing test looks like and can read Expected vs Received.

## Reflection

- **What I learned:** I learned how an MCP server is deployed on Cloudflare Workers and connects to AI clients such as Claude and ChatGPT. I also understood why it matters to build a new server instance for every request, so that several requests don't interfere with each other's data.
- **What was hard, and how I got past it:** The hardest part was `workerd.exe` not running. After investigating, I found that the Visual C++ Redistributable was missing. I installed it, and the problem was solved. This taught me that not every error is a problem in the code: sometimes an environment dependency is missing.
- **What I will learn next on my own:** I want to understand Cloudflare Workers' architecture, stateless server design and concurrent requests more deeply. I also want to learn how a server's performance, reliability and security are monitored and improved in production.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C, 11 D, 12 C, 13 A, 14 A, 15 D

This is the answer key from the Step 01 README (checked against it, all fifteen match). The practice questions are not graded.
