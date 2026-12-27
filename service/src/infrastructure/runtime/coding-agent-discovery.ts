/**
 * Where the coding agents' programs live on this machine.
 *
 * Discovery is observation, not routing: it reports that a program exists, answered a
 * version probe, and reported its sign-in the way its ACP connector reads it: Codex from
 * its own server (ADR-417), Claude Code from `claude auth status`. Other providers defer
 * authentication to their ACP session. The
 * closed registry decides whether the resulting built-in profile is eligible, and the
 * project team later decides which eligible runtime an agent uses (ADR-066).
 *
 * Candidate paths locate provider executables admitted by the ACP adapters. Discovery does
 * not expose a direct execution route or interactive terminal surface.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, win32 } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import type {
  CodingAgentRuntimeKind,
  ObservedCodingAgentRuntime,
} from "./coding-agent-runtime-registry.js";
import { CODEX_SUBSCRIPTION_CONFIGURATION_DIGEST } from "./local-coding-agent-work-executor.js";
import { executableMatchesFingerprint } from "./executable-fingerprint.js";
import { codexPlanUsageReport, mergePlanUsage } from "../../domain/index.js";

const execFileAsync = promisify(execFile);
const MAX_CONFIGURATION_BYTES = 1024 * 1024;
const CONFIGURED_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** The configuration a locally-installed subscription Claude Code runs under. */
export const CLAUDE_CODE_SUBSCRIPTION_CONFIGURATION_DIGEST = `sha256:${createHash(
  "sha256",
)
  .update("claude-code-cli:subscription:local-workspace-session:v1")
  .digest("hex")}`;

/** GitHub Copilot runs only through its documented ACP stdio entry point. ADR-410: with its own servers, so running hosts restart. */
export const GITHUB_COPILOT_CLI_CONFIGURATION_DIGEST = `sha256:${createHash(
  "sha256",
)
  .update(
    "github-copilot-cli:installed-auth:native-acp-stdio:no-auto-update:no-ask-user:own-mcp-servers:v2",
  )
  .digest("hex")}`;

export const MUSE_CODE_CLI_CONFIGURATION_DIGEST = configurationDigest(
  "muse-code-cli:installed-msp:brokkai-muse-acp-0.12.1:provider-config:scoped-native-state:v1",
);

export interface CodingAgentDiscoveryEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  readonly arch: string;
  readonly nodeExecutable?: string;
  /** ADR-459: injectable read-only native inventory, refreshed rather than cached at service launch. */
  readonly readCodexInstallations?: (supervisor: string) => Promise<string>;
  readonly readMuseInstallation?: (supervisor: string) => Promise<string>;
}

/** Resolve the host environment and Node executable used to probe installed agents' entry points. */
function defaultEnvironment(): CodingAgentDiscoveryEnvironment {
  const configuredNode = process.env["ORCHESTRA_ACP_NODE_BINARY"]?.trim();
  return {
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    nodeExecutable:
      configuredNode && configuredNode.length > 0
        ? configuredNode
        : process.release.name === "node"
          ? process.execPath
          : join(dirname(process.execPath), "orchestra-agent-node.exe"),
  };
}

interface ExecutableCandidate {
  readonly program: string;
  readonly programArguments?: readonly string[];
  readonly requiredFiles?: readonly string[];
}

/** Read only the fixed native inventory command; output and duration are bounded independently of model work. */
async function readNativeCodexInstallations(supervisor: string): Promise<string> {
  const { stdout } = await execFileAsync(supervisor, ["--supervise-acp-runtime", "--codex-installations"], {
    windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024, encoding: "utf8",
  });
  return stdout;
}

/** Read only the fixed native Muse marker/digest observation; the updater and account contents are never read. */
async function readNativeMuseInstallation(supervisor: string): Promise<string> {
  const { stdout } = await execFileAsync(supervisor, ["--supervise-acp-runtime", "--muse-installation"], {
    windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024, encoding: "utf8",
  });
  return stdout;
}

/** Accept the bounded native observation before refreshing any executable coordinates. */
export function parseMuseInstallationInventory(text: string): {
  readonly executable: string; readonly sha256: string; readonly configHome?: string;
} | null {
  const invalid = () => new Error("MUSE_INSTALLATION_INVENTORY_INVALID");
  if (Buffer.byteLength(text, "utf8") > 16 * 1024) throw invalid();
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw invalid(); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const record = value as Record<string, unknown>;
  if (record["schemaVersion"] !== 1 || !Object.hasOwn(record, "installation")) throw invalid();
  if (record["installation"] === null) return null;
  const item = record["installation"];
  if (item === null || typeof item !== "object" || Array.isArray(item)) throw invalid();
  const installation = item as Record<string, unknown>;
  const path = installation["executable"], sha256 = installation["sha256"], configHome = installation["configHome"];
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") ||
      typeof sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(sha256) ||
      configHome !== undefined && (typeof configHome !== "string" || !isAbsolute(configHome) || configHome.includes("\0"))) throw invalid();
  return { executable: path, sha256, ...(configHome === undefined ? {} : { configHome: configHome as string }) };
}

/** Observe Muse's current version marker on demand instead of reusing launch-time executable and digest. */
export async function refreshMuseInstallationEnvironment(environment: CodingAgentDiscoveryEnvironment): Promise<CodingAgentDiscoveryEnvironment> {
  const supervisor = environment.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"];
  if (supervisor === undefined) return environment;
  if (!isAbsolute(supervisor) || supervisor.includes("\0")) throw new Error("MUSE_INSTALLATION_INVENTORY_UNAVAILABLE");
  try {
    const installed = parseMuseInstallationInventory(await (environment.readMuseInstallation ?? readNativeMuseInstallation)(supervisor));
    const env = { ...environment.env };
    delete env["ORCHESTRA_MUSE_CODE_BIN"]; delete env["ORCHESTRA_MUSE_CODE_SHA256"]; delete env["ORCHESTRA_MUSE_CONFIG_HOME"];
    if (installed !== null) {
      env["ORCHESTRA_MUSE_CODE_BIN"] = installed.executable;
      env["ORCHESTRA_MUSE_CODE_SHA256"] = installed.sha256;
      if (installed.configHome !== undefined) env["ORCHESTRA_MUSE_CONFIG_HOME"] = installed.configHome;
    }
    return { ...environment, env };
  } catch { throw new Error("MUSE_INSTALLATION_INVENTORY_UNAVAILABLE"); }
}

/** Accept only the native helper's small versioned path envelope, never ambient arbitrary commands. */
export function parseCodexInstallationInventory(text: string): readonly string[] {
  if (Buffer.byteLength(text, "utf8") > 16 * 1024) throw new Error("CODEX_INSTALLATION_INVENTORY_INVALID");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("CODEX_INSTALLATION_INVENTORY_INVALID"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("CODEX_INSTALLATION_INVENTORY_INVALID");
  const record = value as Record<string, unknown>;
  const candidates = record["candidates"];
  if (record["schemaVersion"] !== 1 || !Array.isArray(candidates) || candidates.length > 32 ||
      !candidates.every((path: unknown) => typeof path === "string" && isAbsolute(path) && !path.includes("\0"))) {
    throw new Error("CODEX_INSTALLATION_INVENTORY_INVALID");
  }
  return candidates as string[];
}

/** Refresh native desktop paths for every Codex observation; an exact override bypasses all other inventory. */
export async function refreshCodexInstallationEnvironment(environment: CodingAgentDiscoveryEnvironment): Promise<CodingAgentDiscoveryEnvironment> {
  if (environment.env["ORCHESTRA_CODEX_BIN"]?.trim()) return environment;
  const supervisor = environment.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"];
  // Older shell/test hosts retain the original launch inventory until they provide the native helper.
  if (supervisor === undefined) return environment;
  if (!isAbsolute(supervisor) || supervisor.includes("\0")) throw new Error("CODEX_INSTALLATION_INVENTORY_UNAVAILABLE");
  try {
    const paths = parseCodexInstallationInventory(await (environment.readCodexInstallations ?? readNativeCodexInstallations)(supervisor));
    return { ...environment, env: { ...environment.env, ORCHESTRA_CODEX_INSTALLED_CANDIDATES: JSON.stringify(paths) } };
  } catch {
    // Do not downgrade to an older npm route when a transient native read loses the desktop inventory.
    throw new Error("CODEX_INSTALLATION_INVENTORY_UNAVAILABLE");
  }
}

/** Locate explicit and npm Codex installations; observed versions decide the default. */
export function codexExecutableCandidates(
  environment: CodingAgentDiscoveryEnvironment,
): readonly ExecutableCandidate[] {
  const configured = environment.env["ORCHESTRA_CODEX_BIN"];
  const candidates: ExecutableCandidate[] = configured === undefined
    ? []
    : [{ program: configured }];
  // The native shell observes desktop installations even when a shortcut's PATH lacks them.
  // This bound is the private environment-record contract, not a model or execution limit.
  const inventory = environment.env["ORCHESTRA_CODEX_INSTALLED_CANDIDATES"];
  if (inventory !== undefined && Buffer.byteLength(inventory, "utf8") <= 16 * 1024) {
    try {
      const paths: unknown = JSON.parse(inventory);
      if (Array.isArray(paths) && paths.length <= 32 && paths.every((value: unknown) =>
        typeof value === "string" && isAbsolute(value) && !value.includes("\0"))) {
        candidates.push(...paths.map((program: string) => ({ program })));
      }
    } catch { /* Invalid shell inventory leaves known installations available. */ }
  }
  const appData = environment.env["APPDATA"];
  if (environment.platform === "win32" && appData !== undefined) {
    const [packageName, triple] =
      environment.arch === "arm64"
        ? (["codex-win32-arm64", "aarch64-pc-windows-msvc"] as const)
        : (["codex-win32-x64", "x86_64-pc-windows-msvc"] as const);
    candidates.push({
      program: join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        packageName,
        "vendor",
        triple,
        "bin",
        "codex.exe",
      ),
    });
  }
  return candidates;
}

/**
 * Try an explicit Claude binary before the native installer, WinGet and npm locations. The service keeps the search path it
 * started with, so an installation finished while Orchestra is open is found only by its known location.
 */
export function claudeExecutableCandidates(
  environment: CodingAgentDiscoveryEnvironment,
): readonly ExecutableCandidate[] {
  const configured = environment.env["ORCHESTRA_CLAUDE_CODE_BIN"];
  const candidates: ExecutableCandidate[] = configured === undefined
    ? []
    : [{ program: configured }];
  if (environment.platform === "win32") {
    const profile = environment.env["USERPROFILE"];
    const localAppData = environment.env["LOCALAPPDATA"];
    if (profile !== undefined) {
      candidates.push({
        program: join(profile, ".local", "bin", "claude.exe"),
      });
    }
    if (localAppData !== undefined) {
      candidates.push({
        program: join(localAppData, "Programs", "claude", "claude.exe"),
      }, {
        program: join(localAppData, "Microsoft", "WinGet", "Links", "claude.exe"),
      });
    }
    const appData = environment.env["APPDATA"];
    if (appData !== undefined) {
      candidates.push({
        program: join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
      });
    }
  }
  return candidates;
}

/** List Copilot native binary locations in preference order so the supervised ACP child remains directly observable. */
export function githubCopilotExecutableCandidates(
  environment: CodingAgentDiscoveryEnvironment,
): readonly ExecutableCandidate[] {
  const configured = environment.env["ORCHESTRA_GITHUB_COPILOT_BIN"];
  const candidates: ExecutableCandidate[] = configured === undefined
    ? []
    : [{ program: configured }];
  if (environment.platform !== "win32") return candidates;
  const profile = environment.env["USERPROFILE"];
  const localAppData = environment.env["LOCALAPPDATA"];
  const appData = environment.env["APPDATA"];
  const platformPackage = environment.arch === "arm64"
    ? "copilot-win32-arm64"
    : "copilot-win32-x64";
  if (profile !== undefined) {
    candidates.push({ program: win32.join(profile, ".local", "bin", "copilot.exe") });
  }
  if (localAppData !== undefined) {
    candidates.push({
      program: win32.join(
        localAppData,
        "Microsoft",
        "WinGet",
        "Links",
        "copilot.exe",
      ),
    });
  }
  if (appData !== undefined) {
    // The top-level npm launcher delegates to this optional platform package.
    // Select the native binary directly so the ACP process remains a supervised
    // child rather than a grandchild hidden behind npm-loader.js.
    candidates.push(
      { program: win32.join(
        appData,
        "npm",
        "node_modules",
        "@github",
        platformPackage,
        "copilot.exe",
      ) },
      { program: win32.join(
        appData,
        "npm",
        "node_modules",
        "@github",
        "copilot",
        "node_modules",
        "@github",
        platformPackage,
        "copilot.exe",
      ) },
    );
  }
  return candidates;
}

/** Represent a JavaScript agent as the admitted Node executable plus an entry file that must exist. */
function nodeCliCandidate(
  environment: CodingAgentDiscoveryEnvironment,
  entry: string,
): ExecutableCandidate[] {
  return environment.nodeExecutable === undefined
    ? []
    : [{
        program: environment.nodeExecutable,
        programArguments: [entry],
        requiredFiles: [entry],
      }];
}

/** Interpret an explicit program setting as a binary or a Node-hosted JavaScript entry. */
function configuredCliCandidate(
  environment: CodingAgentDiscoveryEnvironment,
  variable: string,
): ExecutableCandidate[] {
  const configured = environment.env[variable]?.trim();
  if (!configured) return [];
  if (extname(configured).toLowerCase() !== ".js") {
    return [{ program: configured }];
  }
  return nodeCliCandidate(environment, configured);
}

type RuntimeAuthentication = Pick<
  ObservedCodingAgentRuntime,
  "authenticationState" | "authenticationReason" | "planUsage"
>;

const RUNTIMES: readonly {
  readonly runtimeKind: CodingAgentRuntimeKind;
  readonly executable: string;
  readonly configurationDigest: string;
  /** Reads the sign-in its ACP connector reads before a session (ADR-070, ADR-417); absent, the ACP session decides. */
  readonly authentication?: (candidate: ExecutableCandidate) => Promise<RuntimeAuthentication>;
  readonly versionArguments?: readonly string[];
  /** Native bootstrap supplies the exact observed executable; never substitute a PATH wrapper. */
  readonly configuredOnly?: boolean;
  readonly candidates: (
    environment: CodingAgentDiscoveryEnvironment,
  ) => readonly ExecutableCandidate[];
  readonly capabilityProbe?: {
    readonly arguments: readonly string[];
    readonly outputPattern?: RegExp;
  };
  readonly configuredModel?: (
    environment: CodingAgentDiscoveryEnvironment,
  ) => Promise<string | undefined>;
}[] = [
  {
    runtimeKind: "muse-code-cli",
    executable: "muse",
    configurationDigest: MUSE_CODE_CLI_CONFIGURATION_DIGEST,
    configuredOnly: true,
    candidates: environment => {
      const program = environment.env["ORCHESTRA_MUSE_CODE_BIN"]?.trim();
      const digest = environment.env["ORCHESTRA_MUSE_CODE_SHA256"]?.trim();
      return program && /^sha256:[a-f0-9]{64}$/u.test(digest ?? "")
        ? configuredCliCandidate(environment, "ORCHESTRA_MUSE_CODE_BIN") : [];
    },
    capabilityProbe: { arguments: ["serve", "--help"], outputPattern: /\bMSP\b/u },
  },
  {
    runtimeKind: "codex-cli",
    executable: "codex.exe",
    configurationDigest: CODEX_SUBSCRIPTION_CONFIGURATION_DIGEST,
    authentication: (candidate) => probeCodexAuthentication(candidate),
    candidates: codexExecutableCandidates,
    configuredModel: observeCodexConfiguredModel,
  },
  {
    runtimeKind: "claude-code-cli",
    executable: "claude.exe",
    configurationDigest: CLAUDE_CODE_SUBSCRIPTION_CONFIGURATION_DIGEST,
    authentication: (candidate) => probeAuthentication("claude-code-cli", candidate, ["auth", "status"]),
    candidates: claudeExecutableCandidates,
  },
  {
    runtimeKind: "github-copilot-cli",
    executable: "copilot.exe",
    configurationDigest: GITHUB_COPILOT_CLI_CONFIGURATION_DIGEST,
    candidates: githubCopilotExecutableCandidates,
  },
];

/** Fingerprint the fixed invocation policy used to identify a discovered runtime target. */
function configurationDigest(label: string): string {
  return `sha256:${createHash("sha256").update(label).digest("hex")}`;
}

/**
 * Parse the effective top-level Codex model from config.toml.
 *
 * This is deliberately a narrow TOML reader: model identity is presentation and
 * invocation metadata, not authority to interpret arbitrary configuration. Values
 * inside a table, escaped strings and unbounded identifiers are not accepted;
 * blank/comment lines and a trailing comment on the model assignment are supported.
 */
export function parseCodexConfiguredModel(
  configuration: string,
): string | undefined {
  if (Buffer.byteLength(configuration, "utf8") > MAX_CONFIGURATION_BYTES) {
    return undefined;
  }
  for (const rawLine of configuration.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("[")) return undefined;
    const match = /^model\s*=\s*(["'])([^"'\\\r\n]+)\1\s*(?:#.*)?$/u.exec(
      line,
    );
    if (match === null) continue;
    const model = match[2]?.trim();
    return model !== undefined && CONFIGURED_MODEL_PATTERN.test(model)
      ? model
      : undefined;
  }
  return undefined;
}

/** Read the selected Codex home’s narrow model setting; unavailable configuration leaves model selection unspecified. */
async function observeCodexConfiguredModel(
  environment: CodingAgentDiscoveryEnvironment,
): Promise<string | undefined> {
  const explicitHome = environment.env["CODEX_HOME"]?.trim();
  const profile =
    environment.env["USERPROFILE"]?.trim()
    || environment.env["HOME"]?.trim();
  const configurationPath =
    explicitHome === undefined || explicitHome.length === 0
      ? profile === undefined || profile.length === 0
        ? undefined
        : join(profile, ".codex", "config.toml")
      : join(explicitHome, "config.toml");
  if (configurationPath === undefined) return undefined;
  try {
    return parseCodexConfiguredModel(
      await readFile(configurationPath, { encoding: "utf8" }),
    );
  } catch {
    return undefined;
  }
}

/** Choose the first candidate whose executable and required entry files are accessible, without executing it yet. */
async function firstAccessible(
  candidates: readonly ExecutableCandidate[],
): Promise<ExecutableCandidate | undefined> {
  for (const candidate of candidates) {
    try {
      await Promise.all([
        access(candidate.program),
        ...(candidate.requiredFiles ?? []).map((path) => access(path)),
      ]);
      return candidate;
    } catch {
      // Try the next spelling.
    }
  }
  return undefined;
}

/** Read native PATH candidates through the existing bounded executable lookup. */
async function onPathCandidates(executable: string): Promise<readonly ExecutableCandidate[]> {
  try {
    const { stdout } = await execFileAsync("where.exe", [executable], {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    return [...new Set(stdout.split(/\r?\n/u).map((line) => line.trim())
      .filter((line) => line.toLowerCase().endsWith(".exe")))].map((program) => ({ program }));
  } catch {
    return [];
  }
}

/** Retain first-PATH behavior for other installed providers. */
async function onPath(executable: string): Promise<ExecutableCandidate | undefined> {
  return (await onPathCandidates(executable))[0];
}

/** Require a successful bounded version probe before constructing a runtime observation. */
async function probeVersion(
  candidate: ExecutableCandidate,
  versionArguments: readonly string[] = ["--version"],
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      candidate.program,
      [...(candidate.programArguments ?? []), ...versionArguments],
      {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      },
    );
    const first = stdout.trim().split(/\r?\n/u)[0];
    return first === undefined || first.length === 0 ? undefined : first;
  } catch {
    // A binary that will not report its version is not observed. The version is part of
    // the target key, so guessing one would key the conformance lookup to a target that
    // was never tested.
    return undefined;
  }
}

/** Parse bounded native CLI SemVer observations; never guess an unknown release. */
function nativeVersion(kind: CodingAgentRuntimeKind, version: string): readonly string[] | undefined {
  if (version.length > 128) return undefined;
  const pattern = kind === "codex-cli"
    ? /^codex-cli\s+(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u
    : kind === "claude-code-cli"
      ? /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?(?:\s+\(Claude Code\))?$/u
      : kind === "github-copilot-cli"
        ? /^(?:(?:GitHub Copilot CLI|copilot(?:-cli)?)\s+)?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u
        : undefined;
  return pattern?.exec(version)?.slice(1);
}

/** Compare SemVer precedence, including stable releases and numeric prerelease identifiers. */
function newerNativeVersion(kind: CodingAgentRuntimeKind, candidate: string, current: string): boolean {
  const a = nativeVersion(kind, candidate), b = nativeVersion(kind, current);
  if (a === undefined || b === undefined) return a !== undefined && b === undefined;
  for (let index = 0; index < 3; index++) if (BigInt(a[index]!) !== BigInt(b[index]!))
    return BigInt(a[index]!) > BigInt(b[index]!);
  const left = a[3]?.split("."), right = b[3]?.split(".");
  if (left === undefined || right === undefined) return left === undefined && right !== undefined;
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const l = left[index], r = right[index];
    if (l === undefined || r === undefined) return l !== undefined;
    if (l === r) continue;
    const ln = /^\d+$/u.test(l), rn = /^\d+$/u.test(r);
    if (ln && rn) return BigInt(l) > BigInt(r);
    return ln === rn ? l > r : !ln;
  }
  return false;
}

/** Probe each distinct installed candidate once; the newest successful observation wins. */
export async function newestCodexInstallation(
  candidates: readonly ExecutableCandidate[],
  readVersion: (candidate: ExecutableCandidate) => Promise<string | undefined> = probeVersion,
): Promise<{ readonly candidate: ExecutableCandidate; readonly version: string } | undefined> {
  return newestInstalledCodingAgent("codex-cli", candidates, readVersion);
}

/** Apply native version precedence consistently to the reviewed installed coding CLIs. */
export async function newestInstalledCodingAgent(
  kind: CodingAgentRuntimeKind,
  candidates: readonly ExecutableCandidate[],
  readVersion: (candidate: ExecutableCandidate) => Promise<string | undefined> = probeVersion,
): Promise<{ readonly candidate: ExecutableCandidate; readonly version: string } | undefined> {
  const unique = [...new Map(candidates.map((candidate) =>
    [JSON.stringify([candidate.program, candidate.programArguments ?? []]), candidate])).values()];
  const observations = await Promise.all(unique.map(async (candidate) => {
    const version = await readVersion(candidate);
    return version === undefined ? undefined : { candidate, version };
  }));
  return observations.reduce<(typeof observations)[number]>((latest, observed) =>
    observed !== undefined && (latest === undefined || newerNativeVersion(kind, observed.version, latest.version))
      ? observed : latest, undefined);
}

/** Check the configured ACP help signature with bounded output and fail closed when the probe fails. */
async function probeCapability(
  candidate: ExecutableCandidate,
  probe: { readonly arguments: readonly string[]; readonly outputPattern?: RegExp },
): Promise<boolean> {
  try {
    const { stdout, stderr } = await execFileAsync(
      candidate.program,
      [...(candidate.programArguments ?? []), ...probe.arguments],
      {
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      },
    );
    return probe.outputPattern === undefined ||
      probe.outputPattern.test(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/** Interpret documented authentication-status exit codes independently of unstable diagnostic prose. */
export function interpretCodingAgentAuthentication(input: {
  readonly runtimeKind: CodingAgentRuntimeKind;
  readonly statusExitCode: number | null;
}): RuntimeAuthentication {
  // Claude Code documents `claude auth status` as exit 0 when signed in and exit 1
  // when signed out. Output is deliberately non-authoritative: prose and optional
  // JSON diagnostics can change independently of the stable process contract (ADR-070).
  if (input.statusExitCode === 0) {
    return {
      authenticationState: "authenticated",
      authenticationReason: "authenticated",
    };
  }
  if (input.statusExitCode === 1) {
    return {
      authenticationState: "loginRequired",
      authenticationReason: "loginRequired",
    };
  }
  return {
    authenticationState: "unavailable",
    authenticationReason: "statusUnreadable",
  };
}

/** Distinguish a numeric process exit status from launch, timeout or other unreadable-status errors. */
function statusExitCode(error: unknown): number | null {
  if (
    typeof error === "object"
    && error !== null
    && "code" in error
    && typeof error.code === "number"
  ) {
    return error.code;
  }
  return null;
}

/** Run the provider’s fixed status command and preserve signed-out versus unreadable-status outcomes. */
async function probeAuthentication(
  runtimeKind: CodingAgentRuntimeKind,
  candidate: ExecutableCandidate,
  arguments_: readonly string[],
): Promise<RuntimeAuthentication> {
  try {
    await execFileAsync(
      candidate.program,
      [...(candidate.programArguments ?? []), ...arguments_],
      {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      },
    );
    return interpretCodingAgentAuthentication({
      runtimeKind,
      statusExitCode: 0,
    });
  } catch (error) {
    return interpretCodingAgentAuthentication({
      runtimeKind,
      statusExitCode: statusExitCode(error),
    });
  }
}

/**
 * ADR-417: read Codex's sign-in the way codex-acp does: Codex can run when it reports an
 * account or needs no OpenAI sign-in (another model provider), and asks for a sign-in when it
 * has no account and needs one. Any other answer, or none, is unreadable (ADR-070).
 */
export function interpretCodexAccount(answer: unknown): RuntimeAuthentication {
  const result = isRecord(answer) && isRecord(answer["result"]) ? answer["result"] : undefined;
  if (result !== undefined && (isRecord(result["account"])
    || (result["account"] === null && result["requiresOpenaiAuth"] === false))) {
    return { authenticationState: "authenticated", authenticationReason: "authenticated" };
  }
  if (result !== undefined && result["account"] === null && result["requiresOpenaiAuth"] === true) {
    return { authenticationState: "loginRequired", authenticationReason: "loginRequired" };
  }
  return { authenticationState: "unavailable", authenticationReason: "statusUnreadable" };
}

/**
 * ADR-417: ask the installed Codex's own server for its sign-in: start `codex app-server`,
 * initialize, then send `account/read` without refreshing a token. Only that answer is read,
 * within a bounded wait and output size, and the server is stopped once it answers.
 */
export async function probeCodexAuthentication(
  candidate: { readonly program: string; readonly programArguments?: readonly string[] },
  timeoutMs = 30_000,
  now: () => string = () => new Date().toISOString(),
): Promise<RuntimeAuthentication> {
  return await new Promise((resolve) => {
    const child = spawn(candidate.program, [...(candidate.programArguments ?? []), "app-server"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let settled = false;
    let received = 0;
    let pending = "";
    // The account answer, kept while the plan's windows are read; a missing windows answer never loses it.
    let account: unknown;
    const finish = (answer: unknown, rateLimits?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      const authentication = interpretCodexAccount(answer);
      // ADR-496: a ChatGPT plan's windows, as Codex reports them; Orchestra only shows them.
      const report = authentication.authenticationState === "authenticated" ? codexPlanUsageReport(rateLimits) : undefined;
      resolve(report === undefined ? authentication : { ...authentication, planUsage: mergePlanUsage(undefined, report, now(), true) });
    };
    const timer = setTimeout(() => finish(account), timeoutMs);
    const send = (message: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    child.once("error", () => finish(account));
    child.once("close", () => finish(account));
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk, "utf8");
      if (received > MAX_STATUS_OUTPUT_BYTES) {
        finish(account);
        return;
      }
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0 && !settled) {
        const message = parseJsonLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (isRecord(message) && message["method"] === undefined) {
          if (message["id"] === CODEX_INITIALIZE_ID) {
            if (message["error"] !== undefined) finish(undefined);
            else {
              send({ method: "initialized" });
              send({ id: CODEX_ACCOUNT_ID, method: "account/read", params: { refreshToken: false } });
            }
          } else if (message["id"] === CODEX_ACCOUNT_ID) {
            const result = isRecord(message["result"]) ? message["result"] : undefined;
            // ADR-496: only a signed-in ChatGPT account has plan windows; read them before finishing.
            if (result !== undefined && isRecord(result["account"])) {
              account = message;
              send({ id: CODEX_RATE_LIMITS_ID, method: "account/rateLimits/read" });
            } else finish(message);
          } else if (message["id"] === CODEX_RATE_LIMITS_ID) {
            finish(account, message);
          }
        }
        newline = pending.indexOf("\n");
      }
    });
    send({ id: CODEX_INITIALIZE_ID, method: "initialize", params: { clientInfo: { name: "orchestra", version: "1" } } });
  });
}

const CODEX_INITIALIZE_ID = "orchestra:initialize";
const CODEX_ACCOUNT_ID = "orchestra:account/read";
const CODEX_RATE_LIMITS_ID = "orchestra:account/rateLimits/read";
const MAX_STATUS_OUTPUT_BYTES = 1024 * 1024;

/** Parse one JSON-RPC line; anything else is no message. */
function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/** Narrow a parsed JSON value to a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Allow ACP session startup for providers without a status probe; this is deferred authentication, not a verified login. */
function authenticationDeferredToAcp(): RuntimeAuthentication {
  // GitHub Copilot deliberately has no non-interactive authentication-status
  // command. Its native ACP turn returns a typed authentication failure, while
  // OAuth, GitHub CLI fallback, and BYOK are all valid provider-owned routes.
  return {
    authenticationState: "authenticated",
    authenticationReason: "authenticated",
  };
}

/**
 * Observe every coding agent installed on this machine.
 *
 * Returns only runtimes that resolved to a path and answered a version probe. Logged-out
 * and unreadable-authentication results remain present with a typed state so setup can
 * explain and refresh them.
 */
export async function discoverCodingAgentRuntimes(
  environment: CodingAgentDiscoveryEnvironment = defaultEnvironment(),
  kinds?: readonly CodingAgentRuntimeKind[],
): Promise<readonly ObservedCodingAgentRuntime[]> {
  const observed: ObservedCodingAgentRuntime[] = [];
  for (const runtime of RUNTIMES) {
    if (kinds !== undefined && !kinds.includes(runtime.runtimeKind)) continue;
    const runtimeEnvironment = runtime.runtimeKind === "codex-cli" ? await refreshCodexInstallationEnvironment(environment)
      : runtime.runtimeKind === "muse-code-cli" ? await refreshMuseInstallationEnvironment(environment) : environment;
    if (runtime.runtimeKind === "muse-code-cli" && !(await executableMatchesFingerprint(
      runtimeEnvironment.env["ORCHESTRA_MUSE_CODE_BIN"] ?? "", runtimeEnvironment.env["ORCHESTRA_MUSE_CODE_SHA256"],
    ))) continue;
    const override = runtime.runtimeKind === "codex-cli" ? "ORCHESTRA_CODEX_BIN"
      : runtime.runtimeKind === "claude-code-cli" ? "ORCHESTRA_CLAUDE_CODE_BIN"
        : runtime.runtimeKind === "github-copilot-cli" ? "ORCHESTRA_GITHUB_COPILOT_BIN" : undefined;
    const explicit = override === undefined ? undefined : runtimeEnvironment.env[override]?.trim();
    const newest = override !== undefined && !explicit
      ? await newestInstalledCodingAgent(runtime.runtimeKind, [...runtime.candidates(runtimeEnvironment), ...await onPathCandidates(runtime.executable)])
      : undefined;
    const candidate = override !== undefined
      ? explicit ? await firstAccessible([{ program: explicit }]) : newest?.candidate
      : (await firstAccessible(runtime.candidates(runtimeEnvironment)))
        ?? (runtime.configuredOnly ? undefined : await onPath(runtime.executable));
    if (candidate === undefined) continue;
    const version = newest?.version ?? await probeVersion(candidate, runtime.versionArguments);
    if (version === undefined) continue;
    const acpSupported = runtime.capabilityProbe === undefined ||
      await probeCapability(candidate, runtime.capabilityProbe);
    const authentication = runtime.authentication === undefined
      ? acpSupported
        ? authenticationDeferredToAcp()
        : {
            authenticationState: "unavailable" as const,
            authenticationReason: "acpUnsupported" as const,
          }
      : await runtime.authentication(candidate);
    const configuredModel = await runtime.configuredModel?.(runtimeEnvironment);
    observed.push({
      runtimeKind: runtime.runtimeKind,
      program: candidate.program,
      ...(candidate.programArguments === undefined
        ? {}
        : { programArguments: candidate.programArguments }),
      version,
      configurationDigest: runtime.runtimeKind === "muse-code-cli"
        ? configurationDigest(`${runtime.configurationDigest}:${runtimeEnvironment.env["ORCHESTRA_MUSE_CODE_SHA256"]}`)
        : runtime.configurationDigest,
      ...(runtime.runtimeKind !== "muse-code-cli" ? {} : { installedMuse: {
        sha256: runtimeEnvironment.env["ORCHESTRA_MUSE_CODE_SHA256"]!,
        ...(runtimeEnvironment.env["ORCHESTRA_MUSE_CONFIG_HOME"] === undefined ? {} : { configHome: runtimeEnvironment.env["ORCHESTRA_MUSE_CONFIG_HOME"]! }),
      } }),
      ...(configuredModel === undefined ? {} : { configuredModel }),
      ...authentication,
    });
  }
  return observed;
}
