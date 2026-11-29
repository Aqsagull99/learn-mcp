# Bad tool vs good tools

`src/bad-tool.example.ts` holds one deliberately bad tool, `notes`. It is never registered on the server. This page compares it with the four tools the server really offers (`src/tools.ts`).

| | ❌ Bad: `notes` | ✅ Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | `notes`: says nothing about what it does | Verb + noun: each name says exactly one action |
| **Description** | None, so the model guesses | Says what it does, what it returns, what it doesn't do, and which sibling tool to call first |
| **Granularity** | One tool reads, writes and deletes, chosen by an `action` string | One tool per action, so each can be described, validated and labelled on its own |
| **Input schema** | `action: string`, `data: any`, no limits | Required fields, length limits, an enum for `priority`, and a regex for ids |
| **Who makes the id** | Trusts `data.id` from the model, so duplicates overwrite notes | The server makes a unique id |
| **Annotations** | None, so the host can't warn before a delete | Read tools are `readOnlyHint`; `delete_note` is `destructiveHint`, so Claude asks first |
| **Output** | `"ok"` | Short text **and** `structuredContent` with the note |
| **Errors** | `throw new Error("bad action")`: opaque | `isError` with a next step: "Call list_notes to see the ids that exist" |

## Why the good version gets called correctly more often

The model never reads the code. It chooses a tool and fills in its arguments only from the **name, description and schema**. With the bad tool it has to guess that `action` should be `"add"` (not `"create"` or `"save"`) and what shape `data` takes, and every wrong guess fails with an error it can't learn from. Because the bad tool can delete, it can't be marked read-only, so a client either asks permission for every call (even a harmless list) or for none (even a delete).

With the good tools, the right choice is obvious from the name. Zod rejects bad arguments with a message that explains the fix. Errors point to the next tool to call, and the annotations let Claude run reads freely but stop and ask before a delete. In testing (see `claude-delete.png`), Claude recovered from a wrong id by calling `list_notes`, and asked before deleting.
