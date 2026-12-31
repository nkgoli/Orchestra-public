/** Map complete, human-scoped Git inputs to reusable checks. No project code supplies the selection policy. */
import { createHash } from "node:crypto";
import type { ProjectCheckInventory, ProjectCheckRunRequest } from "../../ports/index.js";

/** Only hashes survive the check-folder lease. A restart always requires a full run. */
export interface ProjectCheckBaseline {
  readonly common: string;
  readonly features: readonly string[];
}

// A declaration cannot narrow config, dependency or shared edits. Unrecognized and
// new paths also affect the whole suite, even when every named input still exists.
function globalInput(path: string): boolean {
  // Split camel-case names as well as path separators so sharedUtils.ts and
  // appSettings.js have the same scope as shared-utils.ts and app-settings.js.
  const words = path.replace(/([a-z0-9])([A-Z])/gu, "$1-$2");
  if (/(?:^|[./_-])(?:shared|common|globals?|configs?|configurations?|settings?|env|environments?|dependencies|deps|vendor|node_modules)(?:[./_-]|$)/iu.test(words)) return true;
  const name = path.split("/").at(-1)!;
  return /(?:^|\/)\./u.test(path) ||
    /^(?:package(?:-lock)?|npm-shrinkwrap|composer|(?:tsconfig|jsconfig|appsettings)(?:\.[^/]*)?|deno|global)\.jsonc?$/iu.test(name) ||
    /^(?:setup\.py|build\.sbt|package\.swift|mix\.exs|pubspec\.lock|vcpkg\.json)$/iu.test(name) ||
    /^(?:cargo|pyproject|pipfile|poetry|gemfile|go|requirements|dockerfile|makefile|cmakelists|pnpm-lock|yarn|bun|gradle|pom)(?:[.-]|$)/iu.test(name) ||
    /\.(?:lock|lockb|toml|ini|cfg|conf|properties|yaml|yml|props|targets|csproj|sln|gradle(?:\.kts)?)$/iu.test(name);
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Fingerprint both the suite contract and the entire combined tree. Missing inputs or unavailable evidence disable reuse. */
export async function projectCheckBaseline(request: ProjectCheckRunRequest, inventory: ProjectCheckInventory | undefined,
  environment: NodeJS.ProcessEnv): Promise<ProjectCheckBaseline | undefined> {
  if (!inventory || !request.commands.length || !request.commands.every(row => row.fileScope)) return undefined;
  const owners = new Map<string, string>();
  const features = request.commands.map(row => row.fileScope!.feature.toLowerCase());
  for (const [index, row] of request.commands.entries()) {
    for (const path of row.fileScope!.inputs) {
      const prior = owners.get(path);
      owners.set(path, prior !== undefined && prior !== features[index] ? "" : features[index]!);
    }
  }
  try {
    if (!await inventory.unchanged()) return undefined;
    const common = createHash("sha256").update(hash([request.projectId, request.repositoryId, request.repositoryGeneration,
      request.merge?.targetRef, request.commands, request.timeoutMs, environment]));
    const inputs = new Map(features.map(name => [name, createHash("sha256")]));
    for (const { path, objectId, mode } of await inventory.files()) {
      const owner = owners.get(path);
      owners.delete(path);
      // Include the tree shape and permissions in every decision. A rename, removal,
      // executable-bit change or insertion elsewhere may change module resolution.
      common.update(JSON.stringify([path, mode]));
      const target = owner && !globalInput(path) ? inputs.get(owner)! : common;
      target.update(JSON.stringify([path, objectId]));
    }
    if (owners.size) return undefined;
    const byFeature = new Map([...inputs].map(([name, digest]) => [name, digest.digest("hex")]));
    return { common: common.digest("hex"), features: features.map(name => byFeature.get(name)!) };
  } catch {
    // Inventory is an optimization. Missing or oversized evidence cannot weaken a gate.
    return undefined;
  }
}

/** Rerun changed features and their scheduled dependents. The caller still waits for each prerequisite to pass. */
export function reusableProjectChecks(previous: ProjectCheckBaseline | undefined, next: ProjectCheckBaseline | undefined,
  prerequisites: readonly (readonly number[])[]): ReadonlySet<number> {
  const reuse = new Set<number>();
  if (!previous || !next || previous.common !== next.common) return reuse;
  for (const [index, required] of prerequisites.entries()) {
    if (previous.features[index] === next.features[index] && required.every(at => reuse.has(at))) reuse.add(index);
  }
  return reuse;
}
