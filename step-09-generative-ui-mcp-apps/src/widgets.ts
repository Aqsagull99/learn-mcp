import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built from widgets/ by scripts/build-widgets.mjs (npm run build:widgets).
import { WIDGET_HTML, type WidgetName } from "../dist/widgets/index";

/** The ui:// address of each widget. A tool names one in _meta.ui.resourceUri to show it. */
export const widgetUri = (name: WidgetName) => `ui://stockroom/${name}.html`;

/** What each widget is, for the host's resource list. */
const DESCRIPTIONS: Record<WidgetName, string> = {
  "orders-table": "An interactive table of the company's orders with a Load more button, shown with list_orders results.",
  "sales-chart": "A bar chart of the company's revenue by month, product or customer, shown with get_sales_summary results.",
  "order-form": "A form to pick a customer and products and record the order, shown with open_order_form; it calls create_order through the host.",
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
