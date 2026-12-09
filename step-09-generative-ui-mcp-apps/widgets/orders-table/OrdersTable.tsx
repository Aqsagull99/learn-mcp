import { useToolResult } from "../shared/useToolResult";

/**
 * The part of list_orders' structuredContent this widget reads. A starting
 * point from the build setup (instruction 3): it proves the bundle loads,
 * connects to the host and gets the result. Instruction 4 turns it into the table.
 */
type OrdersResult = {
  orders: { order_id: number }[];
  matching: { orders: number; revenue: number };
};

export function OrdersTable() {
  const { state, connectionError } = useToolResult<OrdersResult>("OrdersTable");

  if (connectionError) return <p className="widget error">Couldn't connect to the chat: {connectionError.message}</p>;
  if (state.status === "waiting") return <p className="widget muted">Loading orders…</p>;
  if (state.status === "error") return <p className="widget error">{state.message}</p>;

  const { orders, matching } = state.data;
  return (
    <p className="widget">
      {matching.orders} order(s) match, revenue {matching.revenue}. This page has {orders.length}.
    </p>
  );
}
