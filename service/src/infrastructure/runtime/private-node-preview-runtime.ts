/** Resolve a declared package script to a contained JavaScript entry for the private Node runtime. The injected launcher owns strong isolation and process lifetime; scripts are never evaluated by a shell. */
import { realpath, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  NodeWebPreviewRuntimePort,
  NodeWebPreviewRuntimeSession,
} from "../../ports/index.js";

const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface StrongNodePreviewLauncherPort {
  start(input: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly privateNodeExecutable: string;
    readonly privateNodeSha256: string;
    readonly entryPoint: string;
    readonly packageRoot: string;
    readonly readinessPath: string;
    /** Release-authored profile; the descriptor cannot add environment entries. */
    readonly environmentProfile: "nodeWebV1";
  }): Promise<NodeWebPreviewRuntimeSession>;
}

export interface PrivateNodePreviewRuntimeOptions {
  readonly privateNodeExecutable: string;
  readonly privateNodeSha256: string;
  readonly launcher: StrongNodePreviewLauncherPort;
}

/**
 * Resolves one narrow package-script form onto Orchestra's private Node binary.
 *
 * npm, shells, lifecycle hooks, PATH lookup, implicit installation, and arbitrary
 * script strings never cross this adapter. The injected launcher owns port allocation,
 * the minimal environment, process-tree supervision, and strong-isolation attestation.
 */
export class PrivateNodePreviewRuntime implements NodeWebPreviewRuntimePort {
  readonly #options: PrivateNodePreviewRuntimeOptions;

  /** Require an absolute private runtime path and full expected digest before Preview launch. */
  constructor(options: PrivateNodePreviewRuntimeOptions) {
    if (
      !isAbsolute(options.privateNodeExecutable) ||
      !/^[a-f0-9]{64}$/u.test(options.privateNodeSha256)
    ) {
      throw new Error("DELIVERY_PREVIEW_PRIVATE_NODE_INVALID");
    }
    this.#options = options;
  }

  /** Resolve the package and supported Node entry, then hand exact launch coordinates to the isolation boundary. */
  async start(input: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly outputRoot: string;
    readonly packageRoot: string;
    readonly packageScript: string;
    readonly readinessPath: string;
  }): Promise<NodeWebPreviewRuntimeSession> {
    const [outputRoot, packageRoot] = await Promise.all([
      realpath(input.outputRoot),
      realpath(input.packageRoot),
    ]);
    assertWithin(outputRoot, packageRoot);
    const manifestPath = await realpath(join(packageRoot, "package.json"));
    assertWithin(packageRoot, manifestPath);
    const metadata = await stat(manifestPath);
    if (!metadata.isFile() || metadata.size > MAX_MANIFEST_BYTES) {
      throw new Error("DELIVERY_PREVIEW_PACKAGE_MANIFEST_INVALID");
    }
    const manifest = parseManifest(await readFile(manifestPath, "utf8"));
    const script = declaredScript(manifest, input.packageScript);
    const entry = parseNodeEntry(script);
    const entryPoint = await realpath(join(packageRoot, ...entry.split("/")));
    assertWithin(packageRoot, entryPoint);
    if (!(await stat(entryPoint)).isFile()) {
      throw new Error("DELIVERY_PREVIEW_NODE_ENTRYPOINT_INVALID");
    }
    return await this.#options.launcher.start({
      projectId: input.projectId,
      sessionGeneration: input.sessionGeneration,
      privateNodeExecutable: this.#options.privateNodeExecutable,
      privateNodeSha256: this.#options.privateNodeSha256,
      entryPoint,
      packageRoot,
      readinessPath: input.readinessPath,
      environmentProfile: "nodeWebV1",
    });
  }
}

/** Require a JSON object before reading the declared package script. */
function parseManifest(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("DELIVERY_PREVIEW_PACKAGE_MANIFEST_INVALID");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("DELIVERY_PREVIEW_PACKAGE_MANIFEST_INVALID");
  }
  return parsed as Record<string, unknown>;
}

/** Read only the named bounded script string; do not infer or install a missing command. */
function declaredScript(
  manifest: Record<string, unknown>,
  scriptName: string,
): string {
  const scripts = manifest["scripts"];
  const script =
    typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)
      ? (scripts as Record<string, unknown>)[scriptName]
      : undefined;
  if (typeof script !== "string" || script.length > 1_024) {
    throw new Error("DELIVERY_PREVIEW_PACKAGE_SCRIPT_UNDECLARED");
  }
  return script;
}

/** Accept only the narrow node entry-file syntax and reject traversal or shell expressions. */
function parseNodeEntry(script: string): string {
  const match = /^node(?: --no-warnings)? (?:\.\/)?([A-Za-z0-9._@/-]+\.(?:cjs|mjs|js))$/u
    .exec(script.trim());
  if (match?.[1] === undefined) {
    throw new Error("DELIVERY_PREVIEW_PACKAGE_SCRIPT_UNSUPPORTED");
  }
  const entry = match[1];
  if (
    entry.startsWith("/") ||
    entry.includes("\\") ||
    entry.split("/").some((segment) =>
      segment === "" || segment === "." || segment === ".."
    )
  ) {
    throw new Error("DELIVERY_PREVIEW_NODE_ENTRYPOINT_INVALID");
  }
  return entry;
}

/** Reject parent-relative path escapes after resolving package/entry paths. */
function assertWithin(root: string, candidate: string): void {
  const scoped = relative(root, candidate);
  if (
    scoped === ".." ||
    scoped.startsWith(`..${sep}`) ||
    resolve(root, scoped) !== resolve(candidate)
  ) {
    throw new Error("DELIVERY_PREVIEW_PATH_ESCAPE");
  }
}
