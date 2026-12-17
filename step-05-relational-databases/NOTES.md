**Live MCP URL:** https://learn-mcp-step-05.aqsagull.workers.dev/mcp

# Step 05 notes: Relational databases and normal forms with Neon

The step 4 server, now with a business database on Neon Postgres. D1 still holds only sign-in data. Neon holds Stockroom's sales.

- **Neon project:** `learn-mcp` (AWS Singapore). This step uses branch `step-05`, and experiments run on `step-05-dev`.
- **Driver:** `pg` (node-postgres) in `src/db.ts`. It is the only file that imports the driver. The `DATABASE_URL` uses `sslmode=verify-full` and has no `channel_binding=require`, because pg can't do channel binding inside a Worker.
- **Migrations:** `npm run db:migrate` applies `db/migrations/NNNN_name.sql` in order. Each file runs once, in its own transaction. Each file's name and checksum are recorded in `public.schema_migrations`.

## The flat spreadsheet (migration 0001)

`staging.flat_sales` holds the demo company's (`org_demo`) year of sales, December 2025 to November 2026. It has 756 rows, one per order line, for 306 orders, 12 customers and 15 products. Every row repeats the customer's name, email and city and the product's name, category and price. Five rows put several products in one cell, for example `"Basmati Rice 5kg, Sugar 1kg"` with quantity `"4, 10"`.

The anomalies, shown with queries on the dev branch (each change rolled back):

- **Update anomaly.** Al-Noor General Store moved from Lahore to Islamabad on 1 May 2026, and its 69 rows now say both cities (42 Lahore, 27 Islamabad). Fixing the city on one order changed 2 rows. After that, 11 rows dated after the move still said Lahore.
- **Insert anomaly.** A new product (Green Tea 250g) or a new customer (Hamza Store) can't be added before their first order. The insert fails: `null value in column "order_id" ... violates not-null constraint`.
- **Delete anomaly.** Order 306 is the only record of Bismillah Traders (its email and city) and of saffron (its price). Deleting the order deleted the customer and the product too.

All three have one cause: facts about customers and products live inside order lines.

## Normalizing, one form at a time

Each form is its own migration, so you can query every stage on the dev branch. The 1NF and 2NF tables stay in the `staging` schema. The final tables are in `public`.

### 1NF: one value per cell (migration 0002, `staging.sales_1nf`)

- **Rule.** Every cell holds one value, and there are no repeating groups.
- **What broke it.** `product_name`, `product_category`, `quantity` and `unit_price` held lists in 5 rows, for example `"Black Tea 950g, Mango Juice 1L, Biscuits Family Pack"` with quantity `"2, 12, 6"`. You can't add up `"2, 12, 6"`, and `product_name = 'Sugar 1kg'` misses sugar hidden inside a list.
- **Fix.** `unnest(...) with ordinality` splits the four lists side by side, giving one row per product. The 5 list rows became 11 rows, so 756 rows became 762. `quantity` and `unit_price` are now real numbers (`integer`, `numeric(10,2)`). A guard stops the migration if a row's lists have different lengths.
- **Key.** `(org_id, order_id, product_name)`: an order sells each product once.

### 2NF: every column depends on the whole key (migration 0003)

- **Rule.** With a composite key, every other column depends on the whole key, not just part of it.
- **What broke it.** In `sales_1nf`, with key `(org_id, order_id, product_name)`:
  - `order_date`, `customer_name`, `customer_email` and `customer_city` depend on the order alone.
  - `product_category` depends on the product alone.
  - Only `quantity` and `unit_price` need the whole key.
- **Fix.** Split by dependency:
  - `staging.orders_2nf` (306 rows, key `(org_id, order_id)`)
  - `staging.products_2nf` (15 rows, key `(org_id, product_name)`, with the latest price as `list_price`)
  - `staging.order_lines_2nf` (762 rows, keeping `quantity` and `unit_price`)
- **Guards.** The primary keys stop the migration if one order's lines disagreed about its date or customer. A check stops it if a product had two categories.

### 3NF: no column depends on another non-key column (migration 0004)

- **Rule.** Every non-key column describes the key, the whole key and nothing but the key. Each fact is stored once.
- **What broke it.**
  - In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, which isn't the key. They describe the customer, so they still repeat on every order. That is why Al-Noor still had two cities.
  - In `products_2nf`, `product_category` is a name shared by many products. Strictly, one text column doesn't break 3NF. We gave categories their own table because a category is a thing of its own: renaming it should touch one row, and a category should be able to exist before its first product.
- **Fix.** `customers`, `categories`, `products`, `orders` and `order_items` in `public`.
- **The two cities.** The data couldn't say which city is right. Even Al-Noor's latest order (26 Nov 2026) says Lahore. So migration 0004 writes the decision down: Stockroom confirmed the move, and the city is Islamabad. Any other customer with two cities stops the migration until someone decides.

### The copy we keep on purpose: `order_items.unit_price`

`products.list_price` is today's catalog price. `order_items.unit_price` is the price that order paid. It is a copy, so it breaks 3NF on purpose, because a sale's price must never change when the catalog does. Cooking Oil 5L went from 2,650 to 2,890 on 1 June 2026. Its list price is now 2,890, and its past sales still show both prices (2,650 and 2,890). Without the copy, every past oil sale would be re-priced and last year's revenue would change.

### Checks after normalizing

- Revenue is the same in both designs: Rs 3,413,520.00 from `staging.sales_1nf` and from `order_items`.
- Counts: 12 customers, 8 categories, 15 products, 306 orders, 762 order items.

## Keys, constraints and the company

Every table starts with `org_id`, the company from step 4, and the company is part of every key (book lesson 19.7):

- **Primary keys:** `customers (org_id, customer_id)`, `categories (org_id, category_id)`, `products (org_id, product_id)`, `orders (org_id, order_id)`, `order_items (org_id, order_id, line_no)`.
- **Foreign keys include `org_id`,** for example `orders (org_id, customer_id) → customers (org_id, customer_id)`. A row can only point at a row of the same company. Tested on the dev branch: an order for company `org_other` pointing at demo customer 2 was rejected with `violates foreign key constraint "orders_org_id_customer_id_fkey"`.
- **NOT NULL** on every column.
- **CHECK:** `quantity > 0`, `unit_price > 0`, `list_price > 0`, `line_no > 0`, non-empty names and cities, an `@` in emails, and `org_id` of 1 to 64 characters. Tested: a quantity of 0 was rejected.
- **UNIQUE:** one customer per email per company, one category name and one product name per company, and each product once per order. Tested: a second customer with Al-Noor's email was rejected.
- **Indexes** on the foreign keys and on `(org_id, order_date)`, for the joins and the monthly questions.

The ids are `generated by default as identity`. The migration gives the demo rows their ids, then moves each counter past them, so new rows never clash.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : "groups"

    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per org"
        text city
    }
    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per org"
    }
    products {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name "UNIQUE per org"
        numeric list_price "today's price, > 0"
    }
    orders {
        text org_id PK, FK
        int order_id PK
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        int order_id PK, FK
        int line_no PK
        int product_id FK
        int quantity "> 0"
        numeric unit_price "price at sale, a copy on purpose"
    }
```

## The tools

The KV notes tools, the `note://` resource and the `summarize_notes` prompt from steps 2 to 4 are gone, with the `NOTES` binding. The server now has:

| Tool | What it does |
| --- | --- |
| `who_am_i`, `list_company_members` | From step 4, unchanged (D1) |
| `describe_schema` | The five tables, their columns, keys and rules, and how many rows my company has in each. No sample rows, so the answer stays small |
| `answer_business_question` | One of ten named questions, optionally for a date range (`from`, `to`) and with a `limit` of 1 to 20: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `largest_orders`, `inactive_customers`, `price_changes`, `products_never_sold` |
| `compare_designs` | The same question asked of `staging.flat_sales` and of the normalized tables, with the differences spelled out: `total_revenue`, `units_by_product`, `customer_cities` |

How they stay safe:

- **No SQL from the model.** Every query is fixed SQL in `src/questions.ts` or `src/sales-tools.ts`. The model picks a question by name from an enum. Dates and the limit are checked by Zod and sent as parameters (`$2`, `$3`, `$4`), never pasted into the SQL. The inputs are `.strict()`, so extra fields such as `sql` or `orgId` are refused.
- **Scoped to the company.** `$1` in every query is the company from the verified token (`src/tenant.ts`), and every table in every query is filtered by it. Sales belong to the company, so every member of a company sees the same sales.
- **Read-only.** All three tools have `readOnlyHint: true`, and none of them writes.
- **Clear errors.** A database failure returns a short message the model can pass on, and the details go to the logs.

## Tests

`npm test` runs against real Postgres, not a mock, because a mock can't catch a wrong SQL statement. Each run gets a Neon branch of its own (`test/neon-branch.ts`):

1. It creates `test-run-<time>` from `production`, with a one-hour expiry.
2. It applies every migration, which proves they run cleanly on a fresh branch.
3. The tests run on it.
4. The branch is deleted at the end (`test/global-setup.ts`).

It needs `.secrets.neon-test` (git-ignored) with `NEON_API_KEY` and `NEON_PROJECT_ID`.

- `test/sales.test.ts` checks each of the ten questions against totals worked out by hand from a small fixture (`test/fixture.ts`). It also checks the three comparisons and `describe_schema`, and that bad input is refused: an unknown question, a `sql` argument, a bad date, `from` after `to`, and a limit over 20.
- `test/isolation.test.ts`: another company gets no rows from any question or comparison, and never sees the demo company. A member sees their company's sales. An `orgId` argument is refused. The database rejects an order pointing at another company's customer, a zero quantity, a negative price and a duplicate email.

Result: 5 test files, 55 tests passed, and no test branch was left behind.

## Deploy

- `.secrets.step-05` (git-ignored) holds the production `DATABASE_URL` for the `step-05` branch, and its own `BETTER_AUTH_SECRET`, different from the local one.
- `npm run db:migrate -- .secrets.step-05` applied 0001 to 0004 to the fresh `step-05` branch. A second run said "Nothing to apply".
- `npx wrangler deploy --secrets-file .secrets.step-05` deployed `learn-mcp-step-05` with both values stored as Wrangler secrets (checked with `wrangler secret list`).
- Checked live: `/` answers, `/mcp` without a token returns 401 with the sign-in metadata, and step 4's Worker still runs.
- The `step-05` and `step-05-dev` branches have no auto-delete. The unused `learn-mcp-step-05-notes` KV namespace was deleted.

## Testing in Claude and ChatGPT

I signed up on the live server, and `who_am_i` gave my company id. I ran `npm run db:seed-mine -- <id> .secrets.step-05` to copy the demo sales into my company. ChatGPT signed in with the same account and showed the same company id.

| Prompt | Tool the model used | Checked against the database |
| --- | --- | --- |
| Explain how my sales database is designed | `describe_schema` | 5 tables, with 12 customers, 8 categories, 15 products, 306 orders and 762 order items in my company |
| Top 5 customers by revenue, and their cities | `answer_business_question` (`best_customers`) | Khyber Wholesale, Peshawar: 327,580 from 28 orders |
| Revenue month by month, and the best month | `answer_business_question` (`monthly_revenue`) | August 2026: 320,350 from 26 orders. Lowest was May: 257,130 |
| Products sold at more than one price | `answer_business_question` (`price_changes`) | Only Cooking Oil 5L: 2,650 and 2,890 |
| Why the old spreadsheet gave Al-Noor two cities | `compare_designs` (`customer_cities`) | Flat table: Islamabad and Lahore. `customers` table: Islamabad only |

Screenshots (cropped to the chat): `claude.png`, `claude-2.png` and `claude-3.png` for Claude, and `chatgpt.png`, `chatgpt-2.png` and `chatgpt-3.png` for ChatGPT.

## Seeing the data in my own company

The sample data belongs to the demo company `org_demo`. To copy it into my own company:

1. Sign in to this step's server and run `who_am_i` to get my company id.
2. Run `npm run db:seed-mine -- <myOrgId>` (add `.secrets.step-05` as a second argument for the step-05 branch).

It copies all five tables and `staging.flat_sales` in one transaction, keeps the ids, and skips rows that are already there, so running it twice is safe. Tested on the dev branch with a test company, which was deleted afterwards.

## Reflection

- **What I learned:** I learned how to create and manage branches in Neon and understood their purpose. I also learned how to handle Neon connection issues, including the duplicate prefix in `.dev.vars` and the `channel_binding` problem.
- **What was hard, and how I got past it:** Understanding database anomalies was challenging. I explored update, insert and delete anomalies through SQL queries, using examples such as Al-Noor having two different cities and Bismillah Traders disappearing from the data.
- **What I will learn next on my own:** I want to learn more about PostgreSQL, especially how database relationships, primary keys, foreign keys and tenant isolation work together to keep business data accurate and secure.

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

This is the answer key from the Step 05 README (checked against it, all fifteen match). The practice questions are not graded.
