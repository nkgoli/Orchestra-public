/** Opt-in Windows capability check. Launch only a named installed model in synthetic temp folders. */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkCapabilities } from "../../../service/src/infrastructure/runtime/provider-capability-probe.ts";

const cli = new Map([
  ["codex", "codex-cli"],
  ["claude", "claude-code-cli"],
  ["muse", "muse-code-cli"],
  ["copilot", "github-copilot-cli"],
]);
const capabilities = ["tools", "editing", "resume", "vision"];
const emit = (result) => process.stdout.write(JSON.stringify(result) + "\n");

async function routeFor(provider, model, dataRoot, nodeExecutable) {
  if (provider === "ollama") {
    const { OllamaLocalModelCatalog } =
      await import("../../../service/dist/infrastructure/runtime/ollama-local-model-catalog.js");
    const catalog = new OllamaLocalModelCatalog({
      dataRoot,
      nodeExecutable,
      // Never enumerate the public catalog or admit a cloud alias in the local check.
      fetch: async (url, options) => {
        if (url.origin !== "http://127.0.0.1:11434") throw new Error("localOnly");
        return fetch(url, options);
      },
    });
    const snapshot = await catalog.refresh();
    const ollama = catalog.admitted(model);
    if (!ollama || !snapshot.models.some((item) => item.id === model && item.hosting === "local")) return;
    return { options: { ollama }, version: ollama.providerVersion, imageInput: ollama.imageInput };
  }
  const { CodingAgentRuntimeCatalog } =
    await import("../../../service/dist/infrastructure/runtime/coding-agent-runtime-catalog.js");
  const catalog = new CodingAgentRuntimeCatalog();
  const kind = cli.get(provider);
  const status = (await catalog.refreshKind(kind)).find((item) => item.runtimeKind === kind);
  const profile = catalog.profile(kind);
  if (status?.state === "loginRequired") return { reason: "signInRequired" };
  if (!profile || status?.state !== "available") return;
  const version = profile.target.packageOrBinaryVersion;
  const executable = profile.program;
  const options = { installedVersion: version };
  if (provider === "codex") options.codexExecutable = executable;
  if (provider === "claude") options.claudeCodeExecutable = executable;
  if (provider === "copilot") options.githubCopilotCli = { executable, version };
  if (provider === "muse") {
    if (!profile.installedMuse?.sha256 || !profile.installedMuse.configHome) return;
    options.installedFingerprint = profile.installedMuse.sha256;
    options.installedConfigHome = profile.installedMuse.configHome;
    options.externalAcpCli = { executable, version, arguments: profile.programArguments ?? [] };
  }
  return { options, version, modelPreference: model };
}

async function live(provider, model) {
  let stage = "runtime",
    root;
  const previous = process.cwd();
  const result = { provider, model, checkedAt: new Date().toISOString(), turnsRequested: 0 };
  try {
    const { fixtureEnvironment, install } = await import("./benchmark-runtime.mjs");
    const payload = await install({ preview: false });
    result.runtimeSha256 = payload.runtimeDigest;
    stage = "fixture";
    root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-provider-"));
    process.chdir(root);
    const dataRoot = join(root, "data");
    const scratch = join(root, "temp");
    await mkdir(scratch);
    await mkdir(dataRoot);
    // Discovery subprocesses also inherit process.env. Limit this disposable CLI, never the desktop.
    const clean = fixtureEnvironment();
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(clean, key)) delete process.env[key];
    Object.assign(process.env, {
      TMP: scratch,
      TEMP: scratch,
      TMPDIR: scratch,
      ORCHESTRA_DATA_ROOT: dataRoot,
      ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: payload.supervisor,
      ORCHESTRA_ACP_NODE_BINARY: payload.node,
    });
    stage = "provider";
    const { ManagedAcpRuntimeHostSupervisor } =
      await import("../../../service/dist/infrastructure/runtime/managed-acp-runtime-host.js");
    const route = await routeFor(provider, model, dataRoot, payload.node);
    if (!route || route.reason)
      return Object.assign(result, { stoppedAt: stage, reason: route?.reason ?? "providerUnavailable" });
    if (/^[a-zA-Z0-9_.+-]{1,80}$/u.test(route.version)) result.providerVersion = route.version;
    const parentEnvironment = { ...process.env };
    if (provider === "muse") parentEnvironment.ORCHESTRA_MUSE_CODE_SHA256 = route.options.installedFingerprint;
    const start = (cwd, workspaceAccess) =>
      new ManagedAcpRuntimeHostSupervisor({
        ...route.options,
        cwd,
        workspaceAccess,
        parentEnvironment,
        dataRoot,
        agent: provider,
        runtimeRoot: payload.runtimeRoot,
        runtimeReleaseDigest: payload.runtimeDigest,
        nodeExecutable: payload.node,
        nativeSupervisorExecutable: payload.supervisor,
        processOwnershipRoot: join(dataRoot, "ownership"),
        includeAttemptBridgeAuthority: false,
        configuredModel: model,
        turnTimeoutMs: 120_000,
      }).start();
    Object.assign(
      result,
      await checkCapabilities({ root, start, modelPreference: route.modelPreference, imageInput: route.imageInput }),
    );
  } catch {
    Object.assign(result, { stoppedAt: stage, reason: "checkSetupFailed" });
  } finally {
    process.chdir(previous);
    if (root) {
      try {
        if ((await realpath(root)) !== root) throw new Error("fixtureChanged");
        await rm(root, { recursive: true, maxRetries: 2 });
      } catch {
        result.cleanup = "incomplete";
      }
    }
  }
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: { live: { type: "boolean" }, provider: { type: "string" }, model: { type: "string" } },
  });
  const { provider, model } = values;
  if (!values.live) {
    emit({
      mode: "dryRun",
      providers: [...cli.keys(), "ollama"],
      capabilities,
      turnsRequested: 0,
      live: "Select --provider and --model with --live and LIVE_PROVIDER_TESTS=1. Up to three model turns may use credits.",
    });
    return;
  }
  if (
    process.env.LIVE_PROVIDER_TESTS !== "1" ||
    !(cli.has(provider) || provider === "ollama") ||
    !model ||
    model === "MODEL_ID" ||
    !/^[A-Za-z0-9~][A-Za-z0-9._:/~-]{0,127}$/u.test(model) ||
    model.includes("..") ||
    model.includes("//")
  ) {
    throw new Error("invalidSelection");
  }
  const result = await live(provider, model);
  emit(result);
  if (result.cleanup || result.stoppedAt || !capabilities.every((key) => result[key] === "verified"))
    process.exitCode = 1;
}

await main().catch(() => {
  emit({ reason: "Name one provider and model. Live checks also require --live and LIVE_PROVIDER_TESTS=1." });
  process.exitCode = 2;
});
