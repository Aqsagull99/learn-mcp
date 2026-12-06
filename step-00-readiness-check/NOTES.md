# Step 00 notes: Readiness check

## Tool versions

Checked on 5 December 2026, on Windows 10 in PowerShell.

| Tool | Version | Result |
| --- | --- | --- |
| Node.js | v26.13.1 | ✅ Newer than the required 24.22.1 |
| npm | 11.20.0 | ✅ |
| Git | 2.50.1.windows.1 | ✅ |
| Wrangler | 4.169.0 | ✅ Installed with each step's packages (run from a step folder). At the repo root, `npx wrangler` would download it first. |

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | ✅ Yes | Nothing needed |
| 2. The terminal | ✅ Yes | Nothing needed |
| 3. Reading TypeScript | ✅ Yes | Nothing needed |
| 4. HTTP, JSON and APIs | ✅ Yes | Nothing needed |
| 5. SQL basics | ✅ Yes | Nothing needed |
| 6. Keeping secrets safe | ✅ Yes | Nothing needed |
| 7. Working with Claude in a Claude project | ✅ Yes, in the Code tab (the allowed fallback) | Nothing needed |

## My answers

### 2. The terminal

- `$env:STOCKROOM_ENV = "dev"` followed by `echo $env:STOCKROOM_ENV` printed `dev`.
- In a new PowerShell window it printed nothing, because `$env:STOCKROOM_ENV` is a temporary environment variable. It exists only in the PowerShell session where it was set, and a new window doesn't get it automatically.

### 3. Reading TypeScript

- **`quantity: 2.5`:** `checkStock` doesn't accept it, because the quantity must be a whole number (integer). It returns `{ ok: false, message: "sku and a positive whole quantity are required" }`. What I learned: it **returns** the error rather than throwing it, and `safeParse` fails before `fetch` runs, so no request is sent.
- **`await` before `fetch`:** `fetch` returns a Promise. `await` makes the function wait for the response, so it can be checked and used.
- **A 404 from the stock service:** it returns `{ ok: false, message: "Stock service answered 404" }`, because `res.ok` is true only for statuses 200 to 299. It isn't a successful stock result.

### 4. HTTP, JSON and APIs

I ran `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp`.

- Status: `200 OK`
- `content-type`: `application/json; charset=utf-8`
- `"default_branch"`: `main`
- For a repository that doesn't exist I would expect `404 Not Found`.
- **`Authorization: Bearer`:** sends an access token with the request. In step 04 the server verifies that token to know who is calling and what they may do.

### 5. SQL basics

- **Result:** one row, `Karachi Foods | 500`. The `JOIN` matches each customer with their orders. `WHERE` removes the order of 50, because it isn't greater than 100, so Lahore Traders has no orders left and doesn't appear. `SUM` adds 300 + 200 = 500.
- **Keys:** `orders.customer_id` is the foreign key. It points to `customers.id`, the primary key.

### 6. Keeping secrets safe

- **`.gitignore`:** line 11 of the repo's `.gitignore` is `.dev.vars`. Line 12 (`.dev.vars.*`) also ignores variants, and line 13 (`!.dev.vars.example`) keeps the example file in git. `git check-ignore -v` confirms that `.dev.vars` is ignored by line 11.
- **`NEON_URL`:** locally the Worker reads it from `.dev.vars`. In production it is set with `npx wrangler secret put NEON_URL`.
- **A real key pushed to my public fork:** first, revoke or rotate the key right away. After that, clean the leaked secret out of the Git history and the repository. Deleting the file alone isn't enough.

### 7. Working with Claude

Evidence so far:

- I work in the **Code tab** of Claude Desktop, with my local `learn-mcp` folder open (the fallback the README allows).
- My fork is the `origin` remote: `github.com/Aqsagull99/learn-mcp`.
- The "never commit or push" rule is in `E:\projects\Learn-Mcp\CLAUDE.md`: *"Never commit or push: I review, commit and push in GitHub Desktop."*
- In this thread Claude checked my tool versions, I started the `build-mcp-server` skill and it answered "a remote server over HTTP" without editing files, and Claude reported the permissions, folders and accounts it can use.
- Git history: every commit on `main` is mine or from the bootcamp maintainers. Claude made none.

My answers:

- **Claude project:** I use the Code tab of Claude Desktop, not a separate Claude project. The README allows the Code tab as a fallback.
- **Plan and approvals:** Claude gave a plan before starting work. I look at each approval request before an action runs and give permission with **Allow once**.
- **Permissions:** I configured Claude's permission setting myself, and Claude asks me with **Allow once** before each action. I am checking Claude's permissions report against my settings:
  - ✅ **`autoMode`:** checked in `C:\Users\aqsa-gull\.claude\settings.json`. It matches the report. Its `soft_deny` rules are for my other project (`fs-erp-accounting-software`), not this bootcamp. The file is my user-level settings, so every project sees it, but those rules name the other project's folder and apply only in Auto mode, so they don't affect `learn-mcp`.
  - ✅ **GitHub `repo` scope:** checked with `gh auth status`. It matches the report: logged in as `Aqsagull99`, with token scopes `gist`, `read:org` and `repo`. `repo` lets this token push to all my repositories, not just this fork, which is why I keep committing and pushing to myself in GitHub Desktop.
  - ✅ **Cloudflare `billing (write)`:** checked with `npx.cmd wrangler whoami` in `step-04-auth`. It matches the report: Wrangler is logged in with an OAuth token whose permissions include Workers, KV, D1 and `billing (write)`. (In PowerShell, plain `npx` failed because the execution policy blocks `npx.ps1`; `npx.cmd` runs the same program without changing that policy.) I made this Cloudflare account for the bootcamp, as the README recommends. I may use it for my own projects in the future; if I do, I will give Wrangler a token without billing rights, or keep the bootcamp on a separate account.

### 1. Git and GitHub

I committed, tagged and pushed steps 01 to 03 myself in GitHub Desktop (`step-01-done`, `step-02-done` and `step-03-done` are on my fork). Then I did this check's own test, all in GitHub Desktop:

- In the **Changes** tab I selected only this file and read its diff. In one sentence: the diff adds my step 00 notes, with my tool versions on Windows 10 in PowerShell (Node.js, npm, Git and Wrangler) and the results of checks 2 to 7, while check 1 still needed this file to be committed, tagged and pushed.
- I committed it to `main` as `step-00: readiness check` (commit `6987d21`).
- In the **History** tab I created the tag `step-00-done` on that commit.
- I clicked **Push origin**, and checked on GitHub that the commit and the tag `step-00-done` are on my fork, `Aqsagull99/learn-mcp`.

## Reflection

- **What I learned:** I understood the basics of Git and GitHub, terminal commands, environment variables, TypeScript, HTTP requests, JSON responses, SQL JOINs, primary and foreign keys, and keeping secrets safe.
- **What was hard, and how I got past it:** Some technical concepts confused me, especially environment variables, API responses and the SQL query. I ran the commands, looked at the output, and understood the concepts with the help of examples.
- **What I will learn next on my own:** I want to learn SQL and database relationships, authentication, API security, tenant isolation and the Git and GitHub workflow more deeply, in practice.
