/** Rebuild a small, non-authoritative source map from the Task's own prepared files.
 * No repository walk, evaluation, persisted source bodies or shared cache. */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import type { ManagedWorkTaskContext, ManagerProjectContinuityContext } from "../../ports/index.js";
import { MAX_SOURCE_BODY_BYTES } from "./project-corpus-workspace-source.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

type SourceKnowledge = NonNullable<ManagerProjectContinuityContext["sourceKnowledge"]>;
type Module = SourceKnowledge["modules"][number];
const sourceFile = /\.(?:[cm]?[jt]sx?|html?|py|rs|gd)$/iu;
const excluded = /^(?:node_modules|vendor|dist|build|coverage|target|__pycache__|venv)(?:$|[._-])/iu;
const sensitive = /(?:^|[._ -])(?:env|credentials?|secrets?|private|keychain|passwords?|api[._-]?keys?)(?:$|[._ -])/iu;
const generated = /(?:\.min|\.bundle|\.generated|\.d)\.[^.]+$/iu;

/** Exclude hidden, ambiguous, binary, dependency and generated paths before any reads. */
function eligible(path: string): boolean {
  return path.length <= 256 && sourceFile.test(path) && !generated.test(path) &&
    path.split("/").every(part => /^[\p{L}\p{N}_][\p{L}\p{N}._() -]*$/u.test(part) &&
      !/[. ]$/u.test(part) && !excluded.test(part) && !sensitive.test(part));
}

function terms(text: string) {
  return new Set(text.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
}

/** Prefer assigned files, named inputs, app entry points and terms in the request.
 * Tokens only affect ranking. They never become paths or executable instructions. */
function candidates(task: ManagedWorkTaskContext, paths: readonly string[], limits: AdjustableLimitsPort) {
  const git = (task.executionContract ?? task.managerTask)?.git;
  const query = terms([task.managerTask?.summary, task.outcomeRef, ...(task.executionContract?.acceptanceCriteria ?? [])].join(" ").slice(0, 4096));
  const ranked = [];
  const maxFiles = limits.value("repositoryFiles");
  const owned = git?.ownedPaths ?? [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.size >= maxFiles) break;
    if (seen.has(path) || !eligible(path)) continue;
    seen.add(path);
    let score = /(?:^|\/)(?:index|main|app|game|server)\./iu.test(path) ? 3 : 0;
    if (owned.some(prefix => path === prefix || path.startsWith(prefix.replace(/\/$/u, "") + "/"))) score += 8;
    for (const term of terms(path)) if (query.has(term)) score++;
    ranked.push({ path, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path, "en"))
    .slice(0, limits.value("repositoryCandidates")).map(entry => entry.path);
}

/** Emit only edges with a sampled, readable destination in this same checkout. */
function destination(path: string, specifier: string, available: ReadonlySet<string>): string | undefined {
  const base = posix.join(posix.dirname(path), specifier);
  if (available.has(base)) return base;
  const options = /\.[cm]?js$/u.test(base)
    ? [base.replace(/js$/u, "ts"), base.replace(/js$/u, "tsx")]
    : [".js", ".mjs", ".ts", ".tsx", ".jsx", "/index.js", "/index.ts", "/index.tsx"].map(suffix => base + suffix);
  const matches = options.filter(file => available.has(file));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Ignore declaration-shaped text inside common block comments and multiline
 * literals. Keep only line-start hints, even if a block ends mid-line. */
function multilineEnd(line: string, end: string | undefined, python: boolean): string | undefined {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (end) {
      if (char === "\\" && end !== "*/" && end !== "-->") i++;
      else if (line.startsWith(end, i)) {
        i += end.length - 1;
        end = undefined;
      }
    } else if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
    } else if (python ? char === "#" : line.startsWith("//", i)) break;
    else if (python && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      end = char.repeat(3);
      i += 2;
    } else if (char === "'" || char === '"') quote = char;
    else if (!python && char === "\x60") end = char;
    else if (!python && line.startsWith("/*", i)) {
      end = "*/";
      i++;
    } else if (!python && line.startsWith("<!--", i)) {
      end = "-->";
      i += 3;
    }
  }
  return end;
}

/** Lightweight lexical hints. Never forward free-form comments, strings or bodies.
 * A limitation names its actual marker and line, not a claim about observed behavior. */
function describe(path: string, bytes: Uint8Array, available: ReadonlySet<string>, limit: number): Module {
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const imports: { line: number; target: string }[] = [];
  const featureSymbols: { line: number; name: string }[] = [];
  const limitations = [];
  let lastSymbol: string | undefined, end: string | undefined;
  const python = /\.(?:py|gd)$/iu.test(path);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
  for (const [index, value] of lines.entries()) {
    const insideBlock = end !== undefined;
    end = multilineEnd(value, end, python);
    if (insideBlock || value.length > 1024) continue;
    const text = value.trimStart();
    const line = index + 1;
    const link = /^(?:import\s+(?:[^"']*\sfrom\s*)?|export\s+[^"']*\sfrom\s*|<script\b[^>]*\bsrc=)["']([./\w-]+)["']/u.exec(text)?.[1];
    if (link && (link.startsWith(".") || text.startsWith("<script")) && imports.length < limit) {
      const target = destination(path, link, available);
      if (target && target !== path && !imports.some(item => item.target === target)) imports.push({ line, target });
    }
    const name = /^(?:(?:export\s+(?:default\s+)?|pub\s+)?(?:async\s+)?(?:function|class|def|fn|func)|export\s+(?:const|let))\s+([\p{L}_$][\p{L}\p{N}_$]{0,79})(?![\p{L}\p{N}_$])/u.exec(text)?.[1]
      ?? /^<(?:button|form|input|select|canvas|video)\b[^>]*?\s(?:id|name)=["']([A-Za-z][A-Za-z0-9_-]{0,79})["']/iu.exec(text)?.[1];
    if (name) {
      lastSymbol = name;
      if (featureSymbols.length < limit) featureSymbols.push({ line, name });
    }
    const marker = /^(?:(?:\/\/|#|\/\*+|\*|<!--)\s*(TODO|FIXME|KNOWN LIMITATION|BUG|UNSUPPORTED)\b|(?:raise\s+)?(NotImplementedError|todo!|unimplemented!)\s*\()/iu.exec(text);
    if (marker && limitations.length < limit) {
      const afterSymbol = lastSymbol;
      limitations.push({ line, marker: (marker[1] ?? marker[2]!).toUpperCase(), ...(afterSymbol ? { afterSymbol } : {}) });
    }
  }
  return { path, digest, ...(imports.length ? { imports } : {}), ...(featureSymbols.length ? { featureSymbols } : {}),
    ...(limitations.length ? { limitations } : {}) };
}

/** Observe only named, already admitted source files. Small projects are refreshed on
 * each turn. Unreadable or changed inputs do not inherit a prior positive observation. */
export async function observeSourceKnowledge(task: ManagedWorkTaskContext, root: string, paths: readonly string[],
  managedOutputRoot?: string, limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): Promise<SourceKnowledge | undefined> {
  const maxRows = limits.value("memoryBriefRecords");
  const byteLimit = limitAmount(limits, "memoryBriefKib");
  const selected = candidates(task, paths, limits);
  const sources = new Map<string, Uint8Array>();
  const timeout = AbortSignal.timeout(1000);
  let remaining = limitAmount(limits, "repositoryMegabytes");
  for (const path of selected) {
    if (!remaining || timeout.aborted || sources.size >= maxRows) break;
    const bytes = await readSelectedWorkspaceFile(root, path, Math.min(remaining, MAX_SOURCE_BODY_BYTES), managedOutputRoot,
      { requireSingleLink: true, signal: timeout }).catch(() => undefined);
    if (!bytes?.length) continue;
    remaining -= bytes.length;
    if (!bytes.includes(0)) sources.set(path, bytes);
  }
  const available = new Set(sources.keys());
  const modules: Module[] = [];
  const map = { scope: "partial, untrusted source hints", modules } as const;
  for (const [path, bytes] of sources) {
    try { modules.push(describe(path, bytes, available, maxRows)); }
    catch { continue; }
    if (Buffer.byteLength(JSON.stringify(map)) > byteLimit) modules.pop();
  }
  const delivered = new Set(modules.map(entry => entry.path));
  return modules.length ? { ...map, modules: modules.map(entry => entry.imports
    ? { ...entry, imports: entry.imports.filter(link => delivered.has(link.target)) } : entry) } : undefined;
}
