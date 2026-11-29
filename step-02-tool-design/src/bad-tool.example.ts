// ⚠️ A DELIBERATELY BAD tool, kept only for comparison (see TOOL-DESIGN.md).
// It is never imported by src/index.ts, so the deployed server does not offer it.
// Compare it with create_note and delete_note in src/tools.ts.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    // ❌ Vague name: "do what with notes?"
    "notes",
    {
      // ❌ No description at all, so the model has to guess when to call it.

      // ❌ Loose schema: any action string, any data, no limits, nothing required.
      inputSchema: z.object({
        action: z.string(),
        data: z.any(), // any: on purpose, to show what a loose schema looks like
      }),

      // ❌ No annotations: the host can't tell this tool might delete things.
    },
    async ({ action, data }) => {
      // ❌ One tool does reads, writes and deletes, so it can't be marked safe or destructive.
      if (action === "add") {
        await env.NOTES.put(`note:${data.id}`, JSON.stringify(data)); // ❌ trusts the model's id
        return { content: [{ type: "text", text: "ok" }] }; // ❌ says nothing useful
      }
      if (action === "remove") {
        await env.NOTES.delete(`note:${data}`);
        return { content: [{ type: "text", text: "ok" }] };
      }
      // ❌ Opaque failure: the model can't tell what went wrong or how to fix it.
      throw new Error("bad action");
    },
  );
}
