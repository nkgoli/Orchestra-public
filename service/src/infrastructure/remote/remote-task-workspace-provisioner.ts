/** Select and sign project context for an explicitly placed remote Task, register its lease route and request worker materialization. No Git checkout is transferred; unsupported incremental/Git-native modes are refused. */
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  STANDARD_SINGLE_FILE_BYTES,
  createRemoteProjectContextGrant,
  createRemoteProjectPackageManifest,
  normalizeRemoteProjectPath,
  type AgentCapability,
  type RemoteProjectContextCryptography,
  type RemoteProjectContextGrant,
  type RemoteProjectContextPolicy,
  type RemoteProjectPackageManifest,
  type RemoteProjectResourceBudgets,
} from "../../domain/index.js";
import type { PersistentCodingAgentSessionConfig } from "../runtime/index.js";
import type {
  RemoteAgentBackendRoute,
  RemoteWorkerMaterializedFile,
} from "../../ports/index.js";
import type { FileRemoteAgentRouteAuthority } from "./file-remote-agent-route-authority.js";
import type { SecureTcpRemoteAgentBackendTransport } from "./secure-tcp-remote-agent-transport.js";

const CHUNK_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = STANDARD_SINGLE_FILE_BYTES;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 4_096;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const PROTECTED_SEGMENTS = new Set([
  ".git",
  ".orchestra",
  ".coordination",
  ".ssh",
  "node_modules",
  "dist",
  "target",
  "coverage",
]);
const PRIVATE_NAMES = /(?:^|\/)(?:\.env(?:\..*)?|credentials?|secrets?|id_(?:rsa|ed25519)|[^/]+\.(?:pfx|p12|key))$/iu;
const PRIVATE_CONTENT = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[opsu]_[A-Za-z0-9]{30,}|(?:api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_\-]{20,})/u;

export interface RemoteTaskWorkspaceProvisionerOptions {
  readonly organizationId: string;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly executionBackendId: string;
  readonly projectLeadAgentId: string;
  readonly stateRoot: string;
  readonly cryptography: RemoteProjectContextCryptography;
  readonly originSigningPublicKeyPem: string;
  readonly transport: Pick<SecureTcpRemoteAgentBackendTransport, "provisionWorkspace">;
  readonly authority: Pick<FileRemoteAgentRouteAuthority, "register" | "revoke">;
  readonly resolveCapability: (
    config: PersistentCodingAgentSessionConfig,
  ) => Promise<AgentCapability>;
  readonly nowUnixMs?: () => number;
}

export interface ProvisionedRemoteTaskWorkspace {
  readonly cwd: string;
  readonly route: RemoteAgentBackendRoute;
  readonly grant: RemoteProjectContextGrant;
  readonly projectPackage: RemoteProjectPackageManifest;
  release(): Promise<void>;
}

/** Report source selection, placement and provisioning refusals through stable codes. */
export class RemoteTaskWorkspaceProvisionerError extends Error {
  override readonly name = "RemoteTaskWorkspaceProvisionerError";
}

/** Origin-side signed project slicer and encrypted worker materialization lane. */
export class RemoteTaskWorkspaceProvisioner {
  readonly #options: RemoteTaskWorkspaceProvisionerOptions;

  /** Require an absolute provisioning-state root and retain the selected worker, authority and transport dependencies. */
  constructor(options: RemoteTaskWorkspaceProvisionerOptions) {
    if (!isAbsolute(options.stateRoot)) fail("REMOTE_PROVISION_STATE_ROOT_INVALID");
    this.#options = options;
  }

  /** Bind the exact configured capability and Task authority, sign bounded context, register its route, and revoke that route if materialization or state persistence fails. */
  async provision(
    config: PersistentCodingAgentSessionConfig,
  ): Promise<ProvisionedRemoteTaskWorkspace> {
    if (config.authority === undefined) fail("REMOTE_PROVISION_AUTHORITY_MISSING");
    const capability = await this.#options.resolveCapability(config);
    const placement = config.remoteExecution;
    if (
      placement !== undefined &&
      (placement.executionBackendId !== this.#options.executionBackendId ||
        placement.workerNodeId !== this.#options.workerNodeId ||
        placement.workerPeerId !== this.#options.workerPeerId ||
        placement.runtimeId !== capability.runtime.runtimeId ||
        placement.capabilityId !== capability.capabilityId)
    ) fail("REMOTE_PROVISION_PLACEMENT_MISMATCH");
    if (placement?.contextMode === "incremental") {
      fail("REMOTE_INCREMENTAL_CONTEXT_PARENT_NOT_AVAILABLE");
    }
    if (placement?.contextMode === "gitNative") {
      fail("REMOTE_GIT_NATIVE_CAPABILITY_NOT_GRANTED");
    }
    const source = placement === undefined
      ? [discussionContext()]
      : await selectProjectFiles(config.cwd, placement.contextMode, placement.packagePaths ?? []);
    if (source.length === 0) {
      fail("REMOTE_PROVISION_CONTEXT_EMPTY");
    }
    const now = this.#options.nowUnixMs?.() ?? Date.now();
    const leaseId = `lease:${config.authority.attemptId}`;
    const grantId = `grant:${config.authority.attemptId}:1`;
    const manifestId = `project-package:${config.authority.attemptId}:1`;
    const runtimeConfigurationSha256 = digestJson({
      runtimeKind: config.profile.runtimeKind,
      configuredModel: config.profile.target.configuredModel,
      reasoningEffort: config.reasoningEffort ?? null,
      speed: config.speed ?? null,
    });
    const compiled = compileFiles(source);
    const readPaths = placement?.readPaths ?? compiled.files.map(
      ({ normalizedRelativePath }) => normalizedRelativePath,
    );
    if (
      compiled.files.some(
        ({ normalizedRelativePath }) =>
          !readPaths.some((prefix) => pathWithin(normalizedRelativePath, prefix)),
      )
    ) fail("REMOTE_PROVISION_READ_FENCE_EXCEEDED");
    const policyVersion = placement?.policyVersion ?? "remote-discussion-v1";
    const policy = contextPolicy({
      policyVersion,
      workerNodeId: this.#options.workerNodeId,
      baseRepositoryId: placement?.repositoryRef ?? "orchestra-origin-workspace",
      mode: placement?.contextMode ?? "partial",
      readPaths,
      writePaths: placement?.writePaths ?? [],
      now,
    });
    const projectPackage = createRemoteProjectPackageManifest({
      manifest: {
        manifestId,
        organizationId: this.#options.organizationId,
        projectId: config.authority.projectId,
        attemptId: config.authority.attemptId,
        assignmentGeneration: 1,
        workerPeerId: this.#options.workerPeerId,
        runtimeId: capability.runtime.runtimeId,
        leaseId,
        leaseGeneration: 1,
        contextGrantId: grantId,
        contextGrantVersion: 1,
        baseRepositoryId: placement?.repositoryRef ?? "orchestra-origin-workspace",
        baseRevision: placement?.baseRevision ?? digestJson({ discussion: config.authority.projectId }),
        entries: compiled.entries,
        chunkByteLimit: CHUNK_BYTES,
        policyVersion,
      },
      policy,
      cryptography: this.#options.cryptography,
    });
    const budgets = resourceBudgets();
    const grant = createRemoteProjectContextGrant({
      grant: {
        organizationId: this.#options.organizationId,
        projectId: config.authority.projectId,
        taskId: config.authority.taskId,
        workItemId: config.authority.taskId,
        attemptId: config.authority.attemptId,
        assignmentGeneration: 1,
        projectLeadAgentId: this.#options.projectLeadAgentId,
        workerNodeId: this.#options.workerNodeId,
        workerPeerId: this.#options.workerPeerId,
        runtimeId: capability.runtime.runtimeId,
        leaseId,
        leaseGeneration: 1,
        grantId,
        grantVersion: 1,
        parentGrantSha256: null,
        expansionRequestMessageId: null,
        mode: placement?.contextMode ?? "partial",
        contextModeReasonRef:
          placement?.contextModeReasonRef ?? "remote-discussion-no-project-context",
        baseRepositoryId: placement?.repositoryRef ?? "orchestra-origin-workspace",
        baseRevision: placement?.baseRevision ?? digestJson({ discussion: config.authority.projectId }),
        gitAttemptRef: null,
        gitCapabilityRef: null,
        packagePaths: projectPackage.entries.map(({ normalizedRelativePath }) => normalizedRelativePath),
        readPaths,
        writePaths: placement?.writePaths ?? [],
        allowedTools: ["workspace", "process", "browser"],
        allowedNetworkTargets: [],
        secretReferenceIds: [],
        requiredCheckIds: ["task-self-check"],
        actionCapabilities: ["agentBackend:start", "agentBackend:send", "result:submit"],
        taskPacketId: `task-packet:${config.authority.taskId}`,
        taskPacketSha256: digestJson({
          taskId: config.authority.taskId,
          workReceiptId: config.authority.workReceiptId,
          placement: placement ?? null,
        }),
        taskObjectiveRef: `task:${config.authority.taskId}:objective`,
        acceptanceCriterionRefs: [`task:${config.authority.taskId}:acceptance`],
        evidenceRequirementRefs: [`task:${config.authority.taskId}:self-check`],
        artifactPolicy: placement === undefined ? "evidenceOnly" : "workspaceChanges",
        stopConditionRef: `task:${config.authority.taskId}:stop`,
        outputContractRef: `task:${config.authority.taskId}:output`,
        budgets,
        classification: "project",
        residency: "worker-approved",
        deadlineUnixMs: now + ONE_DAY_MS - 1,
        projectPackageManifestId: projectPackage.manifestId,
        projectPackageManifestSha256: projectPackage.manifestSha256,
        policyVersion,
        compilerVersion: "orchestra-remote-provisioner-v1",
        createdAtUnixMs: now,
        expiresAtUnixMs: now + ONE_DAY_MS,
      },
      manifest: projectPackage,
      policy,
      cryptography: this.#options.cryptography,
    });
    const route: RemoteAgentBackendRoute = {
      organizationId: this.#options.organizationId,
      projectId: config.authority.projectId,
      workerNodeId: this.#options.workerNodeId,
      workerPeerId: this.#options.workerPeerId,
      runtimeId: capability.runtime.runtimeId,
      leaseId,
      leaseGeneration: 1,
      contextGrantSha256: grant.grantSha256,
      capabilityId: capability.capabilityId,
      runtimeConfigurationSha256,
    };
    const binding = {
      tenantId: config.authority.tenantId,
      projectId: config.authority.projectId,
      taskId: config.authority.taskId,
      attemptId: config.authority.attemptId,
      workReceiptId: config.authority.workReceiptId,
    };
    const registered = await this.#options.authority.register({
      binding,
      route,
      registeredAt: new Date(now).toISOString(),
    });
    if (registered === "conflict") fail("REMOTE_PROVISION_ROUTE_CONFLICT");
    try {
      const materialized = await this.#options.transport.provisionWorkspace({
        route,
        grant,
        projectPackage,
        files: compiled.files,
        originSigningPublicKeyPem: this.#options.originSigningPublicKeyPem,
      });
      await persistProvisionState(this.#options.stateRoot, {
        route,
        grant,
        projectPackage,
        workspace: materialized,
      });
      return {
        cwd: materialized.workspacePath,
        route,
        grant,
        projectPackage,
        // Release revokes origin authority; it does not delete the worker workspace.
        release: async () => {
          await this.#options.authority.revoke({
            binding,
            revokedAt: new Date(this.#options.nowUnixMs?.() ?? Date.now()).toISOString(),
          });
        },
      };
    } catch (error) {
      await this.#options.authority.revoke({
        binding,
        revokedAt: new Date(now).toISOString(),
      }).catch(() => undefined);
      throw error;
    }
  }
}

interface SelectedFile extends RemoteWorkerMaterializedFile {}

/** Select full-project or explicit package paths with file/byte limits; full-project selection omits recognized private content while explicit selection refuses it. */
async function selectProjectFiles(
  root: string,
  mode: "partial" | "fullProject" | "gitNative" | "incremental",
  packagePaths: readonly string[],
): Promise<readonly SelectedFile[]> {
  if (!isAbsolute(root)) fail("REMOTE_PROVISION_PROJECT_ROOT_INVALID");
  if (mode === "gitNative") return [];
  const resolvedRoot = await realpath(root);
  const candidates = mode === "fullProject"
    ? await walk(resolvedRoot, resolvedRoot)
    : (
        await Promise.all(
          packagePaths.map(async (path) => {
            const normalized = normalizeRemoteProjectPath(path);
            const absolute = resolve(resolvedRoot, ...normalized.split("/"));
            assertContained(resolvedRoot, absolute);
            const metadata = await lstat(absolute);
            if (metadata.isSymbolicLink()) fail("REMOTE_PROVISION_SYMLINK_DENIED");
            return metadata.isDirectory()
              ? walk(resolvedRoot, absolute)
              : [absolute];
          }),
        )
      ).flat();
  const unique = [...new Set(candidates)].sort();
  if (unique.length > MAX_FILES) fail("REMOTE_PROVISION_FILE_LIMIT");
  const files: SelectedFile[] = [];
  let total = 0;
  for (const absolute of unique) {
    const normalizedRelativePath = relative(resolvedRoot, absolute).split(sep).join("/");
    normalizeRemoteProjectPath(normalizedRelativePath);
    if (PRIVATE_NAMES.test(normalizedRelativePath)) {
      if (mode === "fullProject") continue;
      fail("REMOTE_PROVISION_PRIVATE_FILE_DENIED");
    }
    const metadata = await lstat(absolute);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_FILE_BYTES) {
      fail("REMOTE_PROVISION_FILE_INVALID");
    }
    const bytes = await readFile(absolute);
    if (looksPrivate(bytes)) {
      if (mode === "fullProject") continue;
      fail("REMOTE_PROVISION_SECRET_SCAN_FAILED");
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) fail("REMOTE_PROVISION_TOTAL_LIMIT");
    files.push({
      normalizedRelativePath,
      bytes: new Uint8Array(bytes),
      executable: (metadata.mode & 0o111) !== 0,
      classification: "project",
    });
  }
  return files;
}

/** Traverse regular files in stable name order, skipping protected directory names and observed symbolic links. */
async function walk(root: string, directory: string): Promise<string[]> {
  assertContained(root, directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (PROTECTED_SEGMENTS.has(entry.name.toLowerCase())) continue;
    const absolute = join(directory, entry.name);
    assertContained(root, absolute);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...await walk(root, absolute));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}

/** Provide a fixed context marker for remote discussion without disclosing project source files. */
function discussionContext(): SelectedFile {
  const bytes = Buffer.from(
    "This is an Orchestra-managed discussion workspace. No project files were disclosed.\n",
    "utf8",
  );
  return {
    normalizedRelativePath: "ORCHESTRA_REMOTE_DISCUSSION.md",
    bytes: new Uint8Array(bytes),
    executable: false,
    classification: "project",
  };
}

/** Describe selected bytes with whole-file and ordered one-MiB chunk digests while retaining file mode/classification metadata. */
function compileFiles(files: readonly SelectedFile[]): {
  readonly entries: RemoteProjectPackageManifest["entries"];
  readonly files: readonly SelectedFile[];
} {
  return {
    entries: files.map((file) => {
      const chunks: string[] = [];
      for (let offset = 0; offset < file.bytes.byteLength; offset += CHUNK_BYTES) {
        chunks.push(digest(file.bytes.slice(offset, offset + CHUNK_BYTES)));
      }
      return {
        normalizedRelativePath: file.normalizedRelativePath,
        byteLength: file.bytes.byteLength,
        contentSha256: digest(file.bytes),
        chunkSha256: chunks,
        executable: file.executable,
        classification: file.classification,
      };
    }),
    files,
  };
}

/** Compile the selected worker, repository, path fences and fixed action/resource limits into the signed-context admission policy. */
function contextPolicy(input: {
  readonly policyVersion: string;
  readonly workerNodeId: string;
  readonly baseRepositoryId: string;
  readonly mode: "partial" | "fullProject" | "gitNative" | "incremental";
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly now: number;
}): RemoteProjectContextPolicy {
  return {
    policyVersion: input.policyVersion,
    allowedModes: [input.mode],
    allowedRepositoryIds: [input.baseRepositoryId],
    allowedClassifications: ["project"],
    allowedResidencies: ["worker-approved"],
    allowedWorkerNodeIds: [input.workerNodeId],
    allowedReadPathPrefixes: input.readPaths,
    allowedWritePathPrefixes: input.writePaths,
    allowedTools: ["workspace", "process", "browser"],
    allowedNetworkTargets: [],
    allowedSecretReferenceIds: [],
    allowedCheckIds: ["task-self-check"],
    allowedActionCapabilities: ["agentBackend:start", "agentBackend:send", "result:submit"],
    allowedArtifactPolicies: ["evidenceOnly", "workspaceChanges", "projectOutput"],
    maximumBudgets: resourceBudgets(),
    maximumDeadlineUnixMs: input.now + ONE_DAY_MS,
    maximumFileCount: MAX_FILES,
    maximumFileBytes: MAX_FILE_BYTES,
    maximumTotalBytes: MAX_TOTAL_BYTES,
    maximumChunkBytes: CHUNK_BYTES,
  };
}

/** Return the provisioner’s declared duration, token, storage, transfer and spending ceilings; enforcement belongs to the receiving runtime. */
function resourceBudgets(): RemoteProjectResourceBudgets {
  return {
    inputTokenLimit: 2_000_000,
    outputTokenLimit: 2_000_000,
    durationLimitMs: ONE_DAY_MS,
    cpuTimeLimitMs: ONE_DAY_MS,
    memoryLimitBytes: 64 * 1024 * 1024 * 1024,
    diskLimitBytes: 4 * 1024 * 1024 * 1024,
    transferLimitBytes: MAX_TOTAL_BYTES,
    resultLimitBytes: MAX_TOTAL_BYTES,
    monetaryCurrency: "USD",
    monetaryDecimalLimit: "1000.00",
  };
}

/** Persist grant, package and materialization metadata under a project/lease-derived filename using temporary-file replacement. */
async function persistProvisionState(root: string, state: object): Promise<void> {
  await mkdir(root, { recursive: true });
  const record = state as { readonly route: RemoteAgentBackendRoute };
  const name = createHash("sha256")
    .update(`${record.route.projectId}\0${record.route.leaseId}`, "utf8")
    .digest("hex");
  const path = join(root, `${name}.json`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

/** Scan the first two MiB of non-NUL content for known secret patterns; this is not a complete secret detector. */
function looksPrivate(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.includes(0)) return false;
  return PRIVATE_CONTENT.test(Buffer.from(bytes).toString("utf8", 0, Math.min(bytes.byteLength, 2 * 1024 * 1024)));
}

/** Reject absolute or parent-prefixed relative paths outside the selected root. */
function assertContained(root: string, candidate: string): void {
  const relativePath = relative(root, candidate);
  if (relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) return;
  fail("REMOTE_PROVISION_PATH_ESCAPE");
}

/** Match an exact path or slash-delimited descendant, with dot representing the whole admitted root. */
function pathWithin(path: string, prefix: string): boolean {
  return prefix === "." || path === prefix || path.startsWith(`${prefix}/`);
}

/** Hash selected bytes using the prefixed SHA-256 spelling required by package manifests. */
function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Bind runtime/task metadata to its exact JSON serialization. */
function digestJson(value: unknown): string {
  return digest(Buffer.from(JSON.stringify(value), "utf8"));
}

/** Raise a typed provisioning failure without embedding selected source bytes. */
function fail(code: string): never {
  throw new RemoteTaskWorkspaceProvisionerError(code);
}
