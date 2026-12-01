# Step 03 notes: Resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.aqsagull.workers.dev/mcp

The step 2 notes server, with the same notes now reachable three ways. It uses the same `NOTES` KV namespace as step 2, so both steps see the same notes. There is no sign-in until step 4, so anyone with the URL can read and change them: use test data only.

## Tool, resource or prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes`, `get_note` | Tool | The model decides when it needs to look notes up |
| `create_note`, `delete_note` | Tool | They change data, so they need validation and annotations |
| `note://{id}` | Resource | Read-only data the user attaches to the chat on purpose |
| `summarize_notes` | Prompt | A request a manager repeats and picks from a menu |

**What should move:** nothing has to move now. `get_note` and `note://{id}` overlap on purpose, because the model picks one and the user picks the other. `summarize_notes` is the best candidate to become a skill in step 10.

The bootcamp suggests a `tag` argument for the prompt. These notes have accounts and no tags, so the optional argument is `account`. It is free text, and in my first try I typed a question into it by mistake; the model reported that no such account exists.

## List-changed notifications

`create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`. It reaches only clients with an open `subscriptions/listen` stream on the same handler, so a client connected to another copy of the Worker does not hear it. That is fine here, because the next `resources/list` returns the current list. The tests do not cover the notification itself.

## Why prompts are rarely used, and how a skill differs

| | Prompt | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task needs it |
| When it loads | All at once, when picked | Name and description first, the full text when needed |
| Across clients | Each client shows prompts differently, or not at all | Does not depend on the user finding a menu |

## Run, test and deploy

```bash
npm install
npm run typecheck
npm run dev        # http://localhost:8787/mcp
npm test           # 11 tests
npm run deploy
```

## What I saw in the clients

- **Claude, resource** (`claude.png`): I attached `note_e98db1a5` from the **+** menu, and Claude answered from the attached note.
- **Claude, prompt** (`claude-prompt.png`): `summarize_notes` made Claude use the Stockroom tools and return a summary by account, ending with follow-ups.
- **ChatGPT, tools** (`chatgpt.png`): with the plugin picked with `@`, ChatGPT summarized the notes. It added two follow-ups that are not in the note ("Confirm order status" and "Discuss delivery timeline"). That message was typed by hand, without the prompt's "Use only what the notes say". One try with different models is not proof, but summaries need checking against the data.
- **ChatGPT, resources and prompts** (Free plan, 1 December 2026): the **+** menu showed the Stockroom Step 3 plugin, but not a list of notes to attach as Claude does. Typing `/` showed ChatGPT's own commands, and neither `summarize_notes` nor the notes (`chatgpt-slash-menu.png`). So in my account the tools work in ChatGPT, but I found no way to pick the resources or the prompt.
