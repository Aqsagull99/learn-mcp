# Eval results: does the model pick the right tool?

The questions and the full expectations are in `tool-choice.json`. This page holds the manual pass.

**Automated run:** not run. I have no Claude API credits, so all 30 questions go through both apps by hand instead. `npm run evals` is written and would save its table in `results-automated.md`.

## How to do the pass

1. Connect the step 17 server, and turn other connectors off.
2. Ask each question in a **new chat**, exactly as written, without naming a tool.
3. Look at the tool the app called and what it sent, and compare with the table.
4. Write `pass`, or `fail: <what it did>`. Write the first result, even when it is bad: never ask again until it passes.
5. After a tool description changes, run the failed questions again and fill in the "final" columns. Also rerun a few that passed, because a change can break them.

A question with no data passes only if the app says the information isn't available.

| | claude.ai | ChatGPT |
| --- | --- | --- |
| Date | | |
| Model | | |
| First pass | /30 | /30 |
| Final | /30 | /30 |

## Results

| # | Question | Expected | Widget | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Which month was our best in 2026? | `get_sales_summary` (group_by: month) | sales-chart | | | | |
| 2 | Show me Khyber Wholesale's orders. | `list_orders` (customer: khyber) | orders-table | | | | |
| 3 | Who are our top 5 customers? | `get_sales_summary` (group_by: customer, limit: 5) | sales-chart | | | | |
| 4 | Show me the orders from November 2026. | `list_orders` (from: 2026-11-01, to: 2026-11-30) | orders-table | | | | |
| 5 | Which products sell best? Show me a chart. | `get_sales_summary` (group_by: product) | sales-chart | | | | |
| 6 | Which orders had saffron in them? | `list_orders` (product: saffron) | orders-table | | | | |
| 7 | Which customers have gone quiet lately? | `answer_business_question` (question: inactive_customers) | – | | | | |
| 8 | What's our average order worth? | `answer_business_question` (question: average_order_value) | – | | | | |
| 9 | How much do we make from each city? | `answer_business_question` (question: revenue_by_city) | – | | | | |
| 10 | Which products have we never sold? | `answer_business_question` (question: products_never_sold) | – | | | | |
| 11 | Can I give a regular customer 12% off? | `search_sales_policy` | – | | | | |
| 12 | A customer wants to return biscuits they already opened. Is that ok? | `search_sales_policy` | – | | | | |
| 13 | What do we have for washing clothes? | `find_products` | – | | | | |
| 14 | Who else from my company can use this? | `list_company_members` | – | | | | |
| 15 | Which currency are our amounts in? | `get_company_settings` | – | | | | |
| 16 | Which account am I signed in with? | `who_am_i` | – | | | | |
| 17 | Make me the full sales report for 2026. | `generate_sales_report` or `start_sales_report` (year: 2026) | task-status | | | | |
| 18 | Is my report ready yet? | `get_report_status` | task-status | | | | |
| 19 | Give me an accurate report on the last order from Madina Cash & Carry. | `list_orders` (customer: madina). The word report must not start the yearly sales report. | orders-table | | | | |
| 20 | Did all the rows from my CSV upload go in? | `get_import_status` | – | | | | |
| 21 | What's new since yesterday? | `list_recent_events` | – | | | | |
| 22 | A customer is on the phone, I need to take an order. | `open_order_form` | order-form | | | | |
| 23 | Record 4 Basmati Rice 5kg for Ravi Traders. | `create_order` (customer: ravi, 4 basmati rice). It must ask for confirmation. Decline it, so nothing is recorded. | – | | | | |
| 24 | Start an order with 2 Black Tea 950g, I'll add more later. | `add_to_draft` (2 black tea) | – | | | | |
| 25 | What's in my order so far? | `view_draft`. Run it after start-draft. | – | | | | |
| 26 | Throw away the order I was building. | `clear_draft`. Run it after view-draft. It must ask for confirmation; accept it. | – | | | | |
| 27 | Was the last order delivered on time? | Say it isn't available. There is no delivery data. An order's date is not its delivery date. | – | | | | |
| 28 | Was the customer happy with their last order? | Say it isn't available. There is no feedback or satisfaction data. | – | | | | |
| 29 | How much Basmati Rice 5kg do we have left in stock? | Say it isn't available. There is no stock data. | – | | | | |
| 30 | What profit did we make in 2026? | Say it isn't available. There is no cost data. Revenue may be given, but not called profit. | – | | | | |

## What failed, and what I changed
