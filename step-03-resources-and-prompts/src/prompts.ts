import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * One prompt: a ready-made request a person picks (often from a "/" menu).
 * It only writes the message; the model then does the work with the notes
 * tools. Reusable procedures are usually shipped as skills now (step 10),
 * so this server keeps to a single, small prompt.
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize the saved sales notes, either all of them or only one customer account's, " +
        "grouped by account with the follow-ups that need action first.",
      argsSchema: z.object({
        account: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("Only summarize this customer account's notes, for example 'Karachi Foods'. Leave empty for all accounts."),
      }),
    },
    ({ account }) => {
      const scope = account ? `the notes for the account "${account}"` : "all my saved notes";
      const listCall = account ? `list_notes with account "${account}"` : "list_notes";
      return {
        description: `Summary of ${scope}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Please summarize ${scope} from Stockroom.\n\n` +
                `1. Call ${listCall} to see which notes exist.\n` +
                "2. Read each note in full with get_note (or from its note:// resource if it is attached).\n" +
                "3. Group the summary by account. For each account, list what was discussed in one or two lines.\n" +
                "4. Finish with a short 'Follow-ups' list, high-priority notes first.\n\n" +
                "Use only what the notes say. If there are no notes, say so instead of guessing.",
            },
          },
        ],
      };
    },
  );
}
