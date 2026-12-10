#!/usr/bin/env node
/** Check declared service dependency layers and public import entries using TypeScript syntax rather than text matches. */


import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SERVICE_PREFIX = "service/src/";
const SCANNED_EXTENSIONS = new Set([".ts", ".tsx"]);
const LAYERS = new Set([
  "application",
  "composition",
  "domain",
  "infrastructure",
  "ports",
  "transport",
  "workers",
]);

const ALLOWED_LAYER_IMPORTS = {
  application: new Set(["application", "domain", "ports"]),
  composition: new Set(LAYERS),
  domain: new Set(["domain"]),
  infrastructure: new Set(["application", "domain", "infrastructure", "ports"]),
  ports: new Set(["domain", "ports"]),
  transport: new Set(["application", "domain", "ports", "transport"]),
  workers: new Set(["application", "domain", "ports", "workers"]),
};

const EXTERNAL_IMPORT_LAYERS = new Set([
  "composition",
  "infrastructure",
  "transport",
]);

/** Inspect one service source file for external, outward, deep and undeclared-layer imports. */
export function findBoundaryViolations(filePath, source) {
  const normalizedPath = normalize(filePath);
  if (
    !normalizedPath.startsWith(SERVICE_PREFIX) ||
    !SCANNED_EXTENSIONS.has(extname(normalizedPath))
  ) {
    return [];
  }

  const sourceLayer = layerOf(normalizedPath);
  if (!sourceLayer) {
    return [
      violation(
        source,
        0,
        "unknown-layer",
        `service source must live in a declared ADR-008 layer, not ${normalizedPath}`,
      ),
    ];
  }

  const findings = [];
  for (const { specifier, specifierIndex, typeOnly } of findModuleSpecifiers(
    normalizedPath,
    source,
  )) {

    if (!specifier.startsWith(".")) {
      // ADR-242: transport DTO types are shared; runtime dependencies remain outward.
      if (typeOnly && ["application", "ports"].includes(sourceLayer) &&
          ["@orchestra/schemas/wire", "@orchestra/schemas/wire/views"].includes(specifier)) continue;
      if (!EXTERNAL_IMPORT_LAYERS.has(sourceLayer)) {
        findings.push(
          violation(
            source,
            specifierIndex,
            "external-import",
            `${sourceLayer} may not import external or Node module "${specifier}"`,
          ),
        );
      }
      continue;
    }

    const targetPath = posix.normalize(
      posix.join(posix.dirname(normalizedPath), normalize(specifier)),
    );
    if (!targetPath.startsWith(SERVICE_PREFIX)) {
      const importsGeneratedContract = targetPath.startsWith("schemas/");
      if (
        !importsGeneratedContract ||
        !EXTERNAL_IMPORT_LAYERS.has(sourceLayer)
      ) {
        findings.push(
          violation(
            source,
            specifierIndex,
            "outside-service",
            `${sourceLayer} may not import "${specifier}" outside service/src`,
          ),
        );
      }
      continue;
    }

    const targetLayer = layerOf(targetPath);
    if (!targetLayer) {
      findings.push(
        violation(
          source,
          specifierIndex,
          "unknown-layer",
          `import target "${specifier}" is outside a declared ADR-008 layer`,
        ),
      );
      continue;
    }

    if (!ALLOWED_LAYER_IMPORTS[sourceLayer].has(targetLayer)) {
      findings.push(
        violation(
          source,
          specifierIndex,
          "outward-import",
          `${sourceLayer} may not depend on ${targetLayer}`,
        ),
      );
      continue;
    }

    if (
      sourceLayer !== targetLayer &&
      !isPublicLayerEntry(targetPath, targetLayer)
    ) {
      findings.push(
        violation(
          source,
          specifierIndex,
          "deep-import",
          `${sourceLayer} must import ${targetLayer} through its public index`,
        ),
      );
    }
  }
  return findings;
}

/** Collect literal imports, exports and dynamic imports, retaining whether the whole declaration is type-only. */
function findModuleSpecifiers(filePath, source) {
  const scriptKind =
    extname(filePath) === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const specifiers = [];

  /** Capture a literal module specifier and its source location for diagnostics. */
  function record(moduleSpecifier, typeOnly = false) {
    if (!moduleSpecifier || !ts.isStringLiteralLike(moduleSpecifier)) {
      return;
    }
    specifiers.push({
      specifier: moduleSpecifier.text,
      typeOnly,
      specifierIndex: moduleSpecifier.getStart(sourceFile) + 1,
    });
  }

  /** Visit module-bearing TypeScript nodes without treating comments or arbitrary strings as imports. */
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier, ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly === true);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

/** Scan tracked and nonignored candidate source files, tolerating tracked files deleted from the working tree. */
export function scanServiceFiles(repository) {
  const result = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: repository,
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || "git ls-files failed");
  }

  const findings = [];
  for (const filePath of result.stdout.split("\0").filter(Boolean)) {
    const normalizedPath = normalize(filePath);
    if (
      !normalizedPath.startsWith(SERVICE_PREFIX) ||
      !SCANNED_EXTENSIONS.has(extname(normalizedPath))
    ) {
      continue;
    }
    const absolutePath = resolve(repository, filePath);
    // `git ls-files -c` reports tracked paths even when a feature branch has
    // deleted them. Boundary checks scan the candidate tree, not the index's
    // historical path list.
    if (!existsSync(absolutePath)) continue;
    const source = readFileSync(absolutePath, "utf8");
    for (const finding of findBoundaryViolations(normalizedPath, source)) {
      findings.push({ path: normalizedPath, ...finding });
    }
  }
  return findings;
}

/** Resolve the declared service layer from a normalized repository path. */
function layerOf(filePath) {
  const layer = filePath.slice(SERVICE_PREFIX.length).split("/")[0];
  return LAYERS.has(layer) ? layer : undefined;
}

/** Recognize only the target layer’s index entry as a cross-layer public import. */
function isPublicLayerEntry(targetPath, targetLayer) {
  const relative = targetPath.slice(
    `${SERVICE_PREFIX}${targetLayer}/`.length,
  );
  return /^(?:index)(?:\.(?:js|ts|tsx))?$/.test(relative);
}

/** Normalize Windows separators before comparing repository-relative paths. */
function normalize(value) {
  return value.replaceAll("\\", "/");
}

/** Map a source offset to a one-based line/column finding. */
function violation(source, index, rule, message) {
  const lastNewline = source.lastIndexOf("\n", index - 1);
  return {
    column: index - lastNewline,
    line: source.slice(0, index).split("\n").length,
    message,
    rule,
  };
}

/** Scan the current checkout and return a failing process status when dependency violations exist. */
function main() {
  const repository = resolve(process.cwd());
  const findings = scanServiceFiles(repository);
  if (findings.length === 0) {
    console.log("ADR-008 service dependency boundaries are satisfied.");
    return;
  }

  console.error("ADR-008 service dependency boundary violations:");
  for (const finding of findings) {
    console.error(
      `${finding.path}:${finding.line}:${finding.column}: ` +
        `[${finding.rule}] ${finding.message}`,
    );
  }
  process.exitCode = 1;
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
