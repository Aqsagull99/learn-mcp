import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built from widgets/ by scripts/build-widgets.mjs (npm run build:widgets).
import { WIDGET_HTML, type WidgetName } from "../dist/widgets/index";

/** The ui:// address of each widget. A tool names one in _meta.ui.resourceUri to show it. */
export const widgetUri = (name: WidgetName) => `ui://stockroom/${name}.html`;

/** What each widget is, for the host's resource list. */
const DESCRIPTIONS: Record<WidgetName, string> = {
  "orders-table": "Orders table: the company's individual orders, page by page, with a Load more button. Shown with list_orders.",
  "sales-chart": "Sales chart: the company's revenue by month (columns) or by product or customer (bars). Shown with get_sales_summary.",
  "order-form": "Order form: pick a customer and products, set quantities and record the order (it calls create_order through the host). Shown with open_order_form.",
  "task-status":
    "Sales report card: a report's progress (months read) while it is built, checking get_report_status every few seconds, then the finished report. " +
    "Shown with start_sales_report, generate_sales_report and get_report_status.",
};

/**
 * Registers every built widget as an MCP Apps UI resource, with the standard
 * MCP Apps MIME type so any host that supports MCP Apps (Claude, ChatGPT)
 * renders it in a sandboxed iframe.
 *
 * The HTML is the same for every company: it holds no data. A widget gets its
 * data only from the result of the tool that shows it, which the tenant module
 * has already limited to the caller's company. No external domains are
 * declared (no _meta.ui.csp), so the host's default policy blocks every
 * network request from the widget; it talks only to the host.
 */
export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGET_HTML) as WidgetName[]) {
    const uri = widgetUri(name);
    registerAppResource(server, name, uri, { description: DESCRIPTIONS[name] }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[name] }],
    }));
  }
}
