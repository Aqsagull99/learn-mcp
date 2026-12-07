import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Identity } from "./identity";
import { listNoteSummaries } from "./note-list";
import { noteKeys } from "./tenant";
import type { Note } from "./tools";

/**
 * Publishes every note as a read-only resource at note://{id}.
 *
 * A tool is picked by the model; a resource is picked by the user or the app,
 * who attaches it to the chat on purpose, like a file attached to an email.
 */
export function registerResources(server: McpServer, identity: Identity): void {
  // Only this user's notes are listed and read (see src/tenant.ts).
  const { keyFor } = noteKeys(identity);

  server.registerResource(
    "note",
    // A resource template: one URI pattern that covers every note.
    new ResourceTemplate("note://{id}", {
      // resources/list: one entry per note, built from the KV metadata only.
      list: async () => {
        const summaries = await listNoteSummaries(identity); // every KV page, not just the first
        const resources = summaries.map((note) => ({
          uri: `note://${note.id}`,
          name: note.id,
          title: `${note.account}: ${note.title}`,
          description: `${note.priority} priority note from ${note.createdAt.slice(0, 10)}`,
          mimeType: "text/markdown",
        }));
        return { resources };
      },
    }),
    {
      title: "Account note",
      description: "One saved sales note about a customer account, as Markdown.",
      mimeType: "text/markdown",
    },
    // resources/read: the full note, as Markdown the model can read.
    async (uri, variables) => {
      const id = String(variables.id);
      const note = await env.NOTES.get<Note>(keyFor(id), "json");
      if (!note) {
        // A resource read has no isError like a tool, so the message goes in the text itself.
        return {
          contents: [{ uri: uri.href, mimeType: "text/plain", text: `No note with id "${id}". It may have been deleted.` }],
        };
      }
      const text =
        `# ${note.title}\n\n` +
        `**Account:** ${note.account}  \n` +
        `**Priority:** ${note.priority}  \n` +
        `**Created:** ${note.createdAt}\n\n` +
        note.body;
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
