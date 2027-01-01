/** Refresh a project inventory from admitted local files. Project only verified,
 * relevant coordinates into the Task brief. No source bodies enter storage. */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import type { ManagedWorkTaskContext, ManagerProjectContinuityContext } from "../../ports/index.js";
import { MAX_SOURCE_BODY_BYTES } from "./project-corpus-workspace-source.js";
import type { ProjectSourceInventory, SourceModule as Module } from "./project-source-inventory.js";
import { visibleSourceModules } from "./task-source-brief.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

type SourceKnowledge = NonNullable<ManagerProjectContinuityContext["sourceKnowledge"]>;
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

/** Prefer assigned files and matching symbols, then their direct dependencies
 * and consumers. Search terms can only reorder independently admitted paths. */
function relevance(task: ManagedWorkTaskContext) {
  const contract = task.executionContract ?? task.managerTask;
  const git = contract?.git;
  const query = terms([task.managerTask?.summary, task.outcomeRef, ...(contract?.acceptanceCriteria ?? [])].join(" ").slice(0, 4096));
  // Previous submissions suggest where to look. They cannot add a path to the
  // checkout or substitute a predecessor's digest for a fresh read.
  const related = new Set<string>();
  for (const item of task.projectBaseline?.linkedTaskHandoff?.items ?? []) {
    if (!Array.isArray(item.reportedFiles)) continue;
    for (const file of item.reportedFiles) {
      if (file && typeof file === "object" && !Array.isArray(file) && typeof file.path === "string") related.add(file.path);
    }
  }
  const owned = git?.ownedPaths ?? [];
  const matches = (value: string) => [...terms(value)].filter(term => query.has(term)).length;
  const wantsIssues = ["limitations", "limitation", "unsupported", "todo", "fixme", "bug"].some(word => query.has(word));
  function rank(paths: Iterable<string>, modules: ReadonlyMap<string, Module>) {
    const scores = new Map<string, number>();
    for (const path of paths) {
      const item = modules.get(path);
      let score = /(?:^|\/)(?:index|main|app|game|server)\./iu.test(path) ? 3 : 0;
      if (owned.some(prefix => path === prefix || path.startsWith(prefix.replace(/\/$/u, "") + "/"))) score += 8;
      if (wantsIssues && item?.limitations?.length) score += 5;
      score += 4 * matches(path);
      if (item?.featureSymbols?.length) score += 6 * Math.max(...item.featureSymbols.map(symbol => matches(symbol.name)));
      scores.set(path, score);
    }
    const adjacent = new Set<string>();
    for (const row of modules.values()) {
      for (const link of row.imports ?? []) {
        if ((scores.get(row.path) ?? 0) >= 4) adjacent.add(link.target);
        if ((scores.get(link.target) ?? 0) >= 4) adjacent.add(row.path);
      }
    }
    const score = (path: string) => scores.get(path)! + (adjacent.has(path) ? 4 : 0) + (related.has(path) ? 4 : 0);
    return [...scores.keys()].sort((a, b) => score(b) - score(a) || a.localeCompare(b, "en"));
  }
  return { rank, matches, related };
}

/** Resolve only unambiguous names in this checkout. The brief also requires a verified destination. */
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

/** Select the matching declarations even when a file defines more than fit in
 * the brief. Prune edges again after the serialized byte limit has been applied. */
function brief(fresh: ReadonlyMap<string, Module>, eligibleFiles: number, query: ReturnType<typeof relevance>,
  maxRows: number, byteLimit: number): SourceKnowledge | undefined {
  const modules: Module[] = [];
  const map = { scope: "partial, untrusted source hints", eligibleFiles, observedFiles: fresh.size, modules } as const;
  const selected = query.rank(fresh.keys(), fresh).slice(0, maxRows);
  for (const path of selected) {
    const item = fresh.get(path)!;
    const links = item.imports?.filter(link => selected.includes(link.target));
    const features = item.featureSymbols?.slice().sort((a, b) => query.matches(b.name) - query.matches(a.name));
    const issues = item.limitations?.slice().sort((a, b) => query.matches(b.afterSymbol ?? "") - query.matches(a.afterSymbol ?? ""));
    for (let count = maxRows; count >= 1; count--) {
      modules.push({ path, digest: item.digest, ...(links?.length && { imports: links.slice(0, count) }),
        ...(features?.length && { featureSymbols: features.slice(0, count) }),
        ...(issues?.length && { limitations: issues.slice(0, count) }) });
      if (Buffer.byteLength(JSON.stringify(map)) <= byteLimit) break;
      modules.pop();
    }
  }
  return modules.length ? { ...map, modules: visibleSourceModules(modules) } : undefined;
}

/** Refresh on local Task starts and follow-ups. Search the project beyond the
 * prompt allowance, continuing an interrupted scan on the next preparation.
 * Never emit a prior observation, even on timeout or a storage failure. */
export async function observeSourceKnowledge(task: ManagedWorkTaskContext, root: string, paths: readonly string[],
  managedOutputRoot?: string, limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS,
  inventory?: ProjectSourceInventory, current: () => boolean = () => true,
  onRelatedSource?: (path: string, digest: string, sizeBytes: number) => void): Promise<SourceKnowledge | undefined> {
  const maxRows = limits.value("memoryBriefRecords");
  const perFile = limits.value("repositoryCandidates");
  const allowed = new Set<string>();
  const fileLimit = limits.value("repositoryFiles");
  for (const path of paths) {
    if (allowed.size >= fileLimit) break;
    if (eligible(path)) allowed.add(path);
  }
  const signal = AbortSignal.timeout(1000);
  const prior = await inventory?.load(allowed, perFile, signal);
  const query = relevance(task);
  const first = query.rank(allowed, prior?.modules ?? new Map()).slice(0, maxRows);
  const ordered = [...allowed];
  const start = prior?.next ? Math.max(0, ordered.indexOf(prior.next)) : 0;
  const queue = new Set([...first, ...ordered.slice(start), ...ordered.slice(0, start)]);
  const fresh = new Map<string, Module>();
  let remaining = limitAmount(limits, "repositoryMegabytes");
  let next: string | undefined;
  for (const path of queue) {
    if (!current()) return undefined;
    if (!remaining || signal.aborted) { next = path; break; }
    const bytes = await readSelectedWorkspaceFile(root, path, Math.min(remaining, MAX_SOURCE_BODY_BYTES), managedOutputRoot,
      { requireSingleLink: true, signal }).catch(() => undefined);
    prior?.modules.delete(path);
    if (!bytes?.length) continue;
    remaining -= bytes.length;
    if (bytes.includes(0)) continue;
    let item: Module;
    try { item = describe(path, bytes, allowed, perFile); }
    catch { continue; }
    fresh.set(path, item);
    // Only this scan's successfully verified source files can inform a handoff.
    // Output may be a separately authorized mount, even in the same checkout.
    if (!signal.aborted && query.related.has(path) && !/^output\//iu.test(path)) {
      onRelatedSource?.(path, item.digest, bytes.length);
    }
  }
  // Old, unvisited rows can guide a later read but are never used as evidence.
  // Every visited row is replaced or removed, including unreadable and binary files.
  if (!current()) return undefined;
  if (inventory && prior) await inventory.save([...fresh.values(), ...prior.modules.values()], next).catch(() => undefined);
  return brief(fresh, allowed.size, query, maxRows, limitAmount(limits, "memoryBriefKib"));
}
