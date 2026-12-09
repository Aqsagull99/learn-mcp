// The one way every widget talks to the host, using only the standard MCP Apps
// API (@modelcontextprotocol/ext-apps), so the same widget works in Claude and
// ChatGPT. Nothing here is host-specific: no window.openai, no Claude-only keys.
import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

/** What a widget can be showing: waiting, the tool's data, or the tool's error. */
export type ToolResultState<T> =
  | { status: "waiting" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string };

/**
 * Connects to the host and keeps the latest result of the tool this widget is
 * linked to. The widget reads structuredContent (the tool's outputSchema, so
 * it has a fixed shape); the text content is for the model and for hosts
 * without MCP Apps. The data is the signed-in company's only, because the
 * server resolved the company from the token before running the tool.
 */
export function useToolResult<T>(name: string): { app: App | null; state: ToolResultState<T>; connectionError: Error | null } {
  const [state, setState] = useState<ToolResultState<T>>({ status: "waiting" });

  const { app, error } = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    // The iframe's height follows the content, so the host shows no inner scrollbar.
    autoResize: true,
    // Handlers are set before connect(), so the first result is never missed.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        if (result.isError) {
          const text = result.content?.find((item) => item.type === "text");
          setState({ status: "error", message: text && "text" in text ? text.text : "The tool returned an error." });
        } else if (result.structuredContent) {
          setState({ status: "ready", data: result.structuredContent as T });
        } else {
          setState({ status: "error", message: "The tool returned no data for this widget." });
        }
      };
      created.ontoolcancelled = () => setState({ status: "error", message: "The request was cancelled." });
    },
  });

  // The host's colours, fonts and light or dark theme, kept in step when they change.
  useHostStyles(app, app?.getHostContext());

  return { app, state, connectionError: error };
}
