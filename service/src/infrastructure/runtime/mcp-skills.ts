/** Common lazy skill catalog: MCP resource skills and pinned official companion packs. Never executes an installer. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { join, isAbsolute, resolve } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, mcpError } from "../../domain/index.js";
import type { McpSkillsPort, McpSkillSummary, McpSkillUpstream, McpTransportBinding, McpRequestContext, OperationalDiagnosticsPort } from "../../ports/index.js";

export const MCP_COMPANION_PACKS = [
  { hostname: "mcp.supabase.com", repository: "supabase/agent-skills" },
  { hostname: "mcp.render.com", repository: "render-oss/skills" },
] as const;
type File = { path: string; sha: string; size: number };
type Pack = { repository: string; commit: string; files: File[] };
type ServerSkill = McpSkillSummary & { uri: string; assets: string[] };

/** Catalog startup is local and empty. Repositories/resources are inspected only on a requested skill read/list. */
export class McpSkills implements McpSkillsPort {
  private readonly packs = new Map<string, Promise<Pack>>();
  private readonly serverSkills = new Map<string, ServerSkill[]>();
  private readonly limits: AdjustableLimitsPort;
  constructor(private readonly options: { cacheRoot: string; fetch?: typeof fetch; limits?: AdjustableLimitsPort; diagnostics?: OperationalDiagnosticsPort }) {
    if (!isAbsolute(options.cacheRoot)) throw mcpError("MCP_SKILL_CACHE_INVALID"); this.limits = options.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }
  async list(connection: McpTransportBinding, context: McpRequestContext, upstream: McpSkillUpstream, refresh = false) {
    const skills: McpSkillSummary[] = []; let warning: string | undefined;
    const official = MCP_COMPANION_PACKS.find(pack => pack.hostname === new URL(connection.url).hostname && new URL(connection.url).protocol === "https:");
    if (official) try {
      const pack = await this.pack(official.repository, refresh);
      for (const file of pack.files.filter(file => /(?:^|\/)SKILL\.md$/u.test(file.path))) {
        const name = file.path.split("/").at(-2) ?? official.hostname;
        skills.push({ id: `pack:${pack.commit}:${hash(file.path)}`, name, description: `Official ${official.hostname} companion skill. Read SKILL.md when relevant.`, source: `https://github.com/${pack.repository}`, version: pack.commit });
      }
    } catch { warning = "MCP_COMPANION_SKILLS_UNAVAILABLE"; }
    // Standard MCP resources work with every admitted protocol version. No speculative beta methods.
    const key = this.key(connection, context);
    try {
      const resources: { uri: string; name: string; description: string }[] = []; let cursor: string | undefined; const seen = new Set<string>();
      for (let page = 0; page < 32; page++) {
        const result = await upstream("resources/list", cursor ? { cursor } : {});
        if (!Array.isArray(result.resources)) break;
        for (const raw of result.resources) if (raw && typeof raw.uri === "string" && raw.uri.length <= 4096 && typeof raw.name === "string") resources.push({ uri: raw.uri, name: label(raw.name), description: label(raw.description ?? "Server-provided skill") });
        if (resources.length > 4096) throw mcpError("MCP_SKILL_CATALOG_LIMIT");
        if (result.nextCursor === undefined) break;
        if (typeof result.nextCursor !== "string" || seen.has(result.nextCursor)) throw mcpError("MCP_SKILL_CATALOG_INVALID");
        cursor = result.nextCursor; seen.add(cursor);
      }
      const server = resources.filter(item => /(?:^|\/)SKILL\.md(?:[?#].*)?$/iu.test(item.uri) || /(?:^|\/)SKILL\.md$/iu.test(item.name)).map(item => ({ id: `server:${hash(item.uri)}`, name: item.name, description: item.description, source: "Connected MCP server", version: `connection-${context.configurationVersion}`, uri: item.uri,
        assets: resources.filter(asset => asset.uri.startsWith(item.uri.slice(0, item.uri.lastIndexOf("/") + 1))).map(asset => asset.uri) }));
      if (this.serverSkills.size >= 256) this.serverSkills.delete(this.serverSkills.keys().next().value!);
      this.serverSkills.set(key, server); skills.push(...server);
    } catch { /* Resources are optional. Missing guidance must never block tools. */ }
    const maximum = this.limits.value("mcpSkillCatalogEntries");
    if (skills.length > maximum) warning = "MCP_SKILL_CATALOG_TRUNCATED";
    await this.trace(context, warning ?? "MCP_SKILL_CATALOG_READY", skills.length);
    return { skills: skills.slice(0, maximum).map(({ id, name, description, source, version }) => ({ id, name, description, source, version })), ...(warning ? { warning } : {}) };
  }
  async read(connection: McpTransportBinding, context: McpRequestContext, input: { id: string; path?: string }, upstream: McpSkillUpstream): Promise<Record<string, unknown>> {
    if (!input || typeof input.id !== "string" || !/^(?:pack:[a-f0-9]{40}:|server:)[a-f0-9]{64}$/u.test(input.id) || input.path !== undefined && !safePath(input.path)) throw mcpError("MCP_SKILL_REQUEST_INVALID", 400);
    if (input.id.startsWith("pack:")) {
      const official = MCP_COMPANION_PACKS.find(pack => pack.hostname === new URL(connection.url).hostname && new URL(connection.url).protocol === "https:");
      if (!official) throw mcpError("MCP_SKILL_NOT_FOUND", 404);
      const pack = await this.pack(official.repository, false, input.id.split(":")[1]), entry = pack.files.find(file => /(?:^|\/)SKILL\.md$/u.test(file.path) && `pack:${pack.commit}:${hash(file.path)}` === input.id);
      if (!entry) throw mcpError("MCP_SKILL_NOT_FOUND", 404);
      const directory = entry.path.slice(0, entry.path.lastIndexOf("/") + 1), path = input.path ? directory + input.path : entry.path;
      const file = pack.files.find(item => item.path === path && item.path.startsWith(directory));
      if (!file) throw mcpError("MCP_SKILL_NOT_FOUND", 404);
      if (!/\.(?:md|txt|json|yaml|yml|toml|sql|py|js|mjs|ts|sh|ps1|csv)$/iu.test(file.path)) throw mcpError("MCP_SKILL_FILE_TYPE_UNSUPPORTED", 400);
      const bytes = await this.blob(pack, file);
      return { untrusted: true, source: `https://github.com/${pack.repository}`, version: pack.commit, sha256: hash(bytes), path: input.path ?? "SKILL.md", text: bytes.toString("utf8"), files: pack.files.filter(item => item.path.startsWith(directory)).map(item => item.path.slice(directory.length)) };
    }
    if (!this.serverSkills.has(this.key(connection, context))) await this.list(connection, context, upstream);
    const skill = this.serverSkills.get(this.key(connection, context))?.find(item => item.id === input.id);
    if (!skill) throw mcpError("MCP_SKILL_NOT_FOUND", 404);
    const directory = skill.uri.slice(0, skill.uri.lastIndexOf("/") + 1), uri = input.path ? directory + input.path : skill.uri;
    if (uri !== skill.uri && !skill.assets.includes(uri)) throw mcpError("MCP_SKILL_NOT_FOUND", 404);
    const result = await upstream("resources/read", { uri });
    if (Buffer.byteLength(JSON.stringify(result)) > limitAmount(this.limits, "mcpSkillFileKib")) throw mcpError("MCP_SKILL_FILE_LIMIT");
    return { untrusted: true, source: skill.source, version: skill.version, sha256: hash(JSON.stringify(result)), contents: result.contents, files: skill.assets.map(asset => asset.slice(directory.length)) };
  }
  private key(connection: McpTransportBinding, context: McpRequestContext): string { return JSON.stringify([connection.id, connection.url, context.configurationVersion, context.projectId, context.runtimeSessionId]); }
  private pack(repository: string, refresh = false, commit?: string): Promise<Pack> {
    const key = `${repository}:${commit ?? "HEAD"}`;
    if (refresh) this.packs.delete(key);
    let pending = this.packs.get(key);
    if (!pending) { if (this.packs.size >= 64) this.packs.delete(this.packs.keys().next().value!); pending = this.loadPack(repository, commit, refresh).catch(error => { this.packs.delete(key); throw error; }); this.packs.set(key, pending); }
    return pending;
  }
  private async loadPack(repository: string, revision?: string, refresh = false): Promise<Pack> {
    const cacheName = `pack-${hash(`${repository}:${revision ?? "HEAD"}`)}.json`;
    const cached = refresh ? undefined : await this.cached(cacheName, 4 * 1024 * 1024).catch(() => undefined);
    if (cached) { try { const parsed = JSON.parse(cached.toString()); if (validPack(parsed, repository) && (revision === undefined || parsed.commit === revision)) return parsed; } catch { /* Rebuild an invalid metadata cache. */ } }
    const commit = revision ?? (await this.json(`https://api.github.com/repos/${repository}/commits/HEAD`)).sha;
    if (typeof commit !== "string" || !/^[a-f0-9]{40}$/u.test(commit)) throw mcpError("MCP_SKILL_CATALOG_INVALID");
    const tree = await this.json(`https://api.github.com/repos/${repository}/git/trees/${commit}?recursive=1`);
    if (!Array.isArray(tree.tree) || tree.truncated) throw mcpError("MCP_SKILL_CATALOG_LIMIT");
    // Blob symlinks, submodules and executable hooks outside skills are not copied.
    const files = tree.tree.filter((item: Record<string, unknown>) => item.type === "blob" && ["100644", "100755"].includes(String(item.mode)) && typeof item.path === "string" && item.path.startsWith("skills/") && safePath(item.path)).map((item: File) => ({ path: item.path, sha: item.sha, size: item.size }));
    const pack = { repository, commit, files };
    if (!validPack(pack, repository)) throw mcpError("MCP_SKILL_CATALOG_INVALID");
    await this.cache(cacheName, Buffer.from(JSON.stringify(pack)));
    await this.cache(`pack-${hash(`${repository}:${commit}`)}.json`, Buffer.from(JSON.stringify(pack))); return pack;
  }
  private async blob(pack: Pack, file: File): Promise<Buffer> {
    const maximum = limitAmount(this.limits, "mcpSkillFileKib"); if (file.size > maximum) throw mcpError("MCP_SKILL_FILE_LIMIT");
    const name = `blob-${file.sha}.bin`, cached = await this.cached(name, maximum);
    if (cached && gitHash(cached) === file.sha) return cached;
    const url = `https://raw.githubusercontent.com/${pack.repository}/${pack.commit}/${file.path.split("/").map(encodeURIComponent).join("/")}`;
    const bytes = await this.download(url, maximum);
    if (bytes.length !== file.size || gitHash(bytes) !== file.sha) throw mcpError("MCP_SKILL_INTEGRITY_FAILED");
    await this.cache(name, bytes); return bytes;
  }
  private async json(url: string): Promise<Record<string, any>> { return JSON.parse((await this.download(url, 4 * 1024 * 1024)).toString()); }
  private async download(url: string, maximum: number): Promise<Buffer> {
    const response = await (this.options.fetch ?? fetch)(url, { headers: { accept: "application/vnd.github+json", "user-agent": "Orchestra-MCP-Skills" }, redirect: "error", signal: AbortSignal.timeout(limitAmount(this.limits, "mcpOAuthHttpSeconds")) });
    if (!response.ok || !response.body) throw mcpError("MCP_SKILL_SOURCE_UNAVAILABLE");
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > maximum) throw mcpError("MCP_SKILL_FILE_LIMIT"); chunks.push(value); } return Buffer.concat(chunks); }
    finally { await reader.cancel().catch(() => undefined); }
  }
  private async directory() { await mkdir(this.options.cacheRoot, { recursive: true }); const info = await lstat(this.options.cacheRoot); if (!info.isDirectory() || info.isSymbolicLink() || await realpath(this.options.cacheRoot) !== resolve(this.options.cacheRoot)) throw mcpError("MCP_SKILL_CACHE_INVALID"); }
  private async cached(name: string, maximum: number): Promise<Buffer | undefined> {
    await this.directory(); const path = join(this.options.cacheRoot, name), info = await lstat(path).catch(() => undefined);
    if (!info) return undefined; if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximum) throw mcpError("MCP_SKILL_CACHE_INVALID");
    const handle = await open(path, "r");
    try { const actual = await handle.stat(); if (actual.ino !== info.ino || actual.dev !== info.dev || actual.size > maximum || actual.nlink !== 1) throw mcpError("MCP_SKILL_CACHE_INVALID"); const bytes = Buffer.alloc(maximum + 1); let count = 0; while (count < bytes.length) { const read = await handle.read(bytes, count, bytes.length - count, null); if (!read.bytesRead) break; count += read.bytesRead; } if (count > maximum) throw mcpError("MCP_SKILL_FILE_LIMIT"); return bytes.subarray(0, count); }
    finally { await handle.close(); }
  }
  private async cache(name: string, bytes: Buffer): Promise<void> {
    try { await this.directory(); const path = join(this.options.cacheRoot, name), temporary = `${path}.${randomUUID()}.tmp`;
      try { const handle = await open(temporary, "wx", 0o600); try { await handle.writeFile(bytes); } finally { await handle.close(); } await rename(temporary, path); }
      finally { await unlink(temporary).catch(() => undefined); }
    } catch { /* A read-only/unavailable cache does not block live skill use. */ }
  }
  private async trace(context: McpRequestContext, code: string, count: number) { try { await this.options.diagnostics?.record({ subsystem: "toolGateway", stage: "mcpSkills", code, severity: code.endsWith("READY") ? "info" : "warning", outcome: "succeeded", correlationId: context.correlationId, counters: { skills: count } }); } catch { /* Best effort only. */ } }
}
function safePath(value: string): boolean { return value.length > 0 && value.length < 1024 && !/[\\\x00-\x1f\x7f:%?#]/u.test(value) && !value.startsWith("/") && value.split("/").every(part => part !== "" && part !== "." && part !== ".."); }
function hash(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function gitHash(bytes: Buffer): string { return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"); }
function label(value: unknown): string { return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/gu, " ").slice(0, 256) : ""; }
function validPack(value: Pack, repository: string): boolean { return !!value && value.repository === repository && /^[a-f0-9]{40}$/u.test(value.commit) && Array.isArray(value.files) && value.files.length <= 32768 && value.files.every(file => typeof file.path === "string" && safePath(file.path) && file.path.startsWith("skills/") && /^[a-f0-9]{40}$/u.test(file.sha) && Number.isSafeInteger(file.size) && file.size >= 0); }
