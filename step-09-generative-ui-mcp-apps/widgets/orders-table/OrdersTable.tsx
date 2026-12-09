import { useEffect, useState } from "react";
import type { ListOrdersFilters, Order, OrdersPage } from "../../src/order-shapes";
import { formatCount, formatDate, formatMoney } from "../shared/format";
import { errorText, useToolResult } from "../shared/useToolResult";
import "./orders-table.css";

/** The filters the model used, so "Load more" asks for the same orders. Nothing about the company: that comes from the token. */
function filtersFrom(input: Record<string, unknown>): ListOrdersFilters {
  const filters: ListOrdersFilters = {};
  for (const key of ["from", "to", "customer", "product"] as const) {
    if (typeof input[key] === "string") filters[key] = input[key];
  }
  if (typeof input.limit === "number") filters.limit = input.limit;
  return filters;
}

/** The filters as short labels above the table, so the user sees what was asked. */
function filterLabels(filters: ListOrdersFilters): string[] {
  const labels: string[] = [];
  if (filters.from || filters.to) labels.push(`${filters.from ? formatDate(filters.from) : "start"} – ${filters.to ? formatDate(filters.to) : "today"}`);
  if (filters.customer) labels.push(`customer: ${filters.customer}`);
  if (filters.product) labels.push(`product: ${filters.product}`);
  return labels;
}

/**
 * The company's orders as a table, shown with every list_orders result.
 * "Load more" calls list_orders again through the host (app.callServerTool)
 * with the same filters and the page's cursor. The host sends that call with
 * the user's own token, so the server resolves the company again and the next
 * page can only be the same company's orders.
 */
export function OrdersTable() {
  const { app, state, input, connectionError } = useToolResult<OrdersPage>("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model starts the table again from its first page.
  useEffect(() => {
    if (state.status !== "ready") return;
    setOrders(state.data.orders);
    setNextCursor(state.data.nextCursor);
    setLoadError(null);
  }, [state]);

  async function loadMore() {
    if (!app || !nextCursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...filtersFrom(input), cursor: nextCursor } });
      if (result.isError || !result.structuredContent) {
        setLoadError(errorText(result));
        return;
      }
      const page = result.structuredContent as OrdersPage;
      setOrders((shown) => [...shown, ...page.orders]);
      setNextCursor(page.nextCursor);
    } catch (error) {
      setLoadError(`Couldn't load more orders: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLoading(false);
    }
  }

  if (connectionError) return <p className="widget error">Couldn't connect to the chat: {connectionError.message}</p>;
  if (state.status === "waiting") return <p className="widget muted">Loading orders…</p>;
  if (state.status === "error") return <p className="widget error">{state.message}</p>;

  const { matching } = state.data;
  const labels = filterLabels(filtersFrom(input));

  return (
    <div className="widget orders">
      <header className="orders-header">
        <div>
          <strong>{formatCount(matching.orders)}</strong> {matching.orders === 1 ? "order" : "orders"} · revenue{" "}
          <strong>{formatMoney(matching.revenue)}</strong>
        </div>
        <div className="muted">
          Showing {formatCount(orders.length)} of {formatCount(matching.orders)}
        </div>
      </header>
      {labels.length > 0 && (
        <ul className="filters" aria-label="Filters">
          {labels.map((label) => (
            <li key={label}>{label}</li>
          ))}
        </ul>
      )}

      {orders.length === 0 ? (
        <p className="muted">No orders match these filters.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">Products</th>
                <th scope="col" className="number">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.order_id}>
                  <td className="number">#{order.order_id}</td>
                  <td className="nowrap">{formatDate(order.order_date)}</td>
                  <td>
                    {order.customer}
                    <div className="muted small">{order.city}</div>
                  </td>
                  <td className="items">{order.items}</td>
                  <td className="number">{formatMoney(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loadError && <p className="error">{loadError}</p>}
      {nextCursor && (
        <button type="button" onClick={loadMore} disabled={loading || !app}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}
