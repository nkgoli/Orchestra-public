/** Explicit Settings check for installed CLI accounts or loopback Ollama. No project, vault or MCP authority. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isProviderModelId } from "../../domain/index.js";
import { CAPABILITY_FAILURES, CHECKABLE_PROVIDERS, type CapabilityMeasurement, type CapabilityReport,
  type CapabilityTarget, type ProviderCapabilityPort } from "../../ports/index.js";
import type { CodingAgentProfile } from "./coding-agent-profile.js";
import { CodingAgentRuntimeCatalog } from "./coding-agent-runtime-catalog.js";
import { ManagedAcpRuntimeHostSupervisor, type ManagedAcpRuntimeHostOptions } from "./managed-acp-runtime-host.js";
import { OllamaLocalModelCatalog } from "./ollama-local-model-catalog.js";
import { checkCapabilities } from "./provider-capability-probe.js";

interface Options {
  readonly dataRoot: string;
  readonly runtimeRoot: string;
  readonly nodeExecutable: string;
  readonly releaseDigest: string;
  readonly supervisor: string | undefined;
  readonly verifyPackage: () => Promise<void>;
  readonly installations: Pick<CodingAgentRuntimeCatalog, "profile">;
  readonly discovery?: () => Pick<CodingAgentRuntimeCatalog, "profile" | "refreshKind">;
  readonly probe?: typeof checkCapabilities;
}
const unavailable = (reason: CapabilityReport["reason"] = "providerUnavailable"): CapabilityReport => ({
  turnsRequested: 0, tools: "untested", editing: "untested", resume: "untested", vision: "untested", stoppedAt: "provider", reason,
});

// Native discovery can include a product name. Permit those exact forms without admitting arbitrary CLI text.
const versionPattern = /^(?:(?:codex-cli|muse(?: code)?|copilot(?:-cli)?|GitHub Copilot CLI) )?v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?(?: \(Claude Code\))?$/iu;

/** The ACP adapter and the installed executable have independent releases. Never compare one against the other. */
function installationIdentity(profile: CodingAgentProfile): string {
  return createHash("sha256").update(JSON.stringify([profile.runtimeKind, profile.program, profile.programArguments ?? [],
    profile.target.packageOrBinaryVersion, profile.target.configurationDigest, profile.installedMuse?.sha256,
    profile.installedMuse?.configHome])).digest("hex");
}

/** Treat saved observations as untrusted. Never reflect extra fields or unbounded provider text to the client. */
function validMeasurement(value: unknown): value is CapabilityMeasurement {
  const m = value as CapabilityMeasurement;
  const r = m?.report;
  const verdict = (v: string) => ["verified", "unproven", "untested"].includes(v);
  return !!r && Object.keys(m).every(key => ["runtimeKind", "runtimeVersion", "modelId", "fingerprint", "checkedAt", "report"].includes(key)) &&
    CHECKABLE_PROVIDERS.includes(m.runtimeKind) && typeof m.runtimeVersion === "string" && m.runtimeVersion.length <= 128 && versionPattern.test(m.runtimeVersion) &&
    isProviderModelId(m.modelId) && !!m.modelId && typeof m.fingerprint === "string" && /^[a-f0-9]{64}$/u.test(m.fingerprint) &&
    typeof m.checkedAt === "string" && m.checkedAt.length === 24 && Number.isFinite(Date.parse(m.checkedAt)) &&
    Object.keys(r).every(key => ["tools", "editing", "resume", "vision", "turnsRequested", "reason", "stoppedAt"].includes(key)) &&
    verdict(r.tools) && verdict(r.editing) && verdict(r.resume) && (verdict(r.vision) || r.vision === "notAdvertised") &&
    Number.isInteger(r.turnsRequested) && r.turnsRequested >= 0 && r.turnsRequested <= 3 &&
    (r.reason === undefined || CAPABILITY_FAILURES.includes(r.reason)) &&
    (r.stoppedAt === undefined || ["provider", "workspace", "resume", "vision"].includes(r.stoppedAt));
}

type Route = Pick<ManagedAcpRuntimeHostOptions, "agent" | "installedVersion" | "installedFingerprint" | "installedConfigHome" |
  "codexExecutable" | "claudeCodeExecutable" | "githubCopilotCli" | "externalAcpCli" | "ollama">;

/** Verify the executable, version and local-only hosting again before any model request. */
async function resolveRoute(target: CapabilityTarget, dataRoot: string, options: Options, nativeIdentity: string): Promise<Route | CapabilityReport> {
  const { nodeExecutable } = options;
  const { runtimeKind: kind, modelId, runtimeVersion } = target;
  if (kind === "ollama-local") {
    const catalog = new OllamaLocalModelCatalog({ dataRoot, nodeExecutable,
      fetch: async (input, init) => {
        if (new URL(input instanceof Request ? input.url : input).origin !== "http://127.0.0.1:11434") throw new Error("localOnly");
        return fetch(input, { ...init, redirect: "error" });
      } });
    const snapshot = await catalog.refresh();
    const ollama = catalog.admitted(modelId);
    if (!ollama || !snapshot.models.some(model => model.id === modelId && model.hosting === "local")) return unavailable();
    if (ollama.providerVersion !== runtimeVersion) return unavailable("runtimeChanged");
    return { agent: "ollama", ollama };
  }
  const catalog = options.discovery?.() ?? new CodingAgentRuntimeCatalog();
  const status = (await catalog.refreshKind(kind)).find(item => item.runtimeKind === kind);
  const profile = catalog.profile(kind);
  if (status?.state === "loginRequired") return unavailable("signInRequired");
  if (!profile || status?.state !== "available") return unavailable();
  const version = profile.target.packageOrBinaryVersion;
  if (profile.runtimeKind !== kind || installationIdentity(profile) !== nativeIdentity) return unavailable("runtimeChanged");
  const executable = profile.program;
  if (kind === "codex-cli") return { agent: "codex", installedVersion: version, codexExecutable: executable };
  if (kind === "claude-code-cli") return { agent: "claude", installedVersion: version, claudeCodeExecutable: executable };
  if (kind === "github-copilot-cli") return { agent: "copilot", installedVersion: version, githubCopilotCli: { executable, version } };
  if (kind !== "muse-code-cli" || !profile.installedMuse?.sha256 || !profile.installedMuse.configHome) return unavailable();
  return { agent: "muse", installedVersion: version, installedFingerprint: profile.installedMuse.sha256,
    installedConfigHome: profile.installedMuse.configHome, externalAcpCli: { executable, version, arguments: profile.programArguments ?? [] } };
}

/** Keep bounded evidence on this computer and run synthetic checks through the packaged runtime. */
export class ManagedProviderChecks implements ProviderCapabilityPort {
  readonly releaseDigest: string;
  readonly #path: string;

  constructor(private readonly options: Options) {
    this.#path = join(options.dataRoot, "provider-capabilities.json");
    this.releaseDigest = options.releaseDigest;
  }

  /** Read only the installed profile already selected by the sidecar. Ollama is bound to its local server version instead. */
  nativeIdentity(kind: CapabilityTarget["runtimeKind"]): string | undefined {
    if (kind === "ollama-local") return "ollama-local";
    const profile = this.options.installations.profile(kind);
    return profile?.runtimeKind === kind ? installationIdentity(profile) : undefined;
  }

  /** Read bounded local observations without initiating discovery or contacting any model. */
  async load(): Promise<readonly CapabilityMeasurement[]> {
    const stat = await lstat(this.#path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!stat) return [];
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw new Error("INVALID_PROVIDER_EVIDENCE");
    const records: unknown = JSON.parse(await readFile(this.#path, "utf8"));
    if (!Array.isArray(records) || records.length > 256 || !records.every(validMeasurement)) throw new Error("INVALID_PROVIDER_EVIDENCE");
    return records;
  }

  /** Replace atomically so an interrupted save cannot leave a partial observation. */
  async save(records: readonly CapabilityMeasurement[]): Promise<void> {
    if (records.length > 256 || !records.every(validMeasurement)) throw new Error("INVALID_PROVIDER_EVIDENCE");
    const temporary = this.#path + "." + randomUUID();
    await writeFile(temporary, JSON.stringify(records), { mode: 0o600, flag: "wx" });
    try { await rename(temporary, this.#path); }
    finally { await rm(temporary, { force: true }); }
  }

  /** Use a disposable runtime root and a fixed challenge, never user content or the running agent's session. */
  async measure(target: CapabilityTarget, nativeIdentity: string): Promise<CapabilityReport> {
    const { runtimeRoot, nodeExecutable, supervisor } = this.options;
    if (!supervisor || !target.modelId || !isProviderModelId(target.modelId)) return unavailable();
    await this.options.verifyPackage();
    const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-provider-"));
    try {
      const dataRoot = join(root, "data");
      const scratch = join(root, "temp");
      await mkdir(dataRoot);
      await mkdir(scratch);
      const route = await resolveRoute(target, dataRoot, this.options, nativeIdentity);
      if (!("agent" in route)) return route;
      // No global chdir/env mutations, API keys, custom endpoints or inherited task grants.
      const parentEnvironment = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(APPDATA|LOCALAPPDATA|USERPROFILE|PATH|PATHEXT|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|SYSTEMDRIVE|SYSTEMROOT|WINDIR|COMSPEC|HOME|HOMEDRIVE|HOMEPATH|USERNAME|USERDOMAIN|XDG_CONFIG_HOME|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|LANG|LOCALAPPDATALOW|PUBLIC|COMPUTERNAME)$/i.test(key))),
        TMP: scratch, TEMP: scratch, TMPDIR: scratch, ORCHESTRA_DATA_ROOT: dataRoot,
        ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: supervisor, ORCHESTRA_ACP_NODE_BINARY: nodeExecutable,
        ...(route.installedFingerprint ? { ORCHESTRA_MUSE_CODE_SHA256: route.installedFingerprint } : {}),
      };
      return await (this.options.probe ?? checkCapabilities)({ root, ...(route.ollama ? { imageInput: route.ollama.imageInput ?? false } : { modelPreference: target.modelId }),
        start: (cwd, workspaceAccess) => new ManagedAcpRuntimeHostSupervisor({
          ...route, cwd, workspaceAccess, parentEnvironment, dataRoot, runtimeRoot, runtimeReleaseDigest: this.releaseDigest,
          nodeExecutable, nativeSupervisorExecutable: supervisor, processOwnershipRoot: join(dataRoot, "ownership"),
          includeAttemptBridgeAuthority: false, configuredModel: target.modelId, turnTimeoutMs: 120_000,
        }).start() });
    } finally {
      if (await realpath(root) === root) await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
