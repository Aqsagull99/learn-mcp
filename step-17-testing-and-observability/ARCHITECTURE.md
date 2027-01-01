# Architecture: the rules this server keeps

Coding agents write most of this code, and nobody reads every line. So I decide the shape of the server, and a script checks it on every change:

```bash
npm run check:architecture
```

## The parts

```text
Claude / ChatGPT
      |
  src/index.ts          checks the token, finds the company and the person (src/tenant.ts)
      |
  tools, resources      src/*-tools.ts: what the model can do
      |
  src/tenant.ts         forTenant(): one transaction, for one company
      |
  src/db.ts             the only door to Postgres
      |
  Neon                  row-level security checks every row again

  widgets/              run in the user's browser and see only a tool's answer
```

## The rules

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/tenant.ts` opens a transaction or sets the company. Only `src/db.ts` loads the database driver. | If 29 tools did it, one wrong company id would show a person another company's orders. |
| 2 | Only `src/tenant.ts` builds the names of KV keys and Durable Objects, and only `src/user-state.ts` looks up a Durable Object. | KV has no row-level security. A name without the company gives one company another's settings. |
| 3 | Each secret is read by the one file that needs it: the sign-in secret in `src/index.ts`, the confirmation secret in `src/confirm.ts`, the database address in `src/tenant.ts`. | Each file has only its own key. With one shared secrets file, whoever can import it gets every key. |
| 4 | Widgets never import the database, only shapes (`*-shapes.ts`). Only `src/tenant.ts` imports `src/db.ts`. | A widget's code runs in the browser, where anybody can read it. |
| 5 | No tool takes a company or a person's id as input. | The company comes from the verified token. An input can be changed by anybody who can type. |

## Changing a rule

- A rule and the code it governs never change in the same commit.
- An agent may propose a change to a rule. I decide.
- If the check fails on a change, fix the change first. Ask about the rule second.

## What the check cannot see

It searches for words, so it can't see what code means: a file that is allowed to set the company could still set the wrong one. The cross-tenant tests in `test/tenancy/` cover that. The top of `scripts/check-architecture.sh` has the whole list.
