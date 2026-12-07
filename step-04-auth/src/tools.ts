import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Identity } from "./identity";
import { noteKeys } from "./tenant";

// ---------------------------------------------------------------------------
// The shape of a note, and how it is stored in Workers KV
// ---------------------------------------------------------------------------

const PRIORITIES = ["low", "normal", "high"] as const;

/** One account note, as Stockroom's sales reps write it. */
export interface Note {
  id: string;
  account: string;
  title: string;
  body: string;
  priority: (typeof PRIORITIES)[number];
  createdAt: string;
}

/**
 * The short version of a note, kept as KV metadata next to the key.
 * list_notes reads only this, so it never loads every note body.
 */
export type NoteSummary = Omit<Note, "body">;


/** A short, readable id such as "note_k3x9p2ab". */
function newNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

// Reused by get_note and delete_note, so both accept exactly the same ids.
const noteIdSchema = z
  .string()
  .regex(/^note_[a-z0-9]{8}$/, "Note ids look like note_k3x9p2ab.")
  .describe("The note's id, for example 'note_k3x9p2ab'. Get it from list_notes.");

const summarySchema = z.object({
  id: z.string(),
  account: z.string(),
  title: z.string(),
  priority: z.enum(PRIORITIES),
  createdAt: z.string(),
});

const noteSchema = summarySchema.extend({ body: z.string() });

/** A recoverable error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

// ---------------------------------------------------------------------------
// The four notes tools
// ---------------------------------------------------------------------------

/**
 * Registers the notes tools on a server. It runs once per request on a new
 * server, so nothing is kept in memory: every note is read from and written
 * to the NOTES KV namespace, which every copy of the Worker shares.
 */
export function registerTools(server: McpServer, identity: Identity, onNotesChanged: () => void): void {
  // Every key below is inside this user's own prefix (see src/tenant.ts).
  const { prefix, keyFor } = noteKeys(identity);

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List your own saved sales notes in the company you signed in to, newest first, optionally only for one customer account. " +
        "Returns each note's id, account, title, priority and date, but not its full text: " +
        "use get_note with an id to read a whole note.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Only return notes for this customer account, for example 'Karachi Foods'. Not case-sensitive."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(summarySchema),
        total: z.number().describe("How many notes matched before the limit was applied."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account, limit }) => {
      // KV returns keys with their metadata, so this needs no extra reads.
      const listed = await env.NOTES.list<NoteSummary>({ prefix });
      let summaries = listed.keys.flatMap((key) => (key.metadata ? [key.metadata] : []));

      if (account) {
        const wanted = account.toLowerCase();
        summaries = summaries.filter((note) => note.account.toLowerCase() === wanted);
      }

      summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const notes = summaries.slice(0, limit);

      const scope = account ? ` for ${account}` : "";
      const text =
        notes.length === 0
          ? `No notes found${scope}.`
          : `${summaries.length} note(s)${scope}. Showing ${notes.length}:\n` +
            notes.map((n) => `- ${n.id} · ${n.account} · ${n.title} (${n.priority})`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, total: summaries.length },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Read one saved sales note in full, including its body text, by its id. " +
        "If you don't know the id, call list_notes first.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<Note>(keyFor(id), "json");
      if (!note) {
        return toolError(`No note with id "${id}". Call list_notes to see the ids that exist.`);
      }
      return {
        content: [{ type: "text", text: `${note.title} (${note.account}, ${note.priority})\n\n${note.body}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Save a new sales note about a customer account, for example after a call or a visit. " +
        "Returns the new note with its id. It always creates a new note: it never edits an existing one.",
      inputSchema: z.object({
        account: z.string().trim().min(1).max(100).describe("The customer account the note is about, for example 'Karachi Foods'."),
        title: z.string().trim().min(1).max(120).describe("A short title for the note, for example 'Wants a price list'."),
        body: z.string().trim().min(1).max(2000).describe("The full note text, up to 2,000 characters."),
        priority: z
          .enum(PRIORITIES)
          .default("normal")
          .describe("How urgent the follow-up is: 'low', 'normal' or 'high'. Defaults to 'normal'."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      // Not read-only (it writes), but not destructive: it only adds a note.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, title, body, priority }) => {
      const note: Note = { id: newNoteId(), account, title, body, priority, createdAt: new Date().toISOString() };
      const summary: NoteSummary = {
        id: note.id,
        account: note.account,
        title: note.title,
        priority: note.priority,
        createdAt: note.createdAt,
      };

      // The full note is the value; the summary rides along as metadata for list_notes.
      await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
      onNotesChanged(); // a new note means a new note:// resource

      return {
        content: [{ type: "text", text: `Saved note ${note.id} for ${note.account}: "${note.title}".` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one saved sales note by its id. This cannot be undone. " +
        "If you don't know the id, call list_notes first.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ deletedId: z.string() }),
      // Destructive: hosts should ask the user before running it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(keyFor(id));
      if (existing === null) {
        return toolError(`No note with id "${id}", so nothing was deleted. Call list_notes to see the ids that exist.`);
      }
      await env.NOTES.delete(keyFor(id));
      onNotesChanged(); // that note:// resource is gone
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { deletedId: id },
      };
    },
  );
}
