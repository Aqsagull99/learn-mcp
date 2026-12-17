**Live MCP URL:** https://learn-mcp-step-02.aqsagull.workers.dev/mcp

# Step 02 notes: Designing good tools

The step 1 demo tools are replaced by four notes tools for Stockroom's sales reps. Notes are stored in Workers KV (binding `NOTES`), never in the Worker's memory.

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | `account?` (case-insensitive filter), `limit` (1 to 50, default 20) | Summaries without the body, newest first, plus a total | read-only |
| `get_note` | `id` (`note_` + 8 characters) | One full note | read-only |
| `create_note` | `account`, `title`, `body`, `priority?` (`low` / `normal` / `high`) | The new note with a server-made id | writes, not destructive |
| `delete_note` | `id` | The deleted id | **destructive** |

## Design decisions

- **Memory vs KV:** Cloudflare runs many copies of the Worker and may restart any of them, so a note kept in memory would vanish or be invisible to other copies. KV is shared by every copy. It is eventually consistent (up to about 60 seconds between regions), which is fine for notes but not for money or stock (Neon from step 5).
- **Metadata for the list:** each note's summary (without the body) is stored as KV metadata, so `list_notes` reads only the key list and never loads every body. This keeps it fast and keeps the model's context small.
- **The server makes the id** with `crypto.randomUUID()`, so the model can't create duplicates that overwrite notes.
- **Errors point to the next step:** a missing note returns `isError` with "Call list_notes to see the ids that exist" instead of throwing.
- **Bad vs good:** `src/bad-tool.example.ts` is a deliberately bad tool (it is not registered). `TOOL-DESIGN.md` compares the two.

## Run, test and deploy

```bash
npm install
npx wrangler kv namespace create NOTES   # once; put the id in wrangler.jsonc
npm run typecheck
npm run dev        # http://localhost:8787/mcp
npm test           # 5 tests in the Workers runtime
npm run deploy
```

## Tool selection in Claude and ChatGPT

| Prompt | Claude | ChatGPT |
| --- | --- | --- |
| Save a note for Karachi Foods … High priority | `create_note`, priority high | — |
| Show me all my notes for Karachi Foods | `list_notes` with the account filter | — |
| Show me the note with id note_abc12345 | Got the error, called `list_notes`, and suggested the id was a typo | — |
| Delete the Karachi Foods price list note | Found the note, **asked before deleting**, then ran `delete_note` | — |
| Save a sales note for Lahore Mart … (plugin picked with `@`) | — | `create_note` |
| Show me all my notes | — | `list_notes` (1 note) |

Screenshots: `claude.png`, `claude-delete.png`, `chatgpt.png`, `chatgpt-list.png`.

**What surprised me:** the first time, without picking the plugin with `@`, ChatGPT treated "follow up … next Monday" as a reminder and used its own built-in reminders instead of `create_note`. Just as Claude used its own clock in step 1, the model picks between my tools and its built-in features. The tool must be clearly about sales notes, and when testing, the plugin has to be selected.

## What I would do differently next time

- Write the note design (fields, limits, enum) as a table and agree it with the client before writing code.
- Turn off the other steps' connectors while testing, and select the plugin with `@` in ChatGPT, so I'm testing only this step's tools.

## Reflection

- **What I learned:** Every tool should have a clear name, description and input schema. A separate tool for each action works better, and annotations tell the host whether a tool is destructive or read-only.
- **What was hard, and how I got past it:** At first, ChatGPT made its own reminder instead of calling `create_note`. When I selected the MCP plugin with `@`, it used the right tool. Claude also asked for confirmation before deleting, because of the destructive annotation.
- **What I will learn next on my own:** I want to learn to design tool requirements and input schemas well before coding, and to test tools properly in different MCP clients.

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D, 11 A, 12 C, 13 D, 14 C, 15 B

This is the answer key from the Step 02 README (checked against it, all fifteen match). The practice questions are not graded.
