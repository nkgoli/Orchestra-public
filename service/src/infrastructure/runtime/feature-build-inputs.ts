/** Identify a retained feature checkout's existing npm build and test tooling.
 * Report only bounded metadata matches. Never execute a script or trust a cached test result. */
import { isDeepStrictEqual } from "node:util";
import { isFeatureCheckout } from "../../domain/index.js";
import { MAX_SOURCE_BODY_BYTES } from "./project-corpus-workspace-source.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Exclude links, files outside the lease and partially observed manifests. */
async function manifest(root: string, path: string) {
  const bytes = await readSelectedWorkspaceFile(root, path, MAX_SOURCE_BODY_BYTES, undefined,
    { requireSingleLink: true, signal: new AbortController().signal });
  if (!bytes) return undefined;
  const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  return object(parsed) ? parsed : undefined;
}

/** Match the checkout's package requirements and the installed lock inventory.
 * Missing optional platform packages are allowed. Extra, replaced or linked modules invalidate reuse. */
function matchesInstall(pkg: Record<string, unknown>, locked: unknown, installed: unknown): boolean {
  if (!object(locked) || !object(installed) || !object(locked[""]) || pkg.workspaces) return false;
  const declared = locked[""];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (!isDeepStrictEqual(pkg[field], declared[field])) return false;
  }
  const modules = Object.keys(installed);
  if (!modules.length || !modules.every(path => {
    const row = installed[path];
    return path.startsWith("node_modules/") && object(row) && !row.link && typeof row.version === "string" &&
      typeof row.integrity === "string" && row.integrity.length > 0 && isDeepStrictEqual(row, locked[path]);
  })) return false;
  return Object.entries(locked).every(([path, row]) => path === "" || Object.hasOwn(installed, path) ||
    (object(row) && row.optional === true));
}

/** Recheck local npm metadata on each new prompt without transferring package text
 * to providers. Only a feature workspace is expected to have concurrent installers. */
export async function featureBuildHint(root: string, checkout: string | undefined): Promise<string | undefined> {
  if (!isFeatureCheckout(checkout)) return undefined;
  try {
    const pkg = await manifest(root, "package.json");
    if (!pkg) return undefined;
    const [lock, installation] = await Promise.all([manifest(root, "package-lock.json"), manifest(root, "node_modules/.package-lock.json")]);
    const coordinate = "Coordinate dependency changes with teammates. Never clean a sibling's build or test files.";
    if (!lock || !installation || !matchesInstall(pkg, lock.packages, installation.packages)) {
      return "SHARED BUILD | Check installed dependencies before use. " + coordinate;
    }
    const scripts = pkg.scripts;
    const names = object(scripts) ? ["build", "test", "check"].filter(name => typeof scripts[name] === "string") : [];
    const runners = names.length ? " Local scripts: " + names.join(", ") + "." : "";
    return "SHARED BUILD | Root npm lock metadata matches the retained install. Reuse node_modules after verifying needed tools." +
      runners + " Run relevant checks on the current files. " + coordinate;
  } catch { return undefined; } // Uncertain metadata gives no reuse signal and never blocks a Task.
}
