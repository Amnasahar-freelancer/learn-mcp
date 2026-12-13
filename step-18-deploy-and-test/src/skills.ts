// Skills over MCP (step 10), served with the SDK's extension
// (@modelcontextprotocol/server/ext/skills, io.modelcontextprotocol/skills).
//
// What the SDK does: registers skills/list, skills/get and the skill:// file
// resources, declares the capability, checks every entry (names, sizes,
// digests) and attaches the cache hint to every result.
//
// What we decide here:
// * WHICH skills a caller sees. The source is built per request from the
//   verified tenant context (createServer(env, auth)), never from input:
//   - monthly-sales-review: shared, the same bytes for everyone, holds no
//     company's data and uses only company-scoped tools;
//   - company-playbook: built for the caller's company from its playbook in
//     Neon, read as that company under row-level security.
// * The CACHE SCOPE: "private" with ttlMs 0 for everything, because the list
//   itself depends on who is asking. Nothing here is ever cached as public.
// * The DIGESTS: each file's SHA-256 is computed from the exact bytes served,
//   so the playbook's digest changes whenever its settings change and the
//   client asks the user to approve the new content (the extension has no
//   version field).
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import { runAsTenant } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import { PLAYBOOK_SKILL_NAME, readPlaybook, renderPlaybookSkill } from "./playbook.js";
import { SHARED_SKILL_FILES } from "./skills/files.generated.js";
import { safeError } from "./redact.js";

export const SKILL_BASE_URI = "skill://";
export const SKILL_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;
export const skillUri = (name: string, file = "SKILL.md") => `${SKILL_BASE_URI}${name}/${file}`;

type Served = { skill: Skill; files: Record<string, string> };

export class TenantSkillSource implements SkillSource {
  #served: Promise<Served[]> | undefined;

  constructor(
    private readonly env: Env,
    private readonly auth: TenantContext,
  ) {}

  /** Everything this caller may see, built once per request. */
  served(): Promise<Served[]> {
    this.#served ??= this.#build();
    return this.#served;
  }

  async #build(): Promise<Served[]> {
    const out: Served[] = [];
    for (const [name, files] of Object.entries(SHARED_SKILL_FILES)) {
      out.push({ skill: await skillEntry(name, files, { baseUri: SKILL_BASE_URI }), files: { ...files } });
    }
    try {
      const playbook = await runAsTenant(this.env, this.auth, "read", (query) => readPlaybook(query, this.auth.orgId));
      const files = { "SKILL.md": renderPlaybookSkill(playbook) };
      out.push({ skill: await skillEntry(PLAYBOOK_SKILL_NAME, files, { baseUri: SKILL_BASE_URI }), files });
    } catch (error) {
      // Fail closed: without the company's own data there is no playbook skill
      // (never another company's, never a stale one). Log the message only.
      console.error("company-playbook skill unavailable:", safeError(error));
    }
    return out;
  }

  async list() {
    return { skills: (await this.served()).map((s) => s.skill) };
  }

  async get(uri: string) {
    return (await this.served()).find((s) => s.skill.uri === uri)?.skill;
  }

  /** Also listed in resources/list, so the MCP Inspector and clients without the extension can find and read them. */
  async listResources() {
    return (await this.served()).map((s) => ({
      uri: s.skill.uri,
      name: s.skill.frontmatter.name,
      description: s.skill.frontmatter.description,
      mimeType: "text/markdown",
    }));
  }

  async read(uri: string) {
    for (const s of await this.served()) {
      for (const [file, text] of Object.entries(s.files)) {
        if (uri === `${SKILL_BASE_URI}${s.skill.frontmatter.name}/${file}`) return { text, mimeType: "text/markdown" };
      }
    }
    return undefined;
  }
}

/** Serve this caller's skills on a server built for one request. */
export function registerSkills(server: McpServer, env: Env, auth: TenantContext): void {
  new SkillsExtension({ source: new TenantSkillSource(env, auth), baseUri: SKILL_BASE_URI, cacheHint: SKILL_CACHE_HINT }).attach(server);
}
