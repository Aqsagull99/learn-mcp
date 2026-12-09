import type { SalesSummary } from "../../src/order-shapes";
import { formatCount, formatDate, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./sales-chart.css";

/** One bar: its label, its revenue, and the second number the query gives (orders or units sold). */
type Bar = { label: string; sub: string | null; revenue: number; detail: string };

const num = (value: unknown) => (typeof value === "number" ? value : Number(value ?? 0));

/** "2026-03" as "Mar 2026". */
function monthLabel(month: string): string {
  const date = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? month : date.toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
}

/**
 * The summary's rows as bars. The columns are the ones answer_business_question
 * already returns: month, orders, revenue; product, category, units_sold,
 * revenue; customer, city, orders, revenue.
 */
function barsOf(summary: SalesSummary): Bar[] {
  return summary.rows.map((row) => {
    const revenue = num(row.revenue);
    if (summary.group_by === "month") {
      return { label: monthLabel(String(row.month)), sub: null, revenue, detail: `${formatCount(num(row.orders))} orders` };
    }
    if (summary.group_by === "product") {
      return { label: String(row.product), sub: row.category ? String(row.category) : null, revenue, detail: `${formatCount(num(row.units_sold))} units` };
    }
    return { label: String(row.customer), sub: row.city ? String(row.city) : null, revenue, detail: `${formatCount(num(row.orders))} orders` };
  });
}

const TITLES: Record<string, string> = { month: "Revenue by month", product: "Top products by revenue", customer: "Top customers by revenue" };

/**
 * get_sales_summary as a bar chart. Months are columns, oldest on the left, so
 * the trend reads left to right; products and customers are horizontal bars,
 * biggest first, so long names stay readable. Plain HTML and CSS, no chart
 * library: the bundle stays small and every colour comes from the host.
 */
export function SalesChart() {
  const { state, connectionError } = useToolResult<SalesSummary>("SalesChart");

  if (connectionError) return <p className="widget error">Couldn't connect to the chat: {connectionError.message}</p>;
  if (state.status === "waiting") return <p className="widget muted">Loading sales…</p>;
  if (state.status === "error") return <p className="widget error">{state.message}</p>;

  const summary = state.data;
  const bars = barsOf(summary);
  const max = Math.max(...bars.map((b) => b.revenue), 0);
  const share = (revenue: number) => (max > 0 ? Math.max((revenue / max) * 100, 1) : 0);
  const period =
    summary.from || summary.to ? `${summary.from ? formatDate(summary.from) : "start"} – ${summary.to ? formatDate(summary.to) : "today"}` : "All time";

  return (
    <figure className="widget chart">
      <figcaption className="chart-header">
        <div>
          <strong>{TITLES[summary.group_by] ?? "Sales"}</strong>
          <div className="muted small">{period}</div>
        </div>
        <div className="totals">
          <strong>{formatMoney(summary.total.revenue)}</strong>
          <div className="muted small">{formatCount(summary.total.orders)} orders in all</div>
        </div>
      </figcaption>

      {bars.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : summary.group_by === "month" ? (
        <ol className="columns" aria-label="Revenue by month">
          {bars.map((bar) => (
            <li key={bar.label} title={`${bar.label}: ${formatMoney(bar.revenue)}, ${bar.detail}`}>
              <span className="column-value small">{formatMoney(bar.revenue)}</span>
              <span className="column-track">
                <span className="column-fill" style={{ height: `${share(bar.revenue)}%` }} />
              </span>
              <span className="column-label small">{bar.label}</span>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="bars" aria-label={TITLES[summary.group_by]}>
          {bars.map((bar) => (
            <li key={`${bar.label}|${bar.sub}`}>
              <div className="bar-label">
                <span>{bar.label}</span>
                {bar.sub && <span className="muted small"> · {bar.sub}</span>}
              </div>
              <div className="bar-row">
                <span className="bar-track">
                  <span className="bar-fill" style={{ width: `${share(bar.revenue)}%` }} />
                </span>
                <span className="bar-value">{formatMoney(bar.revenue)}</span>
              </div>
              <div className="muted small">{bar.detail}</div>
            </li>
          ))}
        </ol>
      )}

      {summary.moreGroups && <p className="muted small">Only the top {bars.length} are shown; more exist.</p>}
    </figure>
  );
}
