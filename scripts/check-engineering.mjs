#!/usr/bin/env node
/** Check new documentation gaps and ad hoc console calls in Orchestra's application code. */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const sourceRoots = ["app/src", "service/src", "integrations/acp/managed-runtime", "integrations/acp/runtime-host"];

/** Ignore generated types, fixtures and tests. Never open a changed link or follow it outside the checkout. */
function isSource(path) {
  return /\.(?:tsx?|m?js)$/u.test(path) && !/(?:^|\/)(?:tests?|fixtures|__tests__|node_modules|dist)\//u.test(path)
    && !/\.(?:generated|d|checks|test|spec)\.[^.]+$/u.test(path);
}

/** Look for explanatory text past the shebang, comment delimiters and tooling directives. */
function hasOverview(text) {
  const header = text.replace(/^#![^\n]*/u, "");
  return ts.getLeadingCommentRanges(header, 0)?.some(({ pos, end }) =>
    header.slice(pos + 2, end).split(/\r?\n/u).some(line => {
      const content = line.replace(/^[\s*/]+/u, "");
      return /\p{L}/u.test(content) && !/^(?:@ts-|eslint-|prettier-ignore|<reference\b|SPDX-|copyright\b)/iu.test(content);
    }));
}

/** Parse code without executing it. Inline examples and strings containing console.log are ordinary data. */
function findings(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const issues = [];
  const report = (node, rule, identity = "") => issues.push({
    rule, identity, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
  });
  if (source.statements.length && !hasOverview(text)) {
    report(source.statements[0], "Describe the purpose of the file at the top");
  }
  for (const item of source.statements) {
    if (!item.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.getJSDocCommentsAndTags(item).some(doc => doc.comment || doc.tags?.length)) continue;
    const missing = name => report(item, "Document this exported API with JSDoc", name);
    if (ts.isFunctionDeclaration(item) || ts.isClassDeclaration(item)) missing(item.name?.text ?? "default");
    if (ts.isVariableStatement(item)) {
      for (const decl of item.declarationList.declarations) {
        if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          missing(decl.name.getText(source));
        }
      }
    }
  }
  function inspect(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "console" &&
        ["log", "error", "warn", "debug", "info", "trace"].includes(node.expression.name.text)) {
      // Keep comparison text in memory only. Error messages must never echo logging arguments.
      report(node, "Use the existing structured diagnostics instead of console output", node.getText(source));
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return issues;
}

/** Compare by symbol or statement so moving legacy code down a line cannot create a finding. */
export function introducedFindings(path, before, after) {
  const old = findings(path, before);
  return findings(path, after).filter(issue => {
    const prior = old.findIndex(other => other.rule === issue.rule && other.identity === issue.identity);
    if (prior === -1) return true;
    old.splice(prior, 1);
    return false;
  }).map(({ line, rule }) => ({ line, rule }));
}

/** Compare the working tree including new files to a resolved revision without modifying the index. */
export function checkEngineering(root, base = "HEAD") {
  const cwd = realpathSync(root);
  const git = (...args) => execFileSync("git", args, {
    cwd, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const revision = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const paths = new Map();
  const changes = git("diff", "--no-ext-diff", "--no-renames", "--name-status", "--diff-filter=AM", "-z", revision,
    "--", ...sourceRoots).split("\0");
  for (let i = 0; i + 1 < changes.length; i += 2) paths.set(changes[i + 1], changes[i] === "M");
  for (const file of git("ls-files", "--others", "--exclude-standard", "-z", "--", ...sourceRoots).split("\0")) {
    if (file) paths.set(file, false);
  }
  const results = [];
  for (const [path, tracked] of paths) {
    if (!isSource(path)) continue;
    const file = resolve(cwd, path);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) continue;
    const before = tracked ? git("cat-file", "blob", revision + ":" + path) : "";
    for (const issue of introducedFindings(path, before, readFileSync(file, "utf8"))) results.push({ path, ...issue });
  }
  return results;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const results = checkEngineering(resolve(import.meta.dirname, ".."), process.argv[2]);
  for (const { path, line, rule } of results) console.error(path + ":" + line + " " + rule);
  if (results.length) process.exitCode = 1;
  else console.log("Engineering checks passed for changed application code.");
}
