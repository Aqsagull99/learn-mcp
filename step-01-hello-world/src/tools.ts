import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Stockroom's office is in Pakistan, so that is the default clock.
const DEFAULT_TIMEZONE = "Asia/Karachi";

/** True when the runtime's Intl data knows this IANA timezone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers this step's tools on a server. It is called once per request,
 * on a brand-new server, so nothing here may hold state between calls.
 */
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Greet a person by name with a short, friendly welcome message from Stockroom. " +
        "Use this when the user asks to say hello to someone. It does not look anyone up: " +
        "it only uses the name it is given.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Aqsa'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting that was produced."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! 👋 Welcome to Stockroom's MCP server.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time in an IANA timezone, such as 'Asia/Karachi', " +
        "'Europe/London' or 'America/New_York'. Defaults to Asia/Karachi (Pakistan time) " +
        "when no timezone is given. Use this for questions like 'what time is it in Dubai?'.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA timezone name, for example 'Asia/Dubai'. Defaults to 'Asia/Karachi'."),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The timezone the time is shown in."),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
        formatted: z.string().describe("The local date and time, readable by a person."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Not idempotent: the answer changes every time it is called.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? DEFAULT_TIMEZONE;

      // A recoverable error the model can fix by retrying, rather than a thrown exception.
      if (!isValidTimezone(tz)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${tz}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "America/New_York".`,
            },
          ],
        };
      }

      const now = new Date();
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: tz, iso: now.toISOString(), formatted };

      return {
        content: [{ type: "text", text: `It is ${formatted} in ${tz}.` }],
        structuredContent: output,
      };
    },
  );
}
