# Observability: where to look when something breaks

A **log line** says what happened. A **trace** says where the time went: one request, cut into **spans**. Both are on for every request (`observability` in `cloudflare.config.ts`).

In the Cloudflare dashboard, open **Workers & Pages**, then `learn-mcp-step-17`, then **Observability**. Or ask Claude to run `cf o11y telemetry query`.

## Start here

| What the user says | Look first | What it tells you |
| --- | --- | --- |
| "I can't connect" | Invocation logs: the path and the status | No request at `/mcp`: the address is wrong. 401: the sign-in. `action: connect`, `result: not_a_member`: removed from the company |
| "It says it didn't answer" | Audit lines with `result: failed` or `crashed` | `errorType` names the cause, such as a Postgres code |
| "It gave me a reference number" | Search for that `requestId` | The `unexpected_error` line, the audit line and the trace of that call |
| "It is slow" | The trace of a slow call | Which span took the time: `db.connect` (the database was asleep), `db.transaction` (the query), `workflow.create`, and so on |
| "My import stopped" | `queue.process` spans, `import_message_retry` and `import_dead_letter_closed` lines | How often each message was tried, and why it failed |
| "My report never finished" | `workflow.step` spans with its `app.report_id`, and the `report_failed` line | The step that failed. A retry is a second span with the same name |
| "It used the wrong tool, or an old server" | Audit lines by `action`, on this Worker and on the older one | What the app really called. If nothing is here, it called another server |

## The audit line

One JSON line for each MCP request (`src/audit.ts`):

| Field | Meaning |
| --- | --- |
| `action` | The tool's name, or the MCP method |
| `orgId`, `userId` | The company and the person, as ids |
| `result` | How it ended, see below |
| `ms` | How long it took |
| `errorType` | Only when our server failed: the error's code or class |
| `requestId` | The same id as in the trace (`app.request_id`) and in the message the user sees |

**`refused` is not `failed`.** `refused`, `forbidden`, `asked_to_confirm` and `rate_limited` are the server doing its job. `failed` and `crashed` mean that the server broke. An alert should count only these two.

## Our spans

Cloudflare makes spans for D1, KV, Durable Objects and `fetch` by itself. We add these (`src/trace.ts`):

| Span | Covers |
| --- | --- |
| `mcp.request` | One MCP request, with its tool and result |
| `db.connect`, `db.transaction` | Opening the connection, and the whole transaction with it |
| `queue.send`, `queue.process` | Sending messages, and handling one message |
| `workflow.create`, `workflow.status`, `workflow.send_event`, `workflow.terminate` | Our calls to the report's Workflow |
| `workflow.step` | One try of one step inside the Workflow |

## What is never written down

No arguments, answers, customer names, emails, tokens, secrets or error messages: only ids, codes, counts and host names. `test/observability.test.ts`, `test/audit.test.ts` and `test/secrets.test.ts` check this. Query strings are removed from addresses, because sign-in links carry codes.

## Limits

- Work that only uses the processor can show 0 ms: the Workers clock moves only when the Worker waits for something.
- Tracing is still a beta at Cloudflare, traces are kept for 7 days, and the Free plan has a daily limit. Lower `headSamplingRate` if the server gets busy.
- Cloudflare's own `fetch` spans can hold the whole address of a customer's webhook, without its query string. Our own log keeps only the host.
