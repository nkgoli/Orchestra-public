// Verifies project registry creation, source selection, switching, and cancellation.
import { it, expect, vi } from "vitest";
import { ProjectRegistryClient } from "../project-registry.js";
import { parseProjectTeamPreview } from "@orchestra/schemas/wire/records";
import { createDefaultTeam } from "../../core/project-team.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { webcrypto } from "node:crypto";
import { createProjectWorkspaceFilesClient } from "../project-workspace-files.js";
import { ProjectGitHubClient } from "../project-github.js";
import { GITHUB_OPERATIONS, validateProjectGitHubProjection, validateGitHubCliAccount } from "../../core/project-github.js";
import { validateProjectWorkspaceBranches } from "../../core/project-workspace-files.js";
import { ProjectGitUpstreamClient } from "../project-git-upstream.js";
import { validateProjectGitWorkspaceResponse, type ProjectGitWorkspaceProjection } from "../../core/project-git-upstream.js";
import { diagnosticContext } from "../service-request-error.js";
import { parseProjectCreationProgress } from "../../core/project-creation-progress.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "project-registry-session-token-0001",
  contractVersion: "1.0.0",
  serviceVersion: "1.0.0",
  instanceId: "instance-1",
};

/** Builds the source-workspace selection used by project setup. */ function sourceWorkspace(projectId: string): ProjectGitWorkspaceProjection {
  return { projectId, repositoryId: `repository:${projectId}`, repositoryGeneration: 1, version: 1, mode: "managed", sourceKind: "git",
    integrationRef: `refs/heads/orchestra/${"a".repeat(64)}`, initialCommit: "a".repeat(40), headCommit: "a".repeat(40),
    upstream: { status: "missing", refs: [], version: 0 } };
}

/** Builds a project-registry snapshot with stable revision defaults. */ function registry() {
  return {
    id: "projects:user:owner",
    tenantId: "tenant-local",
    subjectId: "user:owner",
    version: 2,
    projects: [
      {
        id: "project-one",
        name: "Project One",
        organization: "Local",
        environment: "Development",
        dataClassification: "local",
        definitionSchemaVersion: 1,
        team: {
          manager: {
            id: "agent-maya",
            name: "Maya",
            role: "Project Manager",
            color: "#7ea8ee",
            runtimeKind: "codex-cli" as const,
            configuredModel: "gpt-5.6-sol",
            configuredReasoningEffort: "xhigh" as const,
            configuredSpeed: "fast" as const,
            executionBackendId: "openclaw-gateway",
            providerProfileId: "provider-profile:codex-work",
          },
          consultants: [],
        },
        revision: 2,
        createdAt: "2026-07-28T00:00:00.000Z",
        updatedAt: "2026-07-28T00:01:00.000Z",
      },
    ],
  };
}

/** Builds the HTTP response returned by the fixture transport. */ function response(value: unknown): Response {
  const bytes = JSON.stringify(value);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-length": String(new TextEncoder().encode(bytes).byteLength),
    },
  });
}

it("UI-157/NFR-MNT-001: project-registry scenario", async () => {
  await assertUICase("FR-GIT-001/UI-106: folder open uses the returned project identity and validates folder labels", async () => {
    const state = registry();
    const fetchPort = vi.fn().mockResolvedValueOnce(response({ registry: state, projectId: state.projects[0]!.id, created: false }))
      .mockResolvedValueOnce(response({ label: "Orchestra workspace" }))
      .mockResolvedValueOnce(response({ registry: state, projectId: "missing", created: true }))
      .mockResolvedValueOnce(response({ label: "C:\\private\\source" }));
    const client = new ProjectRegistryClient(bootstrap, fetchPort);
    const project = { id: "fallback-id", name: "Folder", organization: "Local", environment: "Development", dataClassification: "local",
      definitionSchemaVersion: 1, team: { consultants: [] } };
    const result = await client.openFolder(project, { selectionId: "selection:folder" }, 2, "open:folder");
    expect(result.project.id).toBe(state.projects[0]!.id);
    expect(result.created).toBe(false);
    expect(new URL(String(fetchPort.mock.calls[0]![0])).pathname).toBe("/projects/open-folder");
    expect(JSON.parse(String(fetchPort.mock.calls[0]![1]?.body))).toEqual({ project, workspace: { selectionId: "selection:folder" }, expectedVersion: 2, idempotencyKey: "open:folder" });
    expect(await client.readFolder(result.project.id)).toEqual({ label: "Orchestra workspace" });
    await expect(client.openFolder(project, { selectionId: "selection:folder" }, 2, "invalid")).rejects.toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
    await expect(client.readFolder(result.project.id)).rejects.toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
    for (const code of ["PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS", "PROJECT_GIT_SECRET_MATERIAL", "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS: private text"]) {
      const rejecting = new ProjectRegistryClient(bootstrap, vi.fn(async () => new Response(JSON.stringify({ code }), { status: 409 })));
      await expect(rejecting.openFolder(project, { selectionId: "selection:folder" }, 2, "conflict"))
        .rejects.toThrow(code.includes(":") ? "PROJECT_REGISTRY_REQUEST_FAILED" : code);
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-328/UI-106: rename sends the trimmed name with the registry version and idempotency key", async () => {
    const renamed = { ...registry(), version: 3, projects: [{ ...registry().projects[0]!, name: "Renamed project" }] };
    const fetchPort = vi.fn().mockResolvedValueOnce(response({ registry: renamed }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "PROJECT_REGISTRY_VERSION_CONFLICT" }), { status: 409 }));
    const client = new ProjectRegistryClient(bootstrap, fetchPort);
    const result = await client.rename("project-one", "Renamed project", 2, "rename:key");
    expect(result.projects[0]?.name).toBe("Renamed project");
    const [url, init] = fetchPort.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe("/projects/project-one/name");
    expect(init?.method).toBe("PUT");
    expect(init?.headers).toMatchObject({ "x-orchestra-session": bootstrap.sessionAuthorization });
    expect(JSON.parse(String(init?.body))).toEqual({ name: "Renamed project", expectedVersion: 2, idempotencyKey: "rename:key" });
    await expect(client.rename("project-one", "Stale name", 2, "rename:stale")).rejects.toThrow();
  }, { before: [], after: [] });
  await assertUICase("FR-RUNTIME-006/UI-157: saved provider-native model IDs survive client loading", async () => {
    for (const [runtimeKind, configuredModel] of [["openrouter-api", "~deepseek/deepseek-pro-latest"], ["claude-code-cli", "sonnet[1m]"]]) {
      const saved = registry();
      const manager = { ...saved.projects[0]!.team.manager, runtimeKind, configuredModel };
      const source = { ...saved, projects: [{ ...saved.projects[0]!, team: { manager, consultants: [] } }] };
      const client = new ProjectRegistryClient(bootstrap, vi.fn().mockResolvedValue(response({ registry: source })));
      expect((await client.load()).projects[0]?.team.manager).toEqual(manager);
    }
  }, { before: [], after: [] });
  await assertUICase("UI-106/120: creation reports real steps while pending and stops polling on its receipt", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (response: Response) => void;
      let stage: unknown = { stage: "inspecting" };
      const request = new Promise<Response>((resolve) => { finish = resolve; });
      const fetchPort = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === "POST") return request;
        expect(init?.headers).toMatchObject({ "x-orchestra-session": bootstrap.sessionAuthorization });
        return new Response(JSON.stringify({ progress: stage }));
      });
      const observe = vi.fn();
      const client = new ProjectRegistryClient(bootstrap, fetchPort);
      let acknowledged = false;
      const creating = client.create(registry().projects[0]!, 2, "creation-key", undefined, undefined, observe)
        .then((result) => { acknowledged = true; return result; });
      await vi.advanceTimersByTimeAsync(0);
      expect((fetchPort.mock.calls[1]![0] as URL).pathname).toBe("/projects/project-one/creation-progress/creation-key");
      expect(observe).toHaveBeenLastCalledWith({ stage: "inspecting" });
      stage = { stage: "checking", completedFiles: 7, totalFiles: 20 };
      await vi.advanceTimersByTimeAsync(750);
      expect(observe).toHaveBeenLastCalledWith(stage);
      stage = { stage: "complete" };
      await vi.advanceTimersByTimeAsync(750);
      expect(acknowledged).toBe(false);
      finish(new Response(JSON.stringify({ registry: registry() }), { status: 201 }));
      expect((await creating).version).toBe(2);
      const count = fetchPort.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchPort).toHaveBeenCalledTimes(count);
      expect(fetchPort.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("UI-106/NFR-REL-003: progress loss, timeout and late reads never retry or replace the creation result", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (response: Response) => void;
      let late!: (response: Response) => void;
      let readSignal: AbortSignal | undefined;
      const request = new Promise<Response>((resolve) => { finish = resolve; });
      const read = new Promise<Response>((resolve) => { late = resolve; });
      let reads = 0;
      const fetchPort = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === "POST") return request;
        if (++reads === 1) throw new Error("read unavailable");
        readSignal = init?.signal ?? undefined;
        return read;
      });
      const observe = vi.fn();
      const creating = new ProjectRegistryClient(bootstrap, fetchPort).create(registry().projects[0]!, 2, "key", undefined, undefined, observe);
      const outcome = creating.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(observe).toHaveBeenLastCalledWith(null);
      await vi.advanceTimersByTimeAsync(750);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readSignal?.aborted).toBe(true);
      expect(reads).toBe(2);
      finish(new Response(JSON.stringify({ code: "PROJECT_GIT_SECRET_MATERIAL" }), { status: 409 }));
      expect(await outcome).toMatchObject({ message: "PROJECT_GIT_SECRET_MATERIAL" });
      const count = observe.mock.calls.length;
      late(new Response(JSON.stringify({ progress: { stage: "complete" } })));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(observe).toHaveBeenCalledTimes(count);
      expect(fetchPort.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("UI-106: disposing a progress observer leaves the exact pending command intact", async () => {
    vi.useFakeTimers();
    try {
      const observation = new AbortController();
      let finish!: (response: Response) => void;
      const request = new Promise<Response>((resolve) => { finish = resolve; });
      const fetchPort = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) =>
        init?.method === "POST" ? request : new Response(JSON.stringify({ progress: { stage: "inspecting" } })));
      const observe = vi.fn();
      const creating = new ProjectRegistryClient(bootstrap, fetchPort).create(registry().projects[0]!, 2, "key", undefined, undefined, observe, observation.signal);
      await vi.advanceTimersByTimeAsync(0);
      observation.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchPort).toHaveBeenCalledTimes(2);
      expect(fetchPort.mock.calls[0]![1]?.signal).toBeUndefined();
      finish(new Response(JSON.stringify({ registry: registry() }), { status: 201 }));
      expect((await creating).version).toBe(2);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("UI-106/NFR-SEC-001: progress validation rejects impossible counts and private fields; future stages stay unknown", () => {
    expect(parseProjectCreationProgress({ progress: null })).toBeNull();
    expect(parseProjectCreationProgress({ progress: { stage: "future-stage" } })).toBeNull();
    expect(parseProjectCreationProgress({ progress: { stage: "checking", completedFiles: 0, totalFiles: 0 } })).toEqual({ stage: "checking", completedFiles: 0, totalFiles: 0 });
    for (const progress of [undefined, { stage: "checking" }, { stage: "checking", completedFiles: 2, totalFiles: 1 },
      { stage: "checking", completedFiles: -1, totalFiles: 1 }, { stage: "checking", completedFiles: 1.5, totalFiles: 2 },
      { stage: "checking", completedFiles: 0, totalFiles: 10001 }, { stage: "checking", completedFiles: 0, totalFiles: 1, path: "private" },
      { stage: "inspecting", details: "private" }, { stage: "inspecting", completedFiles: 2 }]) {
      expect(() => parseProjectCreationProgress({ progress })).toThrow("PROJECT_CREATION_PROGRESS_INVALID");
    }
  }, { before: [], after: [] });
  await assertUICase("UI-159/160: project-folder paging and reads retain a content revision distinct from Git", async () => {
    vi.stubGlobal("crypto", webcrypto);
    try {
      const revision = `folder:${"a".repeat(64)}`;
      // ADR-336: a size is a label, so a 40 MiB asset is listed like any other file.
      const tree = { commitSha: revision, entries: Array.from({ length: 501 }, (_, index) =>
        ({ path: `file-${index}.txt`, kind: "file", objectId: "b".repeat(64), sizeBytes: index === 1 ? 40 * 1_048_576 : 4 })) };
      const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(tree)).mockResolvedValueOnce(Response.json(tree))
        .mockResolvedValueOnce(new Response("file", { headers: { "content-type": "application/octet-stream" } }));
      const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort), signal = new AbortController().signal;
      const first = await client.listFolderDirectory!({ projectId: "project:one", relativePath: "", signal });
      expect(first.entries).toHaveLength(500);
      expect((fetchPort.mock.calls[0]![0] as URL).pathname).toContain("/workspace/folder/tree");
      const next = await client.listDirectory({ projectId: "project:one", relativePath: "", workspaceRevision: revision, cursor: first.nextCursor, signal });
      expect(next.entries).toHaveLength(1);
      expect((fetchPort.mock.calls[1]![0] as URL).searchParams.get("revision")).toBe(revision);
      expect((await client.readFile({ projectId: "project:one", relativePath: "file-0.txt", workspaceRevision: revision, signal })).content).toBe("file");
      expect((fetchPort.mock.calls[2]![0] as URL).pathname).toContain("/workspace/folder/file");
      fetchPort.mockResolvedValueOnce(Response.json({ status: 409, code: "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" },
        { status: 409, headers: { "content-type": "application/problem+json" } }));
      await expect(client.readFile({ projectId: "project:one", relativePath: "file-0.txt", workspaceRevision: revision, signal })).rejects.toThrow("REVISION_UNAVAILABLE");
      fetchPort.mockResolvedValueOnce(Response.json({ status: 409, code: "PROJECT_GIT_FILE_HIDDEN" },
        { status: 409, headers: { "content-type": "application/problem+json" } }));
      await expect(client.readFile({ projectId: "project:one", relativePath: "file-0.txt", workspaceRevision: revision, signal })).rejects.toThrow("PROJECT_WORKSPACE_FILE_HIDDEN");
    } finally { vi.unstubAllGlobals(); }
  }, { before: [], after: [] });
  await assertUICase("FR-GIT-006: CLI auth binds exact observed identity without a token, MCP configuration or account fallback", async () => {
    const account = { status: "available", accountId: "123", accountLogin: "Existing-User" } as const;
    const connected = { projectId: "project:one", version: 1, status: "connected", repository: { owner: "owner", name: "repo" },
      authentication: "githubCli", accountId: account.accountId, accountLogin: account.accountLogin, operations: [...GITHUB_OPERATIONS] } as const;
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(Response.json(connected));
    const client = new ProjectGitHubClient(bootstrap, fetchPort);
    const signal = new AbortController().signal;
    expect(await client.cliAccount("project:one", signal)).toEqual(account);
    expect((fetchPort.mock.calls[0]![0] as URL).pathname).toBe("/projects/project%3Aone/github/cli-account");
    expect(fetchPort.mock.calls[0]![1]).toMatchObject({ method: "GET", signal, credentials: "omit", cache: "no-store", redirect: "error",
      headers: { "X-Orchestra-Session": bootstrap.sessionAuthorization } });
    const input = { repository: connected.repository, expectedVersion: 0, idempotencyKey: "github:cli:connect", authentication: "githubCli" as const,
      accountId: account.accountId, accountLogin: account.accountLogin };
    expect(await client.connect("project:one", input, signal)).toEqual(connected);
    expect(JSON.parse(String(fetchPort.mock.calls[1]![1]!.body))).toEqual(input);
    for (const invalid of [{ ...input, credentialRef: "not-allowed" }, { ...input, vaultVersion: 1 }, { ...input, accountId: "0" },
      { ...input, accountId: "1".repeat(33) }, { ...input, accountLogin: "user\nsecret" }, { ...input, authentication: "oauth" }]) {

      expect(() => client.connect("project:one", invalid as typeof input)).toThrow("PROJECT_GITHUB_CONTRACT_INVALID");
    }
    for (const invalid of [{ ...connected, credentialRef: "not-allowed" }, { ...connected, vaultVersion: 1 },
      { ...connected, authentication: undefined }, { ...connected, accountLogin: undefined }, { ...connected, status: "disconnected" }]) {

      expect(() => validateProjectGitHubProjection(invalid, "project:one")).toThrow("PROJECT_GITHUB_CONTRACT_INVALID");
    }
    expect(validateProjectGitHubProjection({ ...connected, status: "credentialUnavailable", operations: [] }, "project:one").accountId).toBe("123");
    expect(validateGitHubCliAccount({ status: "loginRequired" })).toEqual({ status: "loginRequired" });
    expect(validateGitHubCliAccount({ status: "unavailable" })).toEqual({ status: "unavailable" });
    for (const invalid of [{ ...account, token: "private" }, { ...account, accountId: 123 }, { ...account, accountLogin: undefined },
      { status: "loginRequired", accountId: "123" }, { status: "available" }]) expect(() => validateGitHubCliAccount(invalid)).toThrow();
    const aborted = new AbortController(); aborted.abort();
    await expect(client.cliAccount("project:one", aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchPort).toHaveBeenCalledTimes(2);
  }, { before: [], after: [] });
  await assertUICase("FR-GIT-001/UI-159/160: branch observations preserve order and immutable coordinates with bounded closed responses", async () => {
    const branches = [
      { kind: "integrated", name: "main", commitSha: "a".repeat(40) },
      { kind: "candidate", name: "feature/work", commitSha: "c".repeat(40) },
      { kind: "candidate", name: "feature/work", commitSha: "b".repeat(40) },
      { kind: "source", name: "refs/remotes/origin/main", commitSha: "d".repeat(64) },
    ];
    const fetchPort = vi.fn<typeof fetch>(async () => response({ branches }));
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    const signal = new AbortController().signal;
    expect(await client.listBranches!({ projectId: "project:one", signal })).toEqual({ branches });
    expect((fetchPort.mock.calls[0]![0] as URL).href).toBe("http://127.0.0.1:49152/projects/project%3Aone/workspace/branches");
    expect(fetchPort.mock.calls[0]![1]).toMatchObject({ method: "GET", signal, credentials: "omit", cache: "no-store", redirect: "error" });
    expect(fetchPort.mock.calls[0]![1]?.body).toBeUndefined();
    for (const invalid of [{ branches, token: "not-allowed" }, { branches: [branches[0], branches[0]] },
      { branches: [{ ...branches[0], name: "C:\\private" }] }, { branches: [{ ...branches[0], commitSha: "HEAD" }] },
      { branches: [{ ...branches[0], name: "x".repeat(257) }] }, { branches: [{ ...branches[0], kind: "live" }] },
      { branches: [{ ...branches[0], kind: "source" }] }, { branches: Array(2_002).fill(branches[0]) }]) {

      expect(() => validateProjectWorkspaceBranches(invalid)).toThrow("PROJECT_WORKSPACE_BRANCHES_INVALID");
    }
    expect(validateProjectWorkspaceBranches({ branches: [] })).toEqual({ branches: [] });
    const aborted = new AbortController(); aborted.abort();
    await expect(client.listBranches!({ projectId: "project:one", signal: aborted.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchPort).toHaveBeenCalledOnce();
  }, { before: [], after: [] });
  await assertUICase("FR-GIT-006/UI-168: GitHub client preserves exact scope, protected metadata, command fences and replay versions", async () => {
    const disconnected = { projectId: "project:one", version: 0, status: "disconnected", operations: [] };
    const connected = { ...disconnected, version: 1, status: "connected", repository: { owner: "owner", name: "repo" },
      credentialRef: "12345678-1234-4234-8234-123456789abc", vaultVersion: 1, operations: [...GITHUB_OPERATIONS] };
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(disconnected)).mockResolvedValueOnce(Response.json(connected))
      .mockResolvedValueOnce(Response.json({ ...connected, version: 3 })).mockResolvedValueOnce(Response.json({ ...disconnected, version: 4 }));
    const client = new ProjectGitHubClient(bootstrap, fetchPort);
    expect(fetchPort).not.toHaveBeenCalled();
    const controller = new AbortController();
    expect(await client.load("project:one", controller.signal)).toEqual(disconnected);
    const input = { expectedVersion: 0, idempotencyKey: "github:connect:exact", repository: { owner: "Owner", name: "Repo" }, credentialRef: connected.credentialRef, vaultVersion: 1 };
    expect(await client.connect("project:one", input)).toEqual(connected);
    expect((await client.connect("project:one", input)).version).toBe(3);
    expect(await client.disconnect("project:one", { expectedVersion: 3, idempotencyKey: "github:disconnect:exact" })).toEqual({ ...disconnected, version: 4 });

    expect(fetchPort.mock.calls.map(([url]) => (url as URL).pathname)).toEqual([
      "/projects/project%3Aone/github", "/projects/project%3Aone/github/connect", "/projects/project%3Aone/github/connect", "/projects/project%3Aone/github/disconnect",
    ]);
    const request = fetchPort.mock.calls[1]![1]!;
    expect(request).toMatchObject({ method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
      headers: { "X-Orchestra-Session": bootstrap.sessionAuthorization, "Idempotency-Key": input.idempotencyKey, "Content-Type": "application/json" } });
    expect(JSON.parse(String(request.body))).toEqual({ ...input, repository: connected.repository });
    expect(fetchPort.mock.calls[2]![1]!.body).toBe(request.body);
    expect(fetchPort.mock.calls[0]![1]!.signal).toBe(controller.signal);
    expect(fetchPort.mock.calls[0]![1]!.body).toBeUndefined();
    const invalidInputs = [
      { ...input, token: "not-permitted" }, { ...input, credentialRef: "not-vault-metadata" }, { ...input, vaultVersion: 0 },
      { ...input, expectedVersion: -1 }, { ...input, idempotencyKey: "line\nbreak" }, { ...input, repository: { owner: "https://github.com", name: "repo" } },
      { ...input, repository: { owner: "owner", name: "repo.git" } }, { ...input, repository: { owner: "owner", name: ".." } },
    ];
    for (const value of invalidInputs) expect(() => client.connect("project:one", value)).toThrow("PROJECT_GITHUB_CONTRACT_INVALID");
    expect(fetchPort).toHaveBeenCalledTimes(4);
    for (const serviceBaseUrl of ["https://127.0.0.1:49152/", "http://localhost:49152/", "http://127.0.0.1:49152/path", "http://user@127.0.0.1:49152/"]) {

      expect(() => new ProjectGitHubClient({ ...bootstrap, serviceBaseUrl }, fetchPort)).toThrow();
    }
    for (const value of [
      { ...connected, projectId: "another-project" }, { ...connected, token: "not-permitted" },
      { ...connected, operations: ["workflowDispatch"] }, { ...connected, operations: ["repositoryRead", "repositoryRead"] },
      { ...connected, version: -1 }, { ...connected, repository: { owner: "Owner", name: "repo" } },
      { ...connected, vaultVersion: undefined }, { ...connected, status: "disconnected" }, { ...connected, status: "credentialUnavailable" },
      { ...disconnected, status: "connected" },
    ]) expect(() => validateProjectGitHubProjection(value, "project:one")).toThrow("PROJECT_GITHUB_CONTRACT_INVALID");
    expect(validateProjectGitHubProjection({ ...connected, status: "credentialUnavailable", operations: [] }, "project:one").status).toBe("credentialUnavailable");
    expect(validateProjectGitHubProjection({ ...disconnected, status: "unavailable", notice: "Native gateway unavailable." }, "project:one").status).toBe("unavailable");
    const stale = new ProjectGitHubClient(bootstrap, vi.fn(async () => Response.json(disconnected)));
    await expect(stale.connect("project:one", input)).rejects.toThrow("PROJECT_GITHUB_STALE_RESPONSE");
    const refused = new ProjectGitHubClient(bootstrap, vi.fn(async () => new Response("not shown", { status: 409 })));
    await expect(refused.connect("project:one", input)).rejects.toThrow("PROJECT_GITHUB_CONFLICT");
    const tooLarge = new ProjectGitHubClient(bootstrap, vi.fn(async () => new Response(" ".repeat(32 * 1024 + 1), { headers: { "content-type": "application/json" } })));
    await expect(tooLarge.load("project:one")).rejects.toThrow("PROJECT_GITHUB_RESPONSE_TOO_LARGE");
    const malformed = new ProjectGitHubClient(bootstrap, vi.fn(async () => new Response("not json", { headers: { "content-type": "application/json" } })));
    await expect(malformed.load("project:one")).rejects.toThrow("PROJECT_GITHUB_RESPONSE_INVALID");
  }, { before: [], after: [] });
  await assertUICase("FR-GIT-001/004/006: local source client preserves opaque selection, exact coordinates and authenticated read-only status", async () => {
    const missing = sourceWorkspace("project:one");
    const connected = { ...missing, upstream: { status: "connected", version: 0, refs: [
      { sourceRef: "refs/remotes/origin/main", commitSha: "b".repeat(40) },
      { sourceRef: "refs/heads/main", commitSha: "a".repeat(40) },
    ] } } as const;
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ workspace: missing }))
      .mockResolvedValueOnce(Response.json({ workspace: connected })).mockResolvedValueOnce(Response.json({ workspace: null }));
    const client = new ProjectGitUpstreamClient(bootstrap, fetchPort);
    const signal = new AbortController().signal;
    expect(fetchPort).not.toHaveBeenCalled();
    expect(await client.load("project:one", signal)).toEqual(missing);
    const input = { selectionId: "workspace-selection:opaque", repositoryId: missing.repositoryId, repositoryGeneration: missing.repositoryGeneration };
    expect(await client.connect("project:one", input, signal)).toEqual(connected);
    expect(await client.load("project:one")).toBeNull();

    expect(fetchPort.mock.calls.map(([url]) => (url as URL).pathname)).toEqual([
      "/projects/project%3Aone/workspace", "/projects/project%3Aone/workspace/upstream/connect", "/projects/project%3Aone/workspace",
    ]);
    expect(fetchPort.mock.calls[0]![1]).toMatchObject({ method: "GET", signal, cache: "no-store", credentials: "omit", redirect: "error" });
    expect(fetchPort.mock.calls[0]![1]!.body).toBeUndefined();
    expect(fetchPort.mock.calls[1]![1]).toMatchObject({ method: "POST", signal, cache: "no-store", credentials: "omit", redirect: "error" });
    expect(JSON.parse(String(fetchPort.mock.calls[1]![1]!.body))).toEqual(input);
    const headers = new Headers(fetchPort.mock.calls[1]![1]!.headers);
    expect(headers.get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");
    for (const value of [
      { ...input, selectedPath: "C:\\private\\source" }, { ...input, url: "https://not-a-source.example" },
      { ...input, selectionId: "../selection" }, { ...input, repositoryId: "repo/path" },
      { ...input, repositoryGeneration: 0 }, { ...input, repositoryGeneration: 1.1 }, { ...input, selectionId: "a".repeat(129) },
    ]) expect(() => client.connect("project:one", value)).toThrow("PROJECT_GIT_UPSTREAM_CONTRACT_INVALID");
    await expect(client.load("../project")).rejects.toThrow("PROJECT_GIT_UPSTREAM_CONTRACT_INVALID");
    const cancelled = new AbortController(); cancelled.abort();
    await expect(client.load("project:one", cancelled.signal)).rejects.toThrow();
    expect(fetchPort).toHaveBeenCalledTimes(3);
    for (const serviceBaseUrl of ["https://127.0.0.1:49152/", "http://localhost:49152/", "http://127.0.0.1:49152/path", "http://user@127.0.0.1:49152/", "http://127.0.0.1:49152/?query=1"]) {

      expect(() => new ProjectGitUpstreamClient({ ...bootstrap, serviceBaseUrl }, fetchPort)).toThrow("PROJECT_GIT_UPSTREAM_BOOTSTRAP_INVALID");
    }
    const wrongRepository = new ProjectGitUpstreamClient(bootstrap, vi.fn(async () => Response.json({ workspace: { ...connected, repositoryId: "repository:other" } })));
    await expect(wrongRepository.connect("project:one", input)).rejects.toThrow("PROJECT_GIT_UPSTREAM_CONNECTION_UNCONFIRMED");
    const wrongGeneration = new ProjectGitUpstreamClient(bootstrap, vi.fn(async () => Response.json({ workspace: { ...connected, repositoryGeneration: 2 } })));
    await expect(wrongGeneration.connect("project:one", input)).rejects.toThrow("PROJECT_GIT_UPSTREAM_CONNECTION_UNCONFIRMED");
    const noWorkspace = new ProjectGitUpstreamClient(bootstrap, vi.fn(async () => Response.json({ workspace: null })));
    await expect(noWorkspace.connect("project:one", input)).rejects.toThrow("PROJECT_GIT_UPSTREAM_CONNECTION_UNCONFIRMED");
    const refused = new ProjectGitUpstreamClient(bootstrap, vi.fn(async () => new Response("private body", { status: 409, headers: { "x-request-id": "request:source", "x-correlation-id": "correlation:source" } })));
    await expect(refused.connect("project:one", input)).rejects.toMatchObject({ message: "PROJECT_GIT_UPSTREAM_CONFLICT", requestId: "request:source", correlationId: "correlation:source" });
    for (const [response, code] of [
      [new Response("private body", { status: 500 }), "PROJECT_GIT_UPSTREAM_REQUEST_REFUSED"],
      [new Response("not json", { headers: { "content-type": "text/plain" } }), "PROJECT_GIT_UPSTREAM_RESPONSE_INVALID"],
      [new Response("not json", { headers: { "content-type": "application/json" } }), "PROJECT_GIT_UPSTREAM_RESPONSE_INVALID"],
      [new Response(" ".repeat(64 * 1024 + 1), { headers: { "content-type": "application/json" } }), "PROJECT_GIT_UPSTREAM_RESPONSE_TOO_LARGE"],
      [Response.json({ workspace: { ...missing, selectedPath: "C:\\private\\source" } }), "PROJECT_GIT_UPSTREAM_CONTRACT_INVALID"],
    ] as const) await expect(new ProjectGitUpstreamClient(bootstrap, vi.fn(async () => response)).load("project:one")).rejects.toThrow(code);
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001/004/NFR-SEC-001: local source DTO rejects paths, unknown metadata and inconsistent source coordinates", () => {
    const base = sourceWorkspace("project:one");
    const reference = { sourceRef: "refs/heads/main", commitSha: "b".repeat(40) };
    const receipt = { receiptId: "upstream:receipt", projectId: base.projectId, repositoryId: base.repositoryId,
      repositoryGeneration: 1, ...reference, importedAt: "2026-09-10T21:00:00.000Z", sourceVersion: 1 };
    const connected = { ...base, upstream: { status: "connected", refs: [reference], refsOmitted: 875, version: 1, latestReceipt: receipt } };
    expect(validateProjectGitWorkspaceResponse({ workspace: connected }, base.projectId)).toEqual(connected);
    expect(validateProjectGitWorkspaceResponse({ workspace: null }, base.projectId)).toBeNull();
    for (const status of ["missing", "unavailable"] as const) {
      expect(validateProjectGitWorkspaceResponse({ workspace: { ...base, upstream: { status, refs: [], version: 0, reasonCode: "PROJECT_GIT_SOURCE_UNAVAILABLE" } } }, base.projectId)?.upstream.status).toBe(status);
    }
    for (const sourceKind of ["empty", "files"] as const) expect(validateProjectGitWorkspaceResponse({ workspace: { ...base, sourceKind, upstream: { status: "notApplicable", refs: [], version: 0 } } }, base.projectId)?.sourceKind).toBe(sourceKind);
    expect(validateProjectGitWorkspaceResponse({ workspace: { ...base, upstream: { status: "connected", refs: [], version: 0 } } }, base.projectId)?.upstream.refs).toEqual([]);
    const invalidWorkspaces: unknown[] = [
      { ...base, projectId: "project:other" }, { ...base, repositoryId: "C:\\private" }, { ...base, repositoryGeneration: 0 },
      { ...base, version: 2 }, { ...base, mode: ["managed"] }, { ...base, sourceKind: ["git"] },
      { ...base, headCommit: "b".repeat(39) }, { ...base, initialCommit: "G".repeat(40) },
      { ...base, integrationRef: "refs/remotes/origin/main" }, { ...base, upstream: undefined },
      { ...base, selectedPath: "C:\\private\\source" }, { ...base, upstream: { ...base.upstream, sourcePath: "C:\\private" } },
      { ...base, upstream: { ...base.upstream, status: ["missing"] } }, { ...base, upstream: { ...base.upstream, version: -1 } },
      { ...connected, upstream: { ...connected.upstream, refsOmitted: -1 } }, { ...connected, upstream: { ...connected.upstream, refsOmitted: 0.5 } },
      { ...connected, upstream: { ...connected.upstream, version: 0 } }, { ...connected, upstream: { ...connected.upstream, version: 2 } },
      { ...base, upstream: { ...base.upstream, refsOmitted: 0 } },
      { ...base, upstream: { ...base.upstream, reasonCode: "C:\\private\\source" } },
      { ...base, upstream: { ...base.upstream, status: "connected", refs: [reference, reference] } },
      { ...base, upstream: { ...base.upstream, status: "notApplicable" } },
      { ...base, sourceKind: "files", upstream: { status: "connected", refs: [], version: 0 } },
    ];
    for (const status of ["missing", "unavailable", "notApplicable"]) invalidWorkspaces.push({ ...base, upstream: { status, refs: [reference], version: 0 } });
    for (const sourceRef of ["main", "HEAD", "refs/tags/v1", "refs/heads/../main", "refs/heads/a//b", "refs/heads/a.lock", "refs/heads/a.lock/b", "refs/heads/https://private", `refs/heads/${"a".repeat(246)}`]) {
      invalidWorkspaces.push({ ...connected, upstream: { ...connected.upstream, refs: [{ ...reference, sourceRef }] } });
    }
    invalidWorkspaces.push({ ...connected, upstream: { ...connected.upstream, refs: Array.from({ length: 101 }, (_, index) => ({ ...reference, sourceRef: `refs/heads/source-${index}` })) } });
    for (const changedReceipt of [
      { ...receipt, projectId: "project:other" }, { ...receipt, repositoryId: "repository:other" }, { ...receipt, repositoryGeneration: 2 },
      { ...receipt, receiptId: "../receipt" }, { ...receipt, sourceVersion: 0 }, { ...receipt, sourceVersion: 2 }, { ...receipt, sourceRef: "main" },
      { ...receipt, commitSha: "unknown" }, { ...receipt, importedAt: "2026-02-30T21:00:00.000Z" },
      { ...receipt, importedAt: "2026-09-10T21:00:00+01:00" }, { ...receipt, path: "C:\\private\\source" },
    ]) invalidWorkspaces.push({ ...connected, upstream: { ...connected.upstream, latestReceipt: changedReceipt } });
    for (const workspace of invalidWorkspaces) expect(() => validateProjectGitWorkspaceResponse({ workspace }, base.projectId)).toThrow("PROJECT_GIT_UPSTREAM_CONTRACT_INVALID");
    for (const response of [{}, { workspace: null, path: "C:\\private" }, { workspace: [] }, { workspace: undefined }]) {

      expect(() => validateProjectGitWorkspaceResponse(response, base.projectId)).toThrow("PROJECT_GIT_UPSTREAM_CONTRACT_INVALID");
    }
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001/UI-159/160: workspace adapter authenticates exact pinned routes and preserves immediate-child service order", async () => {
    const sha = "a".repeat(40);
    const signal = new AbortController().signal;
    const fetchPort = vi.fn(async () => response({ commitSha: sha, entries: [
      { path: "z.ts", kind: "file", objectId: sha, sizeBytes: 2 },
      { path: "src", kind: "directory", objectId: sha, sizeBytes: 0 },
      { path: "a.ts", kind: "file", objectId: sha, sizeBytes: 1 },
    ] }));
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    expect(await client.listDirectory({ projectId: "project:one", relativePath: "", signal })).toEqual({
      projectId: "project:one", relativePath: "", workspaceRevision: sha, entries: [
        { name: "z.ts", relativePath: "z.ts", kind: "file" },
        { name: "src", relativePath: "src", kind: "directory" },
        { name: "a.ts", relativePath: "a.ts", kind: "file" },
      ],
    });
    const [url, init] = fetchPort.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe("http://127.0.0.1:49152/projects/project%3Aone/workspace/tree");
    expect(init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store", redirect: "error", signal });
    expect(new Headers(init.headers).get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
    expect(new Headers(init.headers).get("authorization")).toBeNull();
    fetchPort.mockImplementation(async () => response({ commitSha: sha, entries: [{ path: "src/main.ts", kind: "file", objectId: sha, sizeBytes: 3 }] }));
    const nested = await client.listDirectory({ projectId: "project:one", relativePath: "src", workspaceRevision: sha, signal });
    expect(nested.entries).toEqual([{ name: "main.ts", relativePath: "src/main.ts", kind: "file" }]);

    const nestedUrl = (fetchPort.mock.calls[1] as unknown as [URL])[0];
    expect([...nestedUrl.searchParams.entries()]).toEqual([["prefix", "src"], ["commit", sha]]);
    const revision = `folder:${"b".repeat(64)}`;
    fetchPort.mockImplementation(async () => response({ workspaceRevision: revision, kind: "symbols", query: "render",
      results: [{ kind: "symbol", relativePath: "src/main.ts", name: "render", line: 8, column: 3,
        snippet: "render();", resolution: "semantic" }], truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } }));
    expect(await client.searchFolder!({ projectId: "project:one", kind: "symbols", query: " render ", signal })).toMatchObject({
      workspaceRevision: revision, kind: "symbols", query: "render", results: [{ relativePath: "src/main.ts", line: 8, resolution: "semantic" }],
    });
    const searchUrl = (fetchPort.mock.calls[2] as unknown as [URL])[0];
    expect(searchUrl.pathname).toBe("/projects/project%3Aone/workspace/folder/search");
    expect([...searchUrl.searchParams.entries()]).toEqual([["kind", "symbols"], ["query", "render"]]);
    const snapshotResponse = { workspaceRevision: sha, kind: "files", query: "game", results: [
      { kind: "file", relativePath: "game.js", name: "game.js" }], truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } };
    fetchPort.mockImplementation(async () => response(snapshotResponse));
    expect(await client.searchFolder!({ projectId: "project:one", workspaceRevision: sha, kind: "files", query: "game", signal })).toEqual(snapshotResponse);
    const [snapshotUrl, snapshotInit] = fetchPort.mock.calls.at(-1) as unknown as [URL, RequestInit];
    expect(snapshotUrl.pathname).toBe("/projects/project%3Aone/workspace/search");
    expect(snapshotUrl.searchParams.get("commit")).toBe(sha);
    expect(new Headers(snapshotInit.headers).get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
    fetchPort.mockImplementation(async () => response({ ...snapshotResponse, workspaceRevision: "c".repeat(40) }));
    await expect(client.searchFolder!({ projectId: "project:one", workspaceRevision: sha, kind: "files", query: "game", signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
    await expect(client.searchFolder!({ projectId: "project:one", workspaceRevision: "main", kind: "files", query: "game", signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001/UI-160: workspace pages bind project/path/commit/offset and never follow a moved head", async () => {
    vi.stubGlobal("crypto", webcrypto);
    try {
      const sha = "a".repeat(40);
      const signal = new AbortController().signal;
      const entries = Array.from({ length: 501 }, (_, index) => ({ path: `file-${index}.txt`, kind: "file", objectId: sha, sizeBytes: 1 }));
      const fetchPort = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        return response({ commitSha: url.searchParams.get("commit") ?? sha, entries });
      });
      const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
      const first = await client.listDirectory({ projectId: "project:one", relativePath: "", signal });
      expect(first.entries).toHaveLength(500);
      expect(first.nextCursor).toBeDefined();
      const next = { projectId: "project:one", relativePath: "", workspaceRevision: sha, cursor: first.nextCursor!, signal };
      const second = await client.listDirectory(next);
      expect(second.entries.map(({ name }) => name)).toEqual(["file-500.txt"]);
      expect(second.nextCursor).toBeUndefined();
      expect(new URL(String(fetchPort.mock.calls[1]![0])).searchParams.get("commit")).toBe(sha);
      expect(new URL(String(fetchPort.mock.calls[1]![0])).searchParams.has("cursor")).toBe(false);
      const calls = fetchPort.mock.calls.length;
      for (const invalid of [
        { ...next, projectId: "project:other" }, { ...next, relativePath: "src" },
        { ...next, workspaceRevision: "b".repeat(40) }, { ...next, workspaceRevision: undefined },
        { ...next, cursor: "bad" }, { ...next, cursor: first.nextCursor!.replace(":500:", ":501:") },
      ]) await expect(client.listDirectory(invalid)).rejects.toThrow("PROJECT_WORKSPACE_CURSOR_INVALID");
      expect(fetchPort).toHaveBeenCalledTimes(calls);
      fetchPort.mockImplementation(async () => response({ commitSha: "b".repeat(40), entries }));
      await expect(client.listDirectory(next)).rejects.toThrow("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
      expect(fetchPort).toHaveBeenCalledTimes(calls + 1);
    } finally { vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001/NFR-SEC-001: workspace input, response and unavailable failures are closed and have no fallback", async () => {
    const sha = "a".repeat(40);
    const signal = new AbortController().signal;
    const fetchPort = vi.fn(async () => response({ commitSha: sha, entries: [] }));
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    for (const serviceBaseUrl of ["https://127.0.0.1:49152/", "http://example.com/", "http://user@127.0.0.1/", "http://127.0.0.1/?token=x"]) {

      expect(() => createProjectWorkspaceFilesClient({ ...bootstrap, serviceBaseUrl }, fetchPort)).toThrow("PROJECT_WORKSPACE_BOOTSTRAP_INVALID");
    }

    expect(() => createProjectWorkspaceFilesClient({ ...bootstrap, sessionAuthorization: "bad\r\ntoken" }, fetchPort)).toThrow("PROJECT_WORKSPACE_BOOTSTRAP_INVALID");
    for (const relativePath of ["../secret", ".git/config", ".orchestra/agents", "C:\\private", "a//b"]) {
      await expect(client.listDirectory({ projectId: "project:one", relativePath, signal })).rejects.toThrow("PROJECT_WORKSPACE_PATH_INVALID");
    }
    await expect(client.listDirectory({ projectId: "../other", relativePath: "", signal })).rejects.toThrow("PROJECT_WORKSPACE_PROJECT_INVALID");
    await expect(client.readFile({ projectId: "project:one", relativePath: "a.ts", workspaceRevision: "HEAD", signal })).rejects.toThrow("PROJECT_WORKSPACE_REVISION_INVALID");
    for (const query of ["", "   ", "x".repeat(129), "line\nbreak"]) {
      await expect(client.searchFolder!({ projectId: "project:one", kind: "files", query, signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
    }
    expect(fetchPort).not.toHaveBeenCalled();
    fetchPort.mockImplementation(async () => response({ workspaceRevision: `folder:${"b".repeat(64)}`, kind: "files", query: "config",
      results: [{ kind: "file", relativePath: ".git/config", name: "config" }], truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } }));
    await expect(client.searchFolder!({ projectId: "project:one", kind: "files", query: "config", signal }))
      .rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
    const file = { path: "file.txt", kind: "file", objectId: sha, sizeBytes: 1 };
    for (const entries of [[file, file], [{ ...file, path: "src/nested.txt" }], [{ ...file, path: "../private" }],
      [{ ...file, kind: "symlink" }], [{ ...file, sizeBytes: -1 }], [{ ...file, sizeBytes: 1.5 }],
      [{ ...file, objectId: "HEAD" }], Array.from({ length: 10_001 }, () => file)]) {
      fetchPort.mockImplementation(async () => response({ commitSha: sha, entries }));
      await expect(client.listDirectory({ projectId: "project:one", relativePath: "", signal })).rejects.toThrow(/PROJECT_WORKSPACE_/u);
    }
    for (const status of [401, 403, 404, 503, 409]) {
      fetchPort.mockImplementation(async () => new Response("private reason omitted", { status, headers: {
        "content-type": "application/problem+json", "x-request-id": "request:1", "x-correlation-id": "correlation:1",
      } }));
      const calls = fetchPort.mock.calls.length;
      await expect(client.listDirectory({ projectId: "project:one", relativePath: "", workspaceRevision: sha, signal })).rejects.toMatchObject({
        message: status === 409 ? "PROJECT_WORKSPACE_REQUEST_FAILED" : "PROJECT_WORKSPACE_UNAVAILABLE",
        requestId: "request:1", correlationId: "correlation:1",
      });
      expect(fetchPort).toHaveBeenCalledTimes(calls + 1);
    }
    // UI-159/160: a 409 alone does not prove staleness; retain only exact admitted read reasons.
    for (const [code, expected] of [
      ["PROJECT_GIT_REVISION_UNAVAILABLE", "PROJECT_WORKSPACE_REVISION_UNAVAILABLE"],
      ["PROJECT_GIT_FILE_UNAVAILABLE", "PROJECT_WORKSPACE_FILE_UNAVAILABLE"],
      ["PROJECT_GIT_FILE_LIMIT", "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE"],
      ["PROJECT_GIT_PRIVATE_CANARY", "PROJECT_WORKSPACE_REQUEST_FAILED"],
    ]) {
      fetchPort.mockImplementation(async () => new Response(JSON.stringify({ status: 409, code,
        title: "C:/private/password.txt SECRET_CANARY https://user:secret@example.invalid" }), {
        status: 409, headers: { "content-type": "application/problem+json", "x-request-id": "request:1", "x-correlation-id": "correlation:1" },
      }));
      await expect(client.readFile({ projectId: "project:one", relativePath: "file.txt", workspaceRevision: sha, signal }))
        .rejects.toMatchObject({ message: expected, requestId: "request:1", correlationId: "correlation:1" });
    }
    for (const body of [JSON.stringify({ status: 403, code: "PROJECT_GIT_REVISION_UNAVAILABLE" }),
      JSON.stringify({ status: 409, code: "PROJECT_GIT_REVISION_UNAVAILABLE", title: "x".repeat(4_096) }), "not json"]) {
      fetchPort.mockImplementation(async () => new Response(body, { status: 409, headers: { "content-type": "application/problem+json" } }));
      await expect(client.listDirectory({ projectId: "project:one", relativePath: "", signal })).rejects.toThrow("PROJECT_WORKSPACE_REQUEST_FAILED");
    }
    fetchPort.mockImplementation(async () => new Response(JSON.stringify({ status: 401, code: "PROJECT_GIT_REVISION_UNAVAILABLE" }),
      { status: 401, headers: { "content-type": "application/problem+json" } }));
    await expect(client.listDirectory({ projectId: "project:one", relativePath: "", signal })).rejects.toThrow("PROJECT_WORKSPACE_UNAVAILABLE");
    const cancelled = new AbortController(); cancelled.abort();
    const calls = fetchPort.mock.calls.length;
    await expect(client.listDirectory({ projectId: "project:one", relativePath: "", signal: cancelled.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchPort).toHaveBeenCalledTimes(calls);
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001/UI-160: workspace file bytes stay bounded inert UTF-8 with safe multibyte truncation", async () => {
    const sha = "a".repeat(40);
    const signal = new AbortController().signal;

    const encode = (value: string) => new TextEncoder().encode(value);
    let bytes = encode("<script>inert</script>\n😀");
    const fetchPort = vi.fn(async () => new Response(bytes, { headers: {
      "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
    } }));
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    const input = { projectId: "project:one", relativePath: "src/main.ts", workspaceRevision: sha, signal };
    expect(await client.readFile(input)).toEqual({ relativePath: input.relativePath, content: "<script>inert</script>\n😀",
      mediaType: "text/plain", language: "typescript", byteLength: bytes.byteLength, truncated: false,
      // ADR-387: a Git snapshot reads as it was committed and never edits.
      editing: { editable: false, reason: "snapshot" } });
    const [url, init] = fetchPort.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe("/projects/project%3Aone/workspace/file");
    expect([...url.searchParams.entries()]).toEqual([["commit", sha], ["path", input.relativePath]]);
    expect(new Headers(init.headers).get("accept")).toBe("application/octet-stream");
    expect(new Headers(init.headers).get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
    bytes = encode("x".repeat(1_048_575) + "😀");
    const shortened = await client.readFile(input);
    expect(shortened.content).toBe("x".repeat(1_048_575));
    expect(shortened.content).not.toContain("�");
    expect(shortened).toMatchObject({ byteLength: 1_048_579, truncated: true });
    for (const invalid of [new Uint8Array([0xff]), new Uint8Array([0, 1, 2]),
      new Uint8Array([...encode("x".repeat(1_048_576)), 0xff])]) {
      bytes = invalid;
      await expect(client.readFile(input)).rejects.toThrow("PROJECT_WORKSPACE_TEXT_UNSUPPORTED");
    }
    bytes = new Uint8Array();
    expect(await client.readFile(input)).toMatchObject({ content: "", byteLength: 0, truncated: false });
    fetchPort.mockImplementation(async () => new Response("x", { headers: {
      "content-type": "application/octet-stream", "content-length": String(16 * 1_048_576 + 1),
    } }));
    await expect(client.readFile(input)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_TOO_LARGE");
    let cancelled = false;
    fetchPort.mockImplementation(async () => new Response(new ReadableStream({ /** Starts the scripted backend session and records its request. */ start(controller) {
      controller.enqueue(new Uint8Array(16 * 1_048_576)); controller.enqueue(new Uint8Array([32]));
    }, /** Records cancellation of the scripted backend session. */ cancel() { cancelled = true; } }), { headers: { "content-type": "application/octet-stream" } }));
    await expect(client.readFile(input)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_TOO_LARGE");
    expect(cancelled).toBe(true);
    fetchPort.mockImplementation(async () => new Response("xx", { headers: { "content-type": "text/html" } }));
    await expect(client.readFile(input)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");

    expect(fetchPort.mock.calls.every((call) => (call as unknown as [URL])[0].pathname.endsWith("/workspace/file"))).toBe(true);
  }, { before: [], after: [] });

  await assertUICase("ADR-387/UI-176: current files read with their fence and how to write them back; saves and deletions send that fence with a replay key", async () => {
    const signal = new AbortController().signal;
    const encode = (value: string) => new TextEncoder().encode(value);
    const digest = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    let bytes = encode("\uFEFFone\r\ntwo\r\n");
    let reply: () => Response = () => new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-length": String(bytes.byteLength) } });
    const fetchPort = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => reply());
    const call = (index: number) => fetchPort.mock.calls.at(index) as unknown as [URL, RequestInit | undefined];
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    const read = await client.readCurrentFile!({ projectId: "project:one", relativePath: "src/notes.txt", signal });
    expect(read).toEqual({ relativePath: "src/notes.txt", content: "one\r\ntwo\r\n", mediaType: "text/plain", language: "text",
      byteLength: bytes.byteLength, truncated: false, editing: { editable: true, lineSeparator: "\r\n", byteOrderMark: true }, sha256: await digest(bytes) });
    const [readUrl] = call(0);
    expect(readUrl.pathname).toBe("/projects/project%3Aone/workspace/folder/file");
    expect([...readUrl.searchParams.entries()]).toEqual([["path", "src/notes.txt"]]);
    for (const [text, editing] of [["a\r\nb\n", { editable: false, reason: "lineEndings" }], ["a\rb", { editable: false, reason: "lineEndings" }],
      ["plain\n", { editable: true, lineSeparator: "\n", byteOrderMark: false }]] as const) {
      bytes = encode(text);
      expect((await client.readCurrentFile!({ projectId: "project:one", relativePath: "src/notes.txt", signal })).editing).toEqual(editing);
    }
    bytes = encode("x".repeat(1_048_577));
    expect((await client.readCurrentFile!({ projectId: "project:one", relativePath: "big.log", signal })).editing).toEqual({ editable: false, reason: "truncated" });
    await expect(client.readCurrentFile!({ projectId: "project:one", relativePath: ".git/config", signal })).rejects.toThrow("PROJECT_WORKSPACE_PATH_INVALID");

    const fence = "c".repeat(64);
    reply = () => new Response(JSON.stringify({ path: "src/notes.txt", sha256: "d".repeat(64) }), { headers: { "content-type": "application/json" } });
    expect(await client.writeFile!({ projectId: "project:one", relativePath: "src/notes.txt", content: "one\n", expectedSha256: fence }))
      .toEqual({ relativePath: "src/notes.txt", sha256: "d".repeat(64) });
    const [saveUrl, save] = call(-1);
    expect([saveUrl.pathname, save?.method]).toEqual(["/projects/project%3Aone/workspace/folder/file", "PUT"]);
    const saved = JSON.parse(String(save?.body)) as Record<string, unknown>;
    expect(saved).toMatchObject({ path: "src/notes.txt", content: "one\n", expectedSha256: fence });
    expect(saved["idempotencyKey"]).toMatch(/^code-edit:[0-9a-f-]{36}$/u);
    expect(new Headers(save?.headers).get("idempotency-key")).toBe(saved["idempotencyKey"]);
    expect(new Headers(save?.headers).get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
    await client.writeFile!({ projectId: "project:one", relativePath: "src/notes.txt", content: "", expectedSha256: null });
    expect(JSON.parse(String(call(-1)[1]?.body))).toMatchObject({ expectedSha256: null });
    expect(JSON.parse(String(call(-1)[1]?.body))["idempotencyKey"]).not.toBe(saved["idempotencyKey"]);
    await expect(client.writeFile!({ projectId: "project:one", relativePath: "src/notes.txt", content: "x", expectedSha256: "abc" })).rejects.toThrow("PROJECT_WORKSPACE_REQUEST_INVALID");
    reply = () => new Response(JSON.stringify({ path: "elsewhere.txt", sha256: "d".repeat(64) }), { headers: { "content-type": "application/json" } });
    await expect(client.writeFile!({ projectId: "project:one", relativePath: "src/notes.txt", content: "x", expectedSha256: fence })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    // A refusal keeps its named reason only when the problem's status matches it; anything else reads as unavailable or failed.
    const problem = (status: number, code: string) => () => new Response(JSON.stringify({ status, code, title: "secret text" }),
      { status, headers: { "content-type": "application/problem+json" } });
    for (const [status, code, expected] of [[409, "PROJECT_WORKSPACE_FILE_CHANGED", "PROJECT_WORKSPACE_FILE_CHANGED"],
      [400, "PROJECT_WORKSPACE_FILE_CREDENTIAL", "PROJECT_WORKSPACE_FILE_CREDENTIAL"], [403, "PROJECT_WORKSPACE_FILE_REFUSED", "PROJECT_WORKSPACE_FILE_REFUSED"],
      [409, "PROJECT_WORKSPACE_FILE_CREDENTIAL", "PROJECT_WORKSPACE_REQUEST_FAILED"], [404, "PROJECT_WORKSPACE_NOT_FOUND", "PROJECT_WORKSPACE_UNAVAILABLE"],
      [500, "PROJECT_WORKSPACE_FILE_CHANGED", "PROJECT_WORKSPACE_REQUEST_FAILED"]] as const) {
      reply = problem(status, code);
      await expect(client.writeFile!({ projectId: "project:one", relativePath: "src/notes.txt", content: "x", expectedSha256: fence })).rejects.toThrow(expected);
    }
    reply = () => new Response(JSON.stringify({ path: "src/notes.txt", deleted: true }), { headers: { "content-type": "application/json" } });
    expect(await client.deleteFile!({ projectId: "project:one", relativePath: "src/notes.txt", expectedSha256: fence })).toEqual({ relativePath: "src/notes.txt" });
    const [, removal] = call(-1);
    expect(removal?.method).toBe("DELETE");
    expect(Object.keys(JSON.parse(String(removal?.body))).sort()).toEqual(["expectedSha256", "idempotencyKey", "path"]);
    await expect(client.deleteFile!({ projectId: "project:one", relativePath: "src/notes.txt", expectedSha256: "" })).rejects.toThrow("PROJECT_WORKSPACE_REQUEST_INVALID");

    // A definitions search may name its site; no other search can.
    reply = () => new Response(JSON.stringify({ workspaceRevision: `folder:${"e".repeat(64)}`, kind: "definitions", query: "render", truncated: false,
      results: [{ kind: "definition", relativePath: "src/render.ts", name: "render", line: 2, column: 17, snippet: "export function render() {}", resolution: "semantic" }],
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } }), { headers: { "content-type": "application/json" } });
    const site = { relativePath: "src/main.ts", line: 4, column: 3 };
    expect((await client.searchFolder!({ projectId: "project:one", kind: "definitions", query: "render", site, signal })).results[0]).toMatchObject({ kind: "definition", line: 2 });
    expect([...call(-1)[0].searchParams.entries()]).toEqual([["kind", "definitions"], ["query", "render"], ["path", "src/main.ts"], ["line", "4"], ["column", "3"]]);
    await expect(client.searchFolder!({ projectId: "project:one", kind: "symbols", query: "render", site, signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
    await expect(client.searchFolder!({ projectId: "project:one", kind: "definitions", query: "render", site: { ...site, line: 0 }, signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
    await expect(client.searchFolder!({ projectId: "project:one", kind: "references", query: "render", signal })).rejects.toThrow("PROJECT_WORKSPACE_SEARCH_INVALID");
  }, { before: [], after: [] });

  await assertUICase("UI-159/160: workspace source filenames select only supported coloring grammars without changing inert bytes", async () => {
    const content = 'const markup = "<img src=x onerror=alert(1)>";\n';
    const bytes = new TextEncoder().encode(content);
    const fetchPort = vi.fn(async () => new Response(bytes, { headers: {
      "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
    } }));
    const client = createProjectWorkspaceFilesClient(bootstrap, fetchPort);
    for (const [relativePath, language] of [
      ["test/total.test.mjs", "javascript"], ["src/main.js", "javascript"],
      ["src/main.cjs", "javascript"], ["src/MAIN.MJS", "javascript"],
      ["src/main.ts", "typescript"], ["src/types.d.ts", "typescript"],
      ["src/main.mts", "typescript"], ["src/main.cts", "typescript"],
      ["src/card.jsx", "jsx"], ["src/card.tsx", "tsx"], ["styles/main.css", "css"],
      ["index.html", "html"], ["index.htm", "html"], ["package.json", "json"],
      ["README.md", "markdown"], ["README.markdown", "markdown"],
      ["diagram.svg", "xml"], ["config.xml", "xml"],
      ["runner/src/lib.rs", "rust"], ["scripts/setup.PS1", "powershell"],
      ["scripts/commands.psm1", "powershell"], ["scripts/manifest.psd1", "powershell"],
      ["Cargo.toml", "toml"], ["Cargo.lock", "toml"], ["pyproject.toml", "toml"],
      [".github/workflows/ci.yml", "yaml"], ["config.yaml", "yaml"],
      ["src/main.c", "c"], ["src/main.cpp", "cpp"], ["include/main.hpp", "cpp"],
      ["src/main.cs", "csharp"], ["src/main.go", "go"], ["src/Main.java", "java"],
      ["src/main.rb", "ruby"], ["src/main.swift", "swift"], ["src/main.kt", "kotlin"],
      ["scripts/build.sh", "shellscript"], ["scripts/build.cmd", "bat"],
      ["scripts/build.bat", "bat"], ["Dockerfile", "docker"], ["Containerfile", "docker"],
      ["Makefile", "make"], ["CMakeLists.txt", "cmake"], ["src/App.vue", "vue"],
      ["src/App.svelte", "svelte"], ["src/main.scss", "scss"], ["queries/data.sql", "sql"],
      ["notes.txt", "text"], ["server.log", "log"], ["script.py", "python"],
      ["README", "text"], [".env", "dotenv"], ["src/main.", "text"],
      ["src/main.js.txt", "text"], ["src.js/README", "text"],
      ["src.js/file.unknown", "text"], ["file.constructor", "text"],
      ["file.__proto__", "text"],
    ] as const) {
      expect(await client.readFile({
        projectId: "project:one", relativePath, workspaceRevision: "a".repeat(40),
        signal: new AbortController().signal,
      })).toEqual({ relativePath, content, mediaType: "text/plain", language,
        byteLength: bytes.byteLength, truncated: false, editing: { editable: false, reason: "snapshot" } });
    }
  }, { before: [], after: [] });

  // "ProjectRegistryClient"
  {
    await assertUICase("P10CREATESECRET-01/NFR-SUP-001: exact creation refusal retains safe reason and request coordinates only", async () => {
      const headers = { "content-type": "application/problem+json", "x-request-id": "request:create-source",
        "x-correlation-id": "correlation:create-source" };
      const fetchPort = vi.fn(async () => new Response(JSON.stringify({ code: "PROJECT_GIT_SECRET_MATERIAL",
        title: "untrusted body", detail: "private source text must not escape", path: "private source location" }), { status: 409, headers }));
      const client = new ProjectRegistryClient(bootstrap, fetchPort);
      const project = registry().projects[0]!;
      const failure = await client.create(project, 2, "create-refused").catch((error: unknown) => error);
      expect(diagnosticContext(failure)).toEqual({ reasonCode: "PROJECT_GIT_SECRET_MATERIAL",
        requestId: "request:create-source", correlationId: "correlation:create-source" });
      expect(String(failure)).not.toContain("private source");
      expect(JSON.stringify(failure)).not.toContain("untrusted body");
      expect(fetchPort).toHaveBeenCalledOnce();
      await expect(client.load()).rejects.toThrow("PROJECT_REGISTRY_REQUEST_FAILED");
      await expect(client.activate("project:one")).rejects.toThrow("PROJECT_REGISTRY_REQUEST_FAILED");
      for (const [status, code] of [[500, "PROJECT_GIT_SECRET_MATERIAL"], [409, "PROJECT_GIT_SECRET_MATERIAL_EXTRA"],
        [409, { reason: "PROJECT_GIT_SECRET_MATERIAL" }], [403, "PROJECT_GIT_SECRET_MATERIAL"]] as const) {
        fetchPort.mockImplementation(async () => new Response(JSON.stringify({ code, detail: "private source text" }), { status, headers }));
        await expect(client.create(project, 2, "refused")).rejects.toThrow("PROJECT_REGISTRY_REQUEST_FAILED");
      }
    }, { before: [], after: [] });

    await assertUICase("FR-GIT-001/UI-106: project creation sends only the optional native selection ID at the top level", async () => {
        const fetchPort = vi.fn().mockImplementation(async () => response({ registry: registry() }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);
        const project = registry().projects[0]!;
        await client.create(project, 2, "create-managed");
        expect(JSON.parse(String(fetchPort.mock.calls[0]![1]!.body))).toEqual({ project, expectedVersion: 2, idempotencyKey: "create-managed" });
        const selection = { selectionId: "workspace-selection:123", selectedPath: "must-not-forward", mode: "useFolder" };
        await client.create(project, 2, "create-folder", undefined, selection);
        expect(JSON.parse(String(fetchPort.mock.calls[1]![1]!.body))).toEqual({ project, expectedVersion: 2, idempotencyKey: "create-folder", workspace: { selectionId: "workspace-selection:123" } });
        await expect(client.create(project, 2, "bad-folder", undefined, { selectionId: "../invalid" })).rejects.toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
        expect(fetchPort).toHaveBeenCalledTimes(2);
      }, { before: [], after: [] });

    await assertUICase("UI-106/155: preserves additive team previews and rejects malformed overflow/identities/colors", async () => {
        const original = registry();
        const agents = ["a", "b", "c"].map((id) => ({ id, name: id, role: "Developer", color: "#7ea8ee" }));
        const teamPreview = { agents, remainingAgentCount: 2 };
        const source = { ...original, projects: [{ ...original.projects[0]!, teamPreview }] };
        const client = new ProjectRegistryClient(bootstrap, vi.fn().mockResolvedValue(response({ registry: source })));
        expect((await client.load()).projects[0]?.teamPreview).toEqual(teamPreview);
        expect(parseProjectTeamPreview({ agents: [], remainingAgentCount: 0 })).toEqual({ agents: [], remainingAgentCount: 0 });
        for (const invalid of [
          { agents, remainingAgentCount: -1 }, { agents, remainingAgentCount: 1.5 },
          { agents, remainingAgentCount: 31 }, { agents: [], remainingAgentCount: 2 },
          { agents: [...agents, agents[0]], remainingAgentCount: 0 },
          { agents: [agents[0], agents[0]], remainingAgentCount: 0 },
          { agents: [{ ...agents[0], color: "url(bad)" }], remainingAgentCount: 0 },
        ]) expect(() => parseProjectTeamPreview(invalid)).toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
      }, { before: [], after: [] });

    await assertUICase("P10RT-08 preserves explicit opt-in and rejects malformed or unsupported preferences", async () => {
        for (const enabled of [true, false]) {
          const original = registry();
          const manager = {
            ...original.projects[0]!.team.manager, configuredModel: "gpt-6-astra",
            executionBackendId: "acp-runtime", experimentalContextManagement: enabled,
          };
          const source = { ...original, projects: [{
            ...original.projects[0]!, team: { manager, consultants: [] },
          }] };
          const client = new ProjectRegistryClient(bootstrap, vi.fn().mockResolvedValue(response({ registry: source })));
          expect((await client.load()).projects[0]?.team.manager?.experimentalContextManagement).toBe(enabled);
          for (const invalid of [
            { experimentalContextManagement: "true" },
            { experimentalContextManagement: null },
            { runtimeKind: "claude-code-cli", experimentalContextManagement: true },
            { executionBackendId: "remote:worker:codex", experimentalContextManagement: true },
            { configuredModel: "gpt-5.6-sol", experimentalContextManagement: true },
          ]) {
            const badSource = { ...source, projects: [{
              ...source.projects[0]!, team: { manager: { ...manager, ...invalid }, consultants: [] },
            }] };
            await expect(new ProjectRegistryClient(bootstrap,
              vi.fn().mockResolvedValue(response({ registry: badSource }))).load()).rejects.toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
          }
        }
      }, { before: [], after: [] });

    await assertUICase("STAFF-130 imports new projects with the explicitly chosen default team", async () => {
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: registry() }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);
        let sequence = 0;
        const team = createDefaultTeam(() => `agent-${++sequence}`);
        await client.importDefinition("imported-one", "{}", 2, "import-one", undefined, team);
        const [url, init] = fetchPort.mock.calls[0] as [URL, RequestInit];
        expect(url.pathname).toBe("/projects/import");
        expect(JSON.parse(String(init.body)).team).toEqual(team);
      }, { before: [], after: [] });

    await assertUICase("UI-101/103: uses authenticated loopback and validates the canonical project catalog", async () => {
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: registry() }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        const projection = await client.load();

        expect(projection.projects[0]?.team.manager?.name).toBe("Maya");
        expect(projection.projects[0]?.team.manager?.configuredModel).toBe(
          "gpt-5.6-sol",
        );
        expect(projection.projects[0]?.team.manager?.executionBackendId).toBe(
          "openclaw-gateway",
        );
        expect(projection.projects[0]?.team.manager?.providerProfileId).toBe(
          "provider-profile:codex-work",
        );
        expect(
          projection.projects[0]?.team.manager?.configuredReasoningEffort,
        ).toBe("xhigh");
        expect(projection.projects[0]?.team.manager?.configuredSpeed).toBe("fast");
        const [url, init] = fetchPort.mock.calls[0] as [URL, RequestInit];
        expect(url.href).toBe("http://127.0.0.1:49152/projects");
        expect(new Headers(init.headers).get("x-orchestra-session")).toBe(
          bootstrap.sessionAuthorization,
        );
        expect(new Headers(init.headers).get("authorization")).toBeNull();
        expect(init.credentials).toBe("omit");
      }, { before: [], after: [] });

    await assertUICase("STAFF-120: sends the team with both registry and project revision fences", async () => {
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: registry() }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);
        const team = registry().projects[0]!.team;

        await client.replaceTeam(
          "project-one",
          team,
          2,
          7,
          "replace-team-1",
        );

        const [url, init] = fetchPort.mock.calls[0] as [URL, RequestInit];
        expect(url.pathname).toBe("/projects/project-one/team");
        expect(JSON.parse(String(init.body))).toMatchObject({
          expectedProjectRevision: 2,
          expectedVersion: 7,
          idempotencyKey: "replace-team-1",
        });
      }, { before: [], after: [] });

    await assertUICase("UI-101/MEM-105: activates and deletes an exact project coordinate", async () => {
        const fetchPort = vi
          .fn()
          .mockImplementation(async () => response({ registry: registry() }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        await client.activate("project-one");
        await client.delete("project-one", 2, 7, "delete-project-one");

        const [activateUrl, activateInit] = fetchPort.mock.calls[0] as [URL, RequestInit];
        expect(activateUrl.pathname).toBe("/projects/project-one/activate");
        expect(activateInit.method).toBe("POST");
        const [deleteUrl, deleteInit] = fetchPort.mock.calls[1] as [URL, RequestInit];
        expect(deleteUrl.pathname).toBe("/projects/project-one");
        expect(deleteInit.method).toBe("DELETE");
        expect(JSON.parse(String(deleteInit.body))).toEqual({
          expectedProjectRevision: 2,
          expectedVersion: 7,
          idempotencyKey: "delete-project-one",
        });
      }, { before: [], after: [] });

    await assertUICase("P8-101/PM-124: explicitly retries the selected Manager's durable failed sources", async () => {
        const fetchPort = vi.fn().mockResolvedValue(response({ retried: 2, status: "completed" }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 2, status: "completed" });
        fetchPort.mockResolvedValueOnce(response({ retried: 1, status: "failed", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE" }));
        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 1, status: "failed", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE" });
        fetchPort.mockResolvedValueOnce(response({ retried: 0, status: "failed", reasonCode: "BROKER_CONNECTION_REFUSED", diagnosticId: "diagnostic-retry-1" }));
        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 0, status: "failed", reasonCode: "BROKER_CONNECTION_REFUSED", diagnosticId: "diagnostic-retry-1" });
        const failure = { version: 1, stage: "reporting", cause: "AGENT_BRIDGE_UPDATE_MISSING", effect: "completed", recovery: "none",
          identity: { taskId: "task", attemptId: "attempt", sessionId: "session" }, budget: { owner: "reporting", attemptsUsed: 2, maximumAttempts: 2 } };
        fetchPort.mockResolvedValueOnce(response({ retried: 0, status: "failed", reasonCode: failure.cause, failure }));
        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 0, status: "failed", reasonCode: failure.cause, failure });
        for (const malformed of [{ ...failure, privateOutput: "not a wire field" }, { ...failure, effect: "uncertain", recovery: "retryTransport" }]) {
          fetchPort.mockResolvedValueOnce(response({ retried: 0, status: "failed", failure: malformed }));
          await expect(client.retryManager("project-one")).rejects.toThrow("EXECUTION_FAILURE_INVALID");
        }
        fetchPort.mockResolvedValueOnce(response({ retried: 0, status: "failed", diagnosticId: "https://secret.invalid" }));
        await expect(client.retryManager("project-one")).rejects.toThrow("PROJECT_MANAGER_RETRY_RESPONSE_INVALID");
        fetchPort.mockResolvedValueOnce(response({ retried: 0, status: "nothingToRetry" }));
        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 0, status: "nothingToRetry" });
        fetchPort.mockResolvedValueOnce(response({ retried: 1 }));
        await expect(client.retryManager("project-one")).resolves.toEqual({ retried: 1, status: "unknown" });
        for (const invalid of [{ retried: -1 }, { retried: 1, status: "queued" }, { retried: 1, status: "failed", reasonCode: "private\noutput" }]) {
          fetchPort.mockResolvedValueOnce(response(invalid));
          await expect(client.retryManager("project-one")).rejects.toThrow("PROJECT_MANAGER_RETRY_RESPONSE_INVALID");
        }

        const [url, init] = fetchPort.mock.calls[0] as [URL, RequestInit];
        expect(url.pathname).toBe("/projects/project-one/manager/retry");
        expect(init.method).toBe("POST");
      }, { before: [], after: [] });

    await assertUICase("NFR-SUP-001: gives browser transport failures a stable diagnostic reason", async () => {
        const client = new ProjectRegistryClient(
          bootstrap,
          vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
        );

        await expect(
          client.replaceTeam(
            "project-one",
            registry().projects[0]!.team,
            2,
            7,
            "replace-team-transport-failure",
          ),
        ).rejects.toThrow("PROJECT_REGISTRY_TRANSPORT_FAILED");
      }, { before: [], after: [] });

    await assertUICase("preserves intentional request cancellation", async () => {
        const client = new ProjectRegistryClient(
          bootstrap,
          vi.fn().mockRejectedValue(new DOMException("cancelled", "AbortError")),
        );

        await expect(client.load()).rejects.toMatchObject({ name: "AbortError" });
      }, { before: [], after: [] });

    await assertUICase("NFR-REL-001/003: preserves restart status without requiring an error body and classifies interrupted reads", async () => {
        for (const status of [401, 429, 500, 502, 503, 504]) {
          const client = new ProjectRegistryClient(bootstrap, async () => new Response("temporarily unavailable", { status }));
          await expect(client.load()).rejects.toMatchObject({ status, message: "PROJECT_REGISTRY_REQUEST_FAILED" });
        }
        const client = new ProjectRegistryClient(bootstrap, async () => new Response(new ReadableStream({

          /** Starts the scripted backend session and records its request. */ start(controller) { controller.error(new TypeError("Connection lost")); },
        })));
        await expect(client.load()).rejects.toThrow("PROJECT_REGISTRY_TRANSPORT_FAILED");
        const abort = new AbortController();
        const cancelled = new DOMException("Cancelled", "AbortError");
        const cancelledClient = new ProjectRegistryClient(bootstrap, async () => new Response(new ReadableStream({

          /** Starts the scripted backend session and records its request. */ start(controller) { abort.abort(cancelled); controller.error(cancelled); },
        })));
        await expect(cancelledClient.load(abort.signal)).rejects.toBe(cancelled);
      }, { before: [], after: [] });

    await assertUICase("ADR-023: rejects malformed service state instead of rendering it", async () => {
        const invalid = registry();
        invalid.projects[0]!.team.manager!.color = "red";
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: invalid }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        await expect(client.load()).rejects.toThrow(
          "PROJECT_REGISTRY_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("ADR-068: rejects an unsafe configured CLI model", async () => {
        const invalid = registry();
        invalid.projects[0]!.team.manager!.configuredModel = "model --danger";
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: invalid }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        await expect(client.load()).rejects.toThrow(
          "PROJECT_REGISTRY_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("ADR-068: rejects a configured model without a CLI runtime", async () => {
        const invalid = registry();
        const manager = invalid.projects[0]!.team.manager as {
          runtimeKind?: unknown;
        };
        delete manager.runtimeKind;
        const fetchPort = vi.fn().mockResolvedValue(response({ registry: invalid }));
        const client = new ProjectRegistryClient(bootstrap, fetchPort);

        await expect(client.load()).rejects.toThrow(
          "PROJECT_REGISTRY_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });
  }
}, 120_000);
