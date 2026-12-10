#!/usr/bin/env node

/** Checks UI components are reachable from main.tsx or explicitly retired, and rejects stale exemptions and retired CSS. */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(REPO_ROOT, "app", "src", "main.tsx");
const UI_DIRECTORY = join(REPO_ROOT, "app", "src", "ui");
const UI_STYLESHEET = join(UI_DIRECTORY, "orchestra.css");

const RETIRED_CSS_SELECTORS = Object.freeze([
  ".cockpit {",
  ".workspace-conversation",
  ".workspace-insights",
]);

/** Explicitly retained unreachable components, with a replacement or recorded capability regression. */
const RETIRED = new Map();

const SOURCE_EXTENSIONS = [".tsx", ".ts"];

/** Static `from "..."` plus dynamic `import("...")` for lazy product surfaces. */
const IMPORT_PATTERNS = [
  /from\s+"(\.[^"]+)"/g,
  /import\(\s*"(\.[^"]+)"\s*\)/g,
];

/** Resolves supported TypeScript source spellings for a relative import, ignoring missing candidates. */
function resolveImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base.replace(/\.js$/u, ".tsx"),
    base.replace(/\.js$/u, ".ts"),
    `${base}.tsx`,
    `${base}.ts`,
    base,
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile() && /\.tsx?$/u.test(candidate)) {
        return candidate;
      }
    } catch {
      // Not this candidate; try the next spelling.
    }
  }
  return undefined;
}

/** Follows relative static and literal dynamic imports from the entry; reads are injected and resolution checks local files. */
export function reachableFrom(entry, readFile) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let source;
    try {
      source = readFile(file);
    } catch {
      continue;
    }
    for (const pattern of IMPORT_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        const target = resolveImport(file, match[1]);
        if (target !== undefined) stack.push(target);
      }
    }
  }
  return seen;
}

/** Pure comparison, so the failure logic is testable without a checkout. */
export function inspectReachability(components, reachable, retired = RETIRED) {
  const failures = [];
  for (const component of components) {
    const isReachable = reachable.has(component.path);
    const retirement = retired.get(component.name);
    if (!isReachable && retirement === undefined) {
      failures.push(
        `${component.name}: unreachable from app/src/main.tsx and not listed as retired. `
        + `Either wire it up, delete it with its tests, or add it to RETIRED in `
        + `scripts/check-ui-reachability.mjs with a reason.`,
      );
    }
    if (isReachable && retirement !== undefined) {
      failures.push(
        `${component.name}: listed as retired but is reachable from app/src/main.tsx. `
        + `Remove the RETIRED entry — a stale exemption makes the gate meaningless.`,
      );
    }
  }
  const names = new Set(components.map(({ name }) => name));
  const reachableNames = new Set(
    components.filter(({ path }) => reachable.has(path)).map(({ name }) => name),
  );
  for (const [name, entry] of retired) {
    if (!names.has(name)) {
      failures.push(
        `${name}: listed as retired but no such component exists. Remove the stale entry.`,
      );
      continue;
    }
    // A declared replacement must itself be reachable.
    if (entry.supersededBy !== undefined && !reachableNames.has(entry.supersededBy)) {
      failures.push(
        `${name}: claims supersededBy "${entry.supersededBy}", which is not a reachable `
        + `component. A retirement may not be justified by another dead component.`,
      );
    }
    if (entry.supersededBy === undefined && entry.regression !== true) {
      failures.push(
        `${name}: retired without either a supersededBy replacement or an explicit `
        + `regression flag and reason. Say which it is.`,
      );
    }
  }
  return failures;
}

/** Retired entries that are capability losses rather than replacements. */
export function regressions(retired = RETIRED) {
  return [...retired]
    .filter(([, entry]) => entry.regression === true)
    .map(([name, entry]) => `${name}: ${entry.reason}`);
}

/** Reports retired selector spellings still present in the active stylesheet. */
export function inspectRetiredCss(
  source,
  retiredSelectors = RETIRED_CSS_SELECTORS,
) {
  return retiredSelectors
    .filter((selector) => source.includes(selector))
    .map((selector) => (
      `${selector}: retired cockpit selector returned without a reachable presentation root.`
    ));
}

/** Detects direct CLI invocation so imports expose helpers without running the gate. */
function isMain() {
  return (
    process.argv[1] !== undefined
    && process.argv[1].endsWith("check-ui-reachability.mjs")
  );
}

if (isMain()) {
  const components = readdirSync(UI_DIRECTORY)
    .filter((entry) => entry.endsWith(".tsx"))
    .map((entry) => ({
      name: entry.replace(/\.tsx$/u, ""),
      path: resolve(join(UI_DIRECTORY, entry)),
    }));

  const reachable = reachableFrom(resolve(ENTRY), (file) =>
    readFileSync(file, "utf8"),
  );
  const failures = inspectReachability(components, reachable);
  failures.push(...inspectRetiredCss(readFileSync(UI_STYLESHEET, "utf8")));

  const reachableComponents = components.filter(({ path }) => reachable.has(path));
  process.stdout.write(
    `UI reachability: ${reachableComponents.length}/${components.length} components `
    + `reachable from ${relative(REPO_ROOT, ENTRY).split("\\").join("/")}, `
    + `${RETIRED.size} retired.\n`,
  );

  // Report retained capability losses even when all retirement entries are valid.
  const lost = regressions();
  if (lost.length > 0) {
    process.stdout.write(
      `\n${lost.length} capability regression(s) — delivered but unreachable:\n`,
    );
    for (const entry of lost) process.stdout.write(`  ! ${entry}\n`);
    process.stdout.write("");
  }

  if (failures.length > 0) {
    process.stderr.write("UI reachability gate failed:\n");
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
  }
}
