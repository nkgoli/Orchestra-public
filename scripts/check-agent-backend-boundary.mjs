#!/usr/bin/env node
/** Check provider-neutral service layers for literal imports of native provider/runtime modules. */


import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SERVICE_PREFIX = "service/src/";
const PROVIDER_NEUTRAL_LAYERS = new Set([
  "application",
  "domain",
  "ports",
  "transport",
  "workers",
]);
const PROVIDER_SPECIFIER = /(?:^|[/@._-])(?:openclaw|codex|claude|acp)(?:$|[/@._-])/iu;

/**
 * Phase 9 may depend on AgentBackend, but its provider-neutral layers must not
 * acquire a native runtime or wire-format dependency (FR-RUNTIME-001/009).
 */
export function findAgentBackendBoundaryViolations(filePath, source) {
  const normalizedPath = normalize(filePath);
  if (!isProviderNeutralSource(normalizedPath)) return [];
  const layer = normalizedPath.slice(SERVICE_PREFIX.length).split("/")[0];

  const sourceFile = ts.createSourceFile(
    normalizedPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    extname(normalizedPath) === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings = [];

  /** Report a provider-specific literal module reference with its source location and owning neutral layer. */
  function inspect(moduleSpecifier) {
    if (!moduleSpecifier || !ts.isStringLiteralLike(moduleSpecifier)) return;
    const specifier = normalize(moduleSpecifier.text);
    if (!PROVIDER_SPECIFIER.test(specifier)) return;
    const start = moduleSpecifier.getStart(sourceFile) + 1;
    findings.push({
      column: start - source.lastIndexOf("\n", start - 1),
      line: source.slice(0, start).split("\n").length,
      rule: "provider-wire-import",
      message:
        `${layer} must consume AgentBackend rather than provider-specific module ` +
        `"${specifier}"`,
    });
  }

  /** Inspect static import/export and dynamic import specifiers throughout the source tree. */
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      inspect(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      inspect(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

/** Scan Git-listed maintained neutral-layer sources, skipping absent files and directory entries. */
export function scanAgentBackendBoundary(repository) {
  const listed = spawnSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "-z"],
    { cwd: repository, encoding: "utf8" },
  );
  if (listed.error) throw listed.error;
  if (listed.status !== 0) {
    throw new Error(listed.stderr.trim() || "git ls-files failed");
  }

  const findings = [];
  for (const filePath of listed.stdout.split("\0").filter(Boolean)) {
    // Git may list an untracked nested checkout as a directory. Filter before
    // reading: assets, other worktrees and provider-owned code are not inputs.
    if (!isProviderNeutralSource(normalize(filePath))) continue;
    const absolutePath = resolve(repository, filePath);
    if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) continue;
    const source = readFileSync(absolutePath, "utf8");
    for (const finding of findAgentBackendBoundaryViolations(filePath, source)) {
      findings.push({ path: normalize(filePath), ...finding });
    }
  }
  return findings;
}

/** Limit this gate to TypeScript files in the explicitly provider-neutral service layers. */
function isProviderNeutralSource(path) {
  return path.startsWith(SERVICE_PREFIX) && [".ts", ".tsx"].includes(extname(path)) &&
    PROVIDER_NEUTRAL_LAYERS.has(path.slice(SERVICE_PREFIX.length).split("/")[0]);
}

/** Normalize path/specifier separators for layer and provider matching. */
function normalize(value) {
  return value.replaceAll("\\", "/");
}

/** Print the local boundary findings and fail the process when a native provider import is found. */
function main() {
  const findings = scanAgentBackendBoundary(resolve(process.cwd()));
  if (findings.length === 0) {
    console.log(
      "Provider-neutral layers consume AgentBackend without native runtime imports.",
    );
    return;
  }
  console.error("AgentBackend provider-boundary violations:");
  for (const finding of findings) {
    console.error(
      `${finding.path}:${finding.line}:${finding.column}: ` +
        `[${finding.rule}] ${finding.message}`,
    );
  }
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
