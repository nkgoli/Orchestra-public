#!/usr/bin/env node

/**
 * Whole-tree production reachability gate (NFR-MNT-001).
 *
 * Tests are intentionally excluded from both the candidate set and the roots. A green
 * test must not keep production code that no executable can open. Public barrel files are
 * retained as compile-time API surfaces but do not make every re-export reachable; their
 * consumers still have to reach the underlying module from a reviewed executable root.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import {
  PRODUCTION_ENTRY_POINTS,
  REQUIRED_PRODUCTION_SURFACES,
} from "./production-entry-points.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mjs"]);
const CANDIDATE_ROOTS = [
  join(REPO_ROOT, "scripts"),
  join(REPO_ROOT, "app", "src"),
  join(REPO_ROOT, "service", "src"),
  join(REPO_ROOT, "service", "scripts"),
];
const TEST_PATH_SEGMENTS = new Set(["test", "tests", "type-tests"]);

/** Resolve a path to the absolute lexical spelling used as the graph key. */
function normalized(path) {
  return resolve(path);
}

/** Express a source path relative to the repository with forward slashes for diagnostics. */
function portable(path) {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

/** Exclude test directories and dot-test filenames from production candidates. */
function isTestPath(path) {
  const parts = portable(path).split("/");
  return (
    parts.some((part) => TEST_PATH_SEGMENTS.has(part))
    || /(?:^|\.)test\.[^.]+$/u.test(parts.at(-1) ?? "")
  );
}

/** Recognize index.ts API barrels, which are not independently required as runtime candidates. */
function isPublicBarrel(path) {
  return /(?:^|[/\\])index\.ts$/u.test(path);
}

/** Check whether a TypeScript node carries the requested declaration modifier. */
function hasModifier(node, kind) {
  return node.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

/** True when the source has at least one statement that survives TypeScript erasure. */
export function hasRuntimeContent(path) {
  const sourceFile = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : path.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  return sourceFile.statements.some((statement) => {
    if (
      ts.isInterfaceDeclaration(statement)
      || ts.isTypeAliasDeclaration(statement)
      || ts.isEmptyStatement(statement)
    ) return false;
    if (hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) return false;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause === undefined) return true;
      if (clause.isTypeOnly) return false;
      if (
        clause.name !== undefined
        || (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings))
      ) return true;
      return clause.namedBindings?.elements.some((element) => !element.isTypeOnly) ?? false;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || statement.moduleSpecifier === undefined) return false;
      if (statement.exportClause === undefined) return true;
      if (ts.isNamespaceExport(statement.exportClause)) return true;
      return statement.exportClause.elements.some((element) => !element.isTypeOnly);
    }
    return true;
  });
}

/** Recursively enumerate supported source extensions beneath one configured candidate root. */
function collectFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(path));
      continue;
    }
    if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(path))) {
      files.push(normalized(path));
    }
  }
  return files;
}

/** Select non-test, non-barrel source modules containing statements that survive type erasure. */
export function productionCandidates() {
  return CANDIDATE_ROOTS.flatMap(collectFiles)
    .filter((path) => !isTestPath(path) && !isPublicBarrel(path) && hasRuntimeContent(path));
}

/** Resolve relative module spellings to maintained source, including service/dist references and extension/index alternatives. */
function resolveLocalImport(fromFile, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  const raw = resolve(dirname(fromFile), specifier);
  const sourceRaw = raw.includes(`${sep}service${sep}dist${sep}`)
    ? raw.replace(`${sep}service${sep}dist${sep}`, `${sep}service${sep}src${sep}`)
    : raw;
  const withoutJavaScriptExtension = sourceRaw.replace(/\.(?:c|m)?js$/u, "");
  const candidates = [
    sourceRaw,
    withoutJavaScriptExtension,
    `${withoutJavaScriptExtension}.ts`,
    `${withoutJavaScriptExtension}.tsx`,
    `${withoutJavaScriptExtension}.mjs`,
    join(withoutJavaScriptExtension, "index.ts"),
    join(withoutJavaScriptExtension, "index.tsx"),
    join(withoutJavaScriptExtension, "index.mjs"),
  ];
  return candidates.find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** Follow a named export through TypeScript aliases to its repository-local declaration files. */
function declarationPathsForImport(program, checker, fromFile, specifier, importedName) {
  const targetPath = resolveLocalImport(fromFile, specifier);
  if (targetPath === undefined) return [];
  const normalizedTarget = normalized(targetPath);
  const sourceFile = program.getSourceFiles()
    .find((candidate) => normalized(candidate.fileName) === normalizedTarget);
  if (sourceFile === undefined) return [];
  const moduleSymbol = sourceFile.symbol ?? checker.getSymbolAtLocation(sourceFile);
  const symbol = moduleSymbol === undefined
    ? undefined
    : checker.getExportsOfModule(moduleSymbol)
      .find((candidate) => candidate.getName() === importedName);
  if (symbol === undefined) return [];

  const target = (symbol.flags & ts.SymbolFlags.Alias) !== 0
    ? checker.getAliasedSymbol(symbol)
    : symbol;
  return (target.declarations ?? [])
    .map((declaration) => normalized(declaration.getSourceFile().fileName))
    .filter((path) => path.startsWith(REPO_ROOT + sep));
}

/** Collect literal runtime import edges while excluding type-only imports and indiscriminate barrel re-exports. */
function localDependencies(path, program, checker) {
  const sourceFile = program.getSourceFile(path) ?? ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : path.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  const dependencies = new Set();

  /** Add a locally resolvable literal module specifier to this file’s dependency set. */
  function addSpecifier(node) {
    if (!ts.isStringLiteralLike(node)) return;
    const target = resolveLocalImport(path, node.text);
    if (target !== undefined) dependencies.add(normalized(target));
  }

  /** Walk runtime imports and literal dynamic import/require calls, resolving named bindings to their declarations. */
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause === undefined) {
        addSpecifier(node.moduleSpecifier);
      } else if (clause.isTypeOnly) {
        // TypeScript erases an `import type` edge. Following it would let a declaration-only
        // consumer retain a runtime island that no executable can actually open.
      } else {
        const bindings = [];
        if (clause.name !== undefined) bindings.push("default");
        let namedBindingsContainOnlyTypes = false;
        if (clause.namedBindings !== undefined) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            addSpecifier(node.moduleSpecifier);
          } else {
            const runtimeBindings = clause.namedBindings.elements
              .filter((element) => !element.isTypeOnly);
            namedBindingsContainOnlyTypes =
              clause.namedBindings.elements.length > 0 && runtimeBindings.length === 0;
            bindings.push(...runtimeBindings.map(
              ({ name, propertyName }) => (propertyName ?? name).text,
            ));
          }
        }
        let resolvedBinding = false;
        for (const binding of bindings) {
          for (const declarationPath of declarationPathsForImport(
            program,
            checker,
            path,
            node.moduleSpecifier.text,
            binding,
          )) {
            dependencies.add(declarationPath);
            resolvedBinding = true;
          }
        }
        if (!resolvedBinding && !namedBindingsContainOnlyTypes) {
          addSpecifier(node.moduleSpecifier);
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      // Re-export barrels are API catalogs, not executable roots. A consumer's named
      // import resolves through the TypeScript symbol table to the actual declaration.
      // Following every export here recreates the false reachability this gate prevents.
    } else if (
      ts.isCallExpression(node)
      && node.arguments.length === 1
      && (
        node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require")
      )
    ) {
      addSpecifier(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return dependencies;
}

/** Traverse runtime dependencies from reviewed module roots using a shared TypeScript symbol graph. */
export function reachableProductionFiles(entryPoints) {
  const sourceFiles = CANDIDATE_ROOTS.flatMap(collectFiles);
  const program = ts.createProgram({
    rootNames: [...new Set([...sourceFiles, ...entryPoints.map(normalized)])],
    options: {
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
    },
  });
  const checker = program.getTypeChecker();
  const reachable = new Set();
  const stack = entryPoints.map(normalized);
  while (stack.length > 0) {
    const path = stack.pop();
    if (path === undefined || reachable.has(path) || !existsSync(path)) continue;
    reachable.add(path);
    for (const dependency of localDependencies(path, program, checker)) {
      if (!reachable.has(dependency)) stack.push(dependency);
    }
  }
  return reachable;
}

/** Return sorted repository-relative candidates absent from the reachable module set. */
export function inspectProductionReachability(candidates, reachable) {
  return candidates
    .filter((path) => !reachable.has(normalized(path)))
    .map(portable)
    .sort();
}

/** Check reviewed entry uniqueness, admitted kinds, reasons, existence and required surface coverage. */
export function inspectProductionEntryManifest(
  entries,
  { exists = existsSync, root = REPO_ROOT } = {},
) {
  const issues = [];
  const seenPaths = new Set();
  const surfaces = new Set();
  const admittedKinds = new Set(["moduleGraph", "stagedArtifact", "cargoRoot"]);
  for (const entry of entries) {
    if (seenPaths.has(entry.path)) issues.push(`duplicate path: ${entry.path}`);
    seenPaths.add(entry.path);
    surfaces.add(entry.surface);
    if (!admittedKinds.has(entry.kind)) {
      issues.push(`${entry.path}: unsupported entry kind ${String(entry.kind)}`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      issues.push(`${entry.path}: missing review reason`);
    }
    if (!exists(join(root, entry.path))) {
      issues.push(`${entry.path}: ${entry.reason}`);
    }
  }
  for (const surface of REQUIRED_PRODUCTION_SURFACES) {
    if (!surfaces.has(surface)) issues.push(`missing required surface: ${surface}`);
  }
  return issues;
}

/** Validate the entry manifest before reporting unreachable production candidates and setting the local gate result. */
function main() {
  const manifestIssues = inspectProductionEntryManifest(PRODUCTION_ENTRY_POINTS);
  if (manifestIssues.length > 0) {
    process.stderr.write("Production reachability entry manifest is stale:\n");
    for (const issue of manifestIssues) process.stderr.write(`  - ${issue}\n`);
    process.exitCode = 1;
    return;
  }

  const entries = PRODUCTION_ENTRY_POINTS
    .filter(({ kind }) => kind === "moduleGraph")
    .map(({ path }) => join(REPO_ROOT, path));
  const candidates = productionCandidates();
  const reachable = reachableProductionFiles(entries);
  const unreachable = inspectProductionReachability(candidates, reachable);
  process.stdout.write(
    `Production surface manifest: ${PRODUCTION_ENTRY_POINTS.length} reviewed entries across `
    + `${REQUIRED_PRODUCTION_SURFACES.length} required surfaces.\n`,
  );
  process.stdout.write(
    `Production reachability: ${candidates.length - unreachable.length}/${candidates.length} `
    + `candidate files reachable from ${entries.length} reviewed entries.\n`,
  );
  if (unreachable.length === 0) return;

  process.stderr.write(
    "Production reachability gate failed. These non-test source files have no path from a reviewed entry:\n",
  );
  for (const path of unreachable) process.stderr.write(`  - ${path}\n`);
  process.exitCode = 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) main();
