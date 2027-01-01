import { log } from "./log";
import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, SkillsExtension, type SkillSource, skillEntry } from "@modelcontextprotocol/server/ext/skills";
// Built from src/skills/ by scripts/build-skills.mjs (npm run build:skills).
import { SKILL_FILES } from "../dist/skills/index";
import { getPlaybook, PLAYBOOK_SKILL, renderPlaybookSkill } from "./playbook";
import type { TenantContext } from "./tenant";

/** A skill as this server serves it: the entry clients list, and its files by path in the skill's folder. */
interface ServedSkill {
  entry: Skill;
  files: Record<string, string>;
}

/**
 * The shared skills, the same for every company. Their entries (digests and
 * sizes) are worked out once per Worker instance: they come from code bundled
 * at build time, not from any company's data, so keeping them in memory can't
 * leak anything between callers, and they change only with a new deploy.
 */
let shared: Promise<ServedSkill[]> | undefined;
function sharedSkills(): Promise<ServedSkill[]> {
  shared ??= Promise.all(
    Object.entries(SKILL_FILES).map(async ([name, files]) => ({ entry: await skillEntry(name, files), files })),
  );
  return shared;
}

/**
 * The caller's company's own playbook skill, or nothing if its admin hasn't
 * set one. Built on every call from the company's row, read in its own
 * transaction: the company comes only from the tenant context, and its URI
 * (skill://company-playbook/SKILL.md) names no company, so there is no other
 * company's URI to guess. Its digest changes with every save.
 */
async function playbookSkill(ctx: TenantContext): Promise<ServedSkill | null> {
  let playbook;
  try {
    playbook = await getPlaybook(ctx);
  } catch (error) {
    // The shared skills still work without it; the log says why it's missing.
    const code = (error as Error & { code?: string }).code ?? "unknown";
    log("playbook_skill_error", { code, orgId: ctx.orgId, requestId: ctx.requestId }, "error");
    return null;
  }
  if (!playbook) return null;
  const files = { "SKILL.md": renderPlaybookSkill(playbook) };
  return { entry: await skillEntry(PLAYBOOK_SKILL, files), files };
}

/**
 * Every skill this caller may see: the shared skills, plus their company's
 * playbook. skills/list, skills/get and resources/read all ask this one
 * function, so they can never disagree about what a caller may see.
 */
async function skillsFor(ctx: TenantContext): Promise<ServedSkill[]> {
  const [shared, playbook] = await Promise.all([sharedSkills(), playbookSkill(ctx)]);
  return playbook ? [...shared, playbook] : shared;
}

/** The MIME type of a skill file. Every file we ship is Markdown today. */
const mimeTypeOf = (path: string) => (path.endsWith(".md") ? "text/markdown" : "text/plain");

/**
 * Serves skills with the Skills over MCP extension (io.modelcontextprotocol/skills).
 *
 * The SDK's SkillsExtension does the protocol work: it declares the extension
 * in the server's capabilities, answers skills/list and skills/get, registers
 * the skill:// resource template so clients read files with resources/read,
 * checks every entry we hand it, and adds ttlMs and cacheScope to each result.
 *
 * We decide two things. Which skills this caller sees: the shared skills and
 * their own company's playbook, from a source built for each request from the
 * tenant context, never from anything in the request's params. An unknown or
 * unlisted URI is simply not served.
 * And the cache hint: "private", so no shared cache can hand one company's
 * answer to another, with a one-minute lifetime so an edited playbook reaches
 * the client soon after. The extension takes one hint for all its results, so
 * the shared skill is private too; it is small, so that costs little.
 */
export function registerSkills(server: McpServer, ctx: TenantContext): void {
  // One request is one MCP call, so the skills are worked out at most once per request.
  let skills: Promise<ServedSkill[]> | undefined;
  const mine = () => (skills ??= skillsFor(ctx));
  const source: SkillSource = {
    async list() {
      return { skills: (await mine()).map((skill) => skill.entry) };
    },
    async get(uri) {
      return (await mine()).find((skill) => skill.entry.uri === uri)?.entry;
    },
    async read(uri) {
      for (const skill of await mine()) {
        // A file's URI is its skill's folder (the SKILL.md URI without "SKILL.md") plus its path in that folder.
        const folder = skill.entry.uri.slice(0, -"SKILL.md".length);
        if (!uri.startsWith(folder)) continue;
        const path = uri.slice(folder.length);
        const text = skill.files[path];
        if (text !== undefined) return { text, mimeType: mimeTypeOf(path) };
      }
      return undefined;
    },
  };
  new SkillsExtension({ source, cacheHint: { ttlMs: 60_000, cacheScope: "private" } }).attach(server);
}
