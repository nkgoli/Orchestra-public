/** Workspace custody route contracts for opaque folder grants, exact revisions, candidate reads and authorized Git updates. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// A self-check may point at another worktree's build; normal scenarios use the local dist.
const dist = process.env.ORCHESTRA_SELF_CHECK_DIST === undefined
  ? new URL("../../../dist/", import.meta.url)
  : pathToFileURL(process.env.ORCHESTRA_SELF_CHECK_DIST.replace(/[\\/]?$/u, "/"));
const { buildHttpServer, registerAgentBridgeRoutes, registerProjectWorkspaceRoutes } =
  await import(new URL("transport/index.js", dist));
const { LocalProjectWorkspaceSelections, captureTaskGitEvidence } = await import(new URL("infrastructure/runtime/index.js", dist));
const { ConsultantTaskService } = await import(new URL("application/index.js", dist));

const authority = { tenantId: "tenant:1", subjectId: "human:1", actorId: "human:1",
  correlationId: "correlation:workspace-test", classification: ["internal"] };
const auth = { /** Map fixture tokens to exact human, OIDC, Manager or agent-attempt identities. */
async authenticate(request) {
  const token = request.localSessionHeader ?? request.authorizationHeader;
  const entries = {
    human: { tenantId: "tenant:1", subjectId: "human:1", method: "localSession" },
    foreignTenant: { tenantId: "tenant:2", subjectId: "human:1", method: "localSession" },
    foreignSubject: { tenantId: "tenant:1", subjectId: "human:2", method: "localSession" },
    oidc: { tenantId: "tenant:1", subjectId: "human:1", method: "oidc" },
    attempt: { tenantId: "tenant:1", subjectId: "attempt:1", method: "agentAttempt" },
    manager: { tenantId: "tenant:1", subjectId: "manager:1", method: "agentAttempt" },
  };
  return entries[token] ? { status: "authenticated", subject: entries[token] } : { status: "denied" };
} };

/** Create temporary folder custody and an authenticated server with recording workspace operations. */
async function workspaceFixture(t, taskGrant) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-workspace-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "Source");
  const protectedRoot = join(root, "Protected");
  await mkdir(source);
  await mkdir(protectedRoot);
  let now = Date.parse("2026-09-08T00:00:00.000Z");
  let sequence = 0;
  const ids = { nextId: () => `id:${++sequence}` };
  const selections = new LocalProjectWorkspaceSelections({ now: () => new Date(now).toISOString(),
    createId: ids.nextId, protectedRoots: [protectedRoot] });
  const calls = [];
  const server = await buildHttpServer({ authenticator: auth, requestIds: ids, correlationIds: ids,

    /** Bind workspace routes to opaque selections, recording application reads and upstream authorities. */
    registerRoutes(instance) {
      registerProjectWorkspaceRoutes(instance, {
        selections,
        workspaces: { /** Record the project folder-label read without returning its host path. */
        async folder(projectId, tenantId) {
          calls.push(["folder", projectId, tenantId]);
          if (projectId !== "project:1") throw Object.assign(new Error("PROJECT_WORKSPACE_UNAVAILABLE"), { statusCode: 404 });
          return { label: "Source" };
        }, /** Return a synthetic committed repository status for the selected project. */
        async sourceStatus(projectId, tenantId) {
          calls.push(["summary", projectId, tenantId]);
          return projectId === "project:1" ? { projectId, repositoryId: "repository:1", headCommit: "a".repeat(40) } : undefined;
        },

        /** Capture a validated opaque connection command and return connected upstream metadata. */
        async connectUpstream(projectId, input, granted) {
          calls.push(["connectUpstream", projectId, input, granted]);
          return { projectId, repositoryId: input.repositoryId, repositoryGeneration: input.repositoryGeneration,
            upstream: { status: "connected", refs: [], version: 0 } };
        },

        /** Return integrated, candidate and source branch snapshots with exact commit identities. */
        async branches(projectId, tenantId) {
          calls.push(["branches", projectId, tenantId]);
          if (projectId !== "project:1") throw Object.assign(new Error("PROJECT_WORKSPACE_UNAVAILABLE"), { statusCode: 404 });
          return { branches: [{ name: "orchestra/integration", kind: "integrated", commitSha: "a".repeat(40) },
            { name: "feature/café", kind: "candidate", commitSha: "b".repeat(40) },
            { name: "refs/remotes/origin/main", kind: "source", commitSha: "c".repeat(40) }] };
        },

        /** Record an application-authorized committed tree read. */
        async readTree(...input) {
          calls.push(["tree", ...input]);
          if (input[0] !== "project:1") throw Object.assign(new Error("PROJECT_WORKSPACE_UNAVAILABLE"), { statusCode: 404 });
          return { commitSha: input[2] ?? "a".repeat(40), entries: [] };
        },

        /** Return fixed binary bytes for an application-authorized committed file read. */
        async readFile(...input) { calls.push(["file", ...input]); return new Uint8Array([0, 1, 2, 255]); },

        /** Record a current-folder tree read and return its content-derived revision. */
        async readFolderTree(...input) { calls.push(["folderTree", ...input]); return { commitSha: input[2] ?? `folder:${"a".repeat(64)}`, entries: [] }; },

        /** Return fixed workspace text for an exact folder revision and relative path. */
        async readFolderFile(...input) { calls.push(["folderFile", ...input]); return new TextEncoder().encode("workspace"); },
        /** ADR-387: return fixed text for the current file. */
        async readCurrentFolderFile(...input) { calls.push(["folderCurrentFile", ...input]); return new TextEncoder().encode("current"); },
        /** ADR-387: record a validated save and return a fixed receipt. */
        async writeFolderFile(projectId, tenantId, input) { calls.push(["folderWrite", projectId, tenantId, input]); return { path: input.path, sha256: "d".repeat(64) }; },
        /** ADR-387: record a validated delete. */
        async deleteFolderFile(projectId, tenantId, input) { calls.push(["folderDelete", projectId, tenantId, input]); return { path: input.path }; },
        /** Return one semantic reference result for the validated folder query. */
        async searchFolder(...input) { calls.push(["folderSearch", ...input]); return { workspaceRevision: `folder:${"a".repeat(64)}`,
          kind: input[2], query: input[3], results: [{ kind: "reference", relativePath: "src/main.ts", name: input[3], line: 4, column: 2,
            snippet: `${input[3]}();`, resolution: "semantic" }], truncated: false,
          coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } }; },
        /** Record an immutable-revision search and return no matches. */
        async searchRevision(...input) { calls.push(["revisionSearch", ...input]); return { workspaceRevision: input[2], results: [] }; },

        /** Validate current agent authority before recording the exact upstream refresh. */
        async refreshUpstream(projectId, input, granted, validate, taskFence) {
          if (granted.actorId === "integrator:1") assert.equal(taskFence, taskGrant.taskFence);
          else assert.equal(taskFence, undefined, "ordinary Lead refresh does not acquire a Task fence");
          await validate(); calls.push(["refreshUpstream", projectId, input, granted.actorId]);
          return { receiptId: "upstream:1", projectId, repositoryId: input.repositoryId, repositoryGeneration: input.repositoryGeneration,
            sourceRef: input.sourceRef, commitSha: input.expectedSourceCommit, importedAt: "2026-09-10T00:00:00.000Z", sourceVersion: input.expectedSourceVersion + 1 };
        },

        /** Return bounded candidate summary and per-file change metadata. */
        async candidateChanges(projectId, candidateId, tenantId) {
          calls.push(["changes", projectId, candidateId, tenantId]);
          return { candidateId, baseCommit: "a".repeat(40), commitSha: "b".repeat(40),
            filesChanged: 1, additions: 3, deletions: 1, binaryFiles: 0,
            files: [{ path: "src/main.js", status: "modified", additions: 3, deletions: 1, binary: false }] };
        },
        /** Return an empty page bound to the selected revision, path and offset. */
        async history(...input) {
          calls.push(["history", ...input]);
          return { revision: input[2] ?? "a".repeat(40), ...(input[3] === undefined ? {} : { path: input[3] }), offset: input[4], entries: [] };
        },
        /** Return an empty patch for the exact revision and commit coordinates. */
        async historyDiff(...input) {
          calls.push(["historyDiff", ...input]);
          return { revision: input[2], commitSha: input[3], ...(input[4] === undefined ? {} : { path: input[4] }), patch: "" };
        },

        /** Return a bounded patch or simulate the typed diff-size limit. */
        async candidateDiff(projectId, candidateId, tenantId, path) {
          calls.push(["diff", projectId, candidateId, tenantId, path]);
          if (candidateId === "candidate:oversized") throw Object.assign(new Error("PROJECT_GIT_DIFF_LIMIT"), {
            name: "ProjectGitWorkspaceError", reasonCode: "PROJECT_GIT_DIFF_LIMIT" });
          return { candidateId, baseCommit: "a".repeat(40), commitSha: "b".repeat(40), ...(path === undefined ? {} : { path }), patch: "diff --git a/src/main.js b/src/main.js\n" };
        } },
        git: {

          /** Fail if HTTP bypasses the application layer for a raw Git tree read. */
          async readTree() { assert.fail("HTTP must use journal-authorized application reads"); },

          /** Fail if HTTP bypasses the application layer for a raw Git file read. */
          async readFile() { assert.fail("HTTP must use journal-authorized application reads"); },
        },

        /** Grant local human workspace access only for the admitted tenant, subject and project. */
        async authorize(input) {
          return input.tenantId === authority.tenantId && input.subjectId === authority.subjectId &&
            (input.projectId === undefined || ["project:1", "project:unbound"].includes(input.projectId)) ? authority : undefined;
        },

        /** Resolve Task-scoped refresh authority or the bounded Manager attempt grant. */
        async upstreamAuthority(subjectId) {
          if (subjectId === "attempt:1" && taskGrant !== undefined) return taskGrant;
          return subjectId === "manager:1" ? { ...authority, subjectId, actorId: "manager:1", projectId: "project:1",
            agentAttemptId: "manager-attempt:1", validate: async () => {} } : undefined;
        },
      });
    },
  });
  t.after(() => server.close());

  const request = (method, url, payload, token = "human") => server.inject({ method, url,
    ...(token === undefined ? {} : { headers: { "x-orchestra-session": token } }),
    ...(payload === undefined ? {} : { payload }) });
  return { server, source, protectedRoot, selections, request, calls, advance: (ms) => { now += ms; } };
}

/** Exercise human workspace reads, Task/Manager upstream authority and path/revision validation through HTTP. */
export async function verifyContract() {
  await assertContractCase("UI-159/160/NFR-SEC-001: repository history reads require authenticated project scope and closed coordinates", async t => {
    const f = await workspaceFixture(t);
    try {
      const revision = "a".repeat(40), commit = "b".repeat(40);
      const result = await f.request("GET", `/projects/project:1/workspace/history?revision=${revision}&path=src%2Ffile.ts&offset=50`);
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(f.calls.at(-1), ["history", "project:1", "tenant:1", revision, "src/file.ts", 50]);
      assert.equal((await f.request("GET", `/projects/project:1/workspace/history/${commit}/diff?revision=${revision}`)).statusCode, 200);
      for (const url of ["/projects/project:1/workspace/history?offset=-1", "/projects/project:1/workspace/history?unknown=yes",
        "/projects/project:1/workspace/history?revision=HEAD", "/projects/project:1/workspace/history?path=..%2Fprivate",
        `/projects/project:1/workspace/history/${commit}/diff`]) assert.equal((await f.request("GET", url)).statusCode, 400);
    } finally { await f.server.close(); }
  });
  await assertContractCase("UI-159/160: project-folder reads require exact project authority and safe revision coordinates", async (t) => {
    const f = await workspaceFixture(t), revision = `folder:${"a".repeat(64)}`;
    for (const [url, token, status] of [["/projects/project:1/workspace/folder/tree", "foreignTenant", 404],
      ["/projects/project:other/workspace/folder/tree", "human", 404],
      ["/projects/project:1/workspace/folder/tree?selectedPath=private", "human", 400],
      [`/projects/project:1/workspace/folder/file?revision=${revision}&path=../private`, "human", 400],
      ["/projects/project:1/workspace/folder/file?revision=main&path=readme.txt", "human", 400],
      ["/projects/project:1/workspace/folder/search?kind=references&query=", "human", 400],
      ["/projects/project:1/workspace/folder/search?kind=unknown&query=render", "human", 400],
      ["/projects/project:1/workspace/folder/search?kind=files&query=render&path=private", "human", 400]]) {
      assert.equal((await f.request("GET", url, undefined, token)).statusCode, status);
    }
    assert.equal(f.calls.length, 0);
    assert.equal((await f.request("GET", "/projects/project:1/workspace/folder/tree")).statusCode, 200);
    assert.deepEqual(f.calls.at(-1), ["folderTree", "project:1", "tenant:1", undefined, undefined]);
    const file = await f.request("GET", `/projects/project:1/workspace/folder/file?revision=${revision}&path=readme.txt`);
    assert.equal(file.statusCode, 200); assert.equal(file.body, "workspace");
    assert.deepEqual(f.calls.at(-1), ["folderFile", "project:1", "tenant:1", revision, "readme.txt"]);
    assert.equal(file.headers["cache-control"], "no-store");
    const search = await f.request("GET", "/projects/project:1/workspace/folder/search?kind=symbols&query=render");
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().results[0].resolution, "semantic");
    assert.equal(search.headers["cache-control"], "no-store");
    assert.equal(search.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(f.calls.at(-1), ["folderSearch", "project:1", "tenant:1", "symbols", "render"]);
    const snapshotUrl = `/projects/project:1/workspace/search?commit=${"b".repeat(40)}&kind=files&query=game`;
    assert.equal((await f.request("GET", snapshotUrl)).statusCode, 200);
    assert.deepEqual(f.calls.at(-1), ["revisionSearch", "project:1", "tenant:1", "b".repeat(40), "files", "game"]);
    assert.equal((await f.request("GET", snapshotUrl.replace("project:1", "project:other"))).statusCode, 404);
    assert.equal((await f.request("GET", snapshotUrl, undefined, "foreignTenant")).statusCode, 404);
    assert.equal((await f.request("GET", snapshotUrl.replace("b".repeat(40), "main"))).statusCode, 400);
    assert.equal((await f.request("GET", `${snapshotUrl}&path=private`)).statusCode, 400);
  });
  await assertContractCase("ADR-387/UI-176: a definitions search may name the one-based site it was asked from, and nothing else takes one", async (t) => {
    const f = await workspaceFixture(t), commit = "b".repeat(40);
    const folder = "/projects/project:1/workspace/folder/search?kind=definitions&query=render";
    for (const url of [`${folder}&path=src%2Fmain.ts&line=4`, `${folder}&path=src%2Fmain.ts&line=0&column=3`,
      `${folder}&path=src%2Fmain.ts&line=4&column=12345678`, `${folder}&path=..%2Fsecret.ts&line=4&column=3`,
      `${folder}&path=.git%2Fconfig&line=1&column=1`, `${folder}&path=src%2Fmain.ts&line=4&column=-3`,
      "/projects/project:1/workspace/folder/search?kind=symbols&query=render&path=src%2Fmain.ts&line=4&column=3",
      `${folder}&line=4&column=3`]) assert.equal((await f.request("GET", url)).statusCode, 400, url);
    assert.equal(f.calls.length, 0);
    assert.equal((await f.request("GET", `${folder}&path=src%2Fmain.ts&line=4&column=3`, undefined, "foreignTenant")).statusCode, 404);
    assert.equal((await f.request("GET", `${folder}&path=src%2Fmain.ts&line=4&column=3`)).statusCode, 200);
    assert.deepEqual(f.calls.at(-1), ["folderSearch", "project:1", "tenant:1", "definitions", "render", { path: "src/main.ts", line: 4, column: 3 }]);
    assert.equal((await f.request("GET", folder)).statusCode, 200);
    assert.deepEqual(f.calls.at(-1), ["folderSearch", "project:1", "tenant:1", "definitions", "render"]);
    const snapshot = `/projects/project:1/workspace/search?commit=${commit}&kind=definitions&query=render&path=src%2Fmain.ts&line=9&column=1`;
    assert.equal((await f.request("GET", snapshot)).statusCode, 200);
    assert.deepEqual(f.calls.at(-1), ["revisionSearch", "project:1", "tenant:1", commit, "definitions", "render", { path: "src/main.ts", line: 9, column: 1 }]);
    assert.equal((await f.request("GET", snapshot.replace("&column=1", ""))).statusCode, 400);
  });
  await assertContractCase("ADR-387/UI-176/NFR-SEC-001: Code mode reads, saves and deletes current files as the local human, with matching replay keys and text it can open again", async (t) => {
    const f = await workspaceFixture(t), fence = "c".repeat(64);
    /** Send one JSON command with a session and its replay header; a `null` key sends none. */
    const send = (method, payload, { token = "human", key = payload?.idempotencyKey } = {}) => f.server.inject({ method,
      url: "/projects/project:1/workspace/folder/file", payload,
      headers: { "x-orchestra-session": token, ...(key === null ? {} : { "idempotency-key": key }) } });
    const save = { idempotencyKey: "save:1", path: "src/app.ts", content: "﻿const a = 1;\r\n", expectedSha256: fence };
    for (const token of ["attempt", "manager", "oidc", "foreignTenant", "foreignSubject"]) {
      assert.equal((await send("PUT", save, { token })).statusCode, 404, token);
      assert.equal((await send("DELETE", { idempotencyKey: "delete:1", path: "src/app.ts", expectedSha256: fence }, { token })).statusCode, 404, token);
    }
    for (const [payload, options, status, code] of [[save, { key: "other" }, 400], [save, { key: null }, 400],
      [{ ...save, extra: true }, {}, 400], [{ ...save, path: "../private.ts" }, {}, 400], [{ ...save, path: ".git/config" }, {}, 400],
      [{ ...save, expectedSha256: "abc" }, {}, 400], [{ ...save, content: 7 }, {}, 400],
      [{ ...save, content: "nul\u0000byte" }, {}, 400, "PROJECT_WORKSPACE_TEXT_UNSUPPORTED"],
      [{ ...save, content: "half \ud800 pair" }, {}, 400, "PROJECT_WORKSPACE_TEXT_UNSUPPORTED"],
      [{ ...save, content: "a".repeat(1_048_577) }, {}, 400, "PROJECT_WORKSPACE_FILE_TOO_LARGE"]]) {
      const reply = await send("PUT", payload, options);
      assert.equal(reply.statusCode, status, JSON.stringify([payload.path, payload.expectedSha256, String(payload.content).slice(0, 12)]));
      if (code !== undefined) assert.equal(reply.json().code, code, "a refused text names its reason");
    }
    assert.equal(f.calls.length, 0, "nothing refused reaches the workspace service");
    const saved = await send("PUT", save);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json(), { path: "src/app.ts", sha256: "d".repeat(64) });
    assert.equal(saved.headers["cache-control"], "no-store");
    const [operation, projectId, tenantId, input] = f.calls.at(-1);
    assert.deepEqual([operation, projectId, tenantId, input.path, input.expectedSha256], ["folderWrite", "project:1", "tenant:1", "src/app.ts", fence]);
    assert.deepEqual([...input.content.subarray(0, 3)], [0xef, 0xbb, 0xbf], "a byte-order mark travels as U+FEFF and is written as UTF-8");
    assert.equal(new TextDecoder().decode(input.content.subarray(3)), "const a = 1;\r\n");
    assert.equal((await send("PUT", { ...save, idempotencyKey: "save:new", expectedSha256: null })).statusCode, 200, "null creates a new file");
    assert.equal(f.calls.at(-1)[3].expectedSha256, null);
    const deleted = await send("DELETE", { idempotencyKey: "delete:1", path: "src/app.ts", expectedSha256: fence });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.deepEqual(deleted.json(), { path: "src/app.ts", deleted: true });
    assert.deepEqual(f.calls.at(-1), ["folderDelete", "project:1", "tenant:1", { path: "src/app.ts", expectedSha256: fence }]);
    for (const payload of [{ idempotencyKey: "delete:2", path: "src/app.ts" }, { idempotencyKey: "delete:2", path: "src/app.ts", expectedSha256: null }]) {
      assert.equal((await send("DELETE", payload)).statusCode, 400);
    }
    const current = await f.request("GET", "/projects/project:1/workspace/folder/file?path=src%2Fapp.ts");
    assert.equal(current.statusCode, 200, current.body); assert.equal(current.body, "current");
    assert.deepEqual(f.calls.at(-1), ["folderCurrentFile", "project:1", "tenant:1", "src/app.ts"]);
    assert.equal((await f.request("GET", "/projects/project:1/workspace/folder/file?path=src%2Fapp.ts", undefined, "attempt")).statusCode, 404);
  });
  await assertContractCase("FR-GIT-001/PM-125/ADR-166: refresh HTTP carries exact Task commit authority and reports revoked replay as a typed receipt", async (t) => {
    const command = { repositoryId: "repository:1", repositoryGeneration: 1, sourceRef: "refs/heads/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:task" };
    let live = true;
    const taskGrant = { ...authority, subjectId: "attempt:1", actorId: "integrator:1", projectId: "project:1",
      agentAttemptId: "attempt:integrator", taskFence: { command }, /** Revoke the Task refresh grant after the first successful command. */
      async validate() {
        if (!live) throw Object.assign(new Error("PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED"), {
          statusCode: 409, orchestraReasonCode: "PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED" });
      } };
    const f = await workspaceFixture(t, taskGrant);

    const request = () => f.server.inject({ method: "POST", url: "/agent/v1/git-upstream/refresh",
      headers: { "x-orchestra-session": "attempt", "idempotency-key": command.refreshKey }, payload: command });
    const result = await request(); assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.json().commitSha, command.expectedSourceCommit);
    live = false;
    const revoked = await request(); assert.equal(revoked.statusCode, 409, revoked.body);
    assert.equal(revoked.json().code, "PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED");
    assert.equal(f.calls.filter(([operation]) => operation === "refreshUpstream").length, 1);
  });
  await verifyGitSubmissionAcknowledgementReplay();
  await assertContractCase("FR-GIT-001/NFR-SEC-001: workspace routes require the exact local human and project", async (t) => {
    const f = await workspaceFixture(t);
    for (const token of ["missing", "attempt", "manager", "oidc", "foreignTenant", "foreignSubject"]) {
      for (const [method, url, payload] of [
        ["POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath: f.source }],
        ["POST", "/projects/project:1/workspace/upstream/connect", { selectionId: "selection:1", repositoryId: "repository:1", repositoryGeneration: 1 }],
        ["GET", "/projects/project:1/workspace"],
        ["GET", "/projects/project:1/folder"],
        ["GET", "/projects/project:1/workspace/branches"],
        ["GET", "/projects/project:1/workspace/tree"],
        ["GET", "/projects/project:1/workspace/folder/search?kind=files&query=main"],
        ["GET", `/projects/project:1/workspace/search?commit=${"a".repeat(40)}&kind=files&query=main`],
        ["GET", `/projects/project:1/workspace/file?commit=${"a".repeat(40)}&path=source.js`],
        ["GET", "/projects/project:1/workspace/candidates/candidate:1/changes"],
        ["GET", "/projects/project:1/workspace/candidates/candidate:1/diff?path=source.js"],
        ["GET", "/projects/project:1/workspace/history"],
        ["GET", `/projects/project:1/workspace/history/${"a".repeat(40)}/diff?revision=${"b".repeat(40)}`],
      ]) {
        const denied = await f.request(method, url, payload, token);
        assert.equal(denied.statusCode, token === "missing" ? 401 : 404, denied.body);
      }
    }
    assert.deepEqual(f.calls, [], "denied requests never enter workspace custody");
    assert.equal((await f.request("GET", "/projects/project:foreign/workspace")).statusCode, 404);
    assert.equal((await f.request("GET", "/projects/project:unbound/workspace/tree")).statusCode, 404);
    assert.equal((await f.request("GET", "/projects/project:foreign/folder")).statusCode, 404);
    assert.equal((await f.request("GET", "/projects/project:1/folder?path=other")).statusCode, 400);
    const folder = await f.request("GET", "/projects/project:1/folder");
    assert.equal(folder.statusCode, 200);
    assert.deepEqual(folder.json(), { label: "Source" });
    assert.equal(folder.headers["cache-control"], "no-store");
    assert.deepEqual(f.calls.at(-1), ["folder", "project:1", "tenant:1"]);
  });

  await assertContractCase("FR-GIT-001/PM-125: reconnect accepts only opaque human grants; ungranted attempts cannot use Lead source refresh", async (t) => {
    const f = await workspaceFixture(t);
    const route = "/projects/project:1/workspace/upstream/connect";
    const connection = { selectionId: "selection:1", repositoryId: "repository:1", repositoryGeneration: 1 };
    for (const input of [{ ...connection, sourceRoot: f.source }, { ...connection, repositoryGeneration: 0 },
      { ...connection, selectionId: "../selection" }, { ...connection, repositoryPath: f.source }, {}]) {
      assert.equal((await f.request("POST", route, input)).statusCode, 400);
    }
    assert.deepEqual(f.calls, []);
    const connected = await f.request("POST", route, connection);
    assert.equal(connected.statusCode, 200, connected.body);
    assert.equal(connected.json().workspace.upstream.status, "connected");
    assert.deepEqual(f.calls.at(-1).slice(0, 3), ["connectUpstream", "project:1", connection]);
    const refresh = { repositoryId: "repository:1", repositoryGeneration: 1, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:1" };

    const request = (body, token = "manager", key = body.refreshKey) => f.server.inject({ method: "POST", url: "/agent/v1/git-upstream/refresh",
      headers: { "x-orchestra-session": token, "idempotency-key": key }, payload: body });
    for (const token of ["human", "attempt", "oidc", "foreignTenant", "foreignSubject"]) assert.equal((await request(refresh, token)).statusCode, 404);
    for (const input of [{ ...refresh, sourceRoot: f.source }, { ...refresh, projectId: "foreign" },
      { ...refresh, sourceRef: "main" }, { ...refresh, expectedSourceCommit: "HEAD" }, { ...refresh, expectedSourceVersion: -1 }]) {
      assert.equal((await request(input)).statusCode, 400);
    }
    assert.equal((await request(refresh, "manager", "different-key")).statusCode, 400);
    const refreshed = await request(refresh);
    assert.equal(refreshed.statusCode, 200, refreshed.body); assert.equal(refreshed.json().commitSha, refresh.expectedSourceCommit);
    assert.equal(refreshed.json().sourceRef, refresh.sourceRef); assert.equal(refreshed.json().sourceVersion, 1);
    assert.deepEqual(f.calls.at(-1), ["refreshUpstream", "project:1", refresh, "manager:1"]);
    assert.equal(refreshed.body.includes(f.source), false);
  });

  await assertContractCase("UI-159/160/FR-GIT-001: candidate reads have a closed exact identity/path contract and explicit limit errors", async (t) => {
    const f = await workspaceFixture(t);
    const route = "/projects/project:1/workspace/candidates/candidate:1";
    for (const suffix of ["/changes?commit=HEAD", "/changes?path=src/main.js", "/diff?commit=HEAD", "/diff?path=../secret",
      "/diff?path=.git/config", "/diff?path=.orchestra/private", "/diff?path=C%3A%2Fprivate", "/diff?path=a%5Cb", "/diff?path=a%00b",
      "/diff?path=src/main.js&path=other.js"]) {
      const invalid = await f.request("GET", route + suffix);
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    assert.equal((await f.request("GET", "/projects/project:foreign/workspace/candidates/candidate:1/changes")).statusCode, 404);
    assert.equal((await f.request("GET", "/projects/project:1/workspace/candidates/-invalid/changes")).statusCode, 400);
    assert.deepEqual(f.calls, [], "invalid/foreign requests never read custody");
    const changes = await f.request("GET", route + "/changes");
    assert.equal(changes.statusCode, 200, changes.body);
    assert.equal(changes.json().additions, 3);
    assert.deepEqual(f.calls.at(-1), ["changes", "project:1", "candidate:1", "tenant:1"]);
    const full = await f.request("GET", route + "/diff");
    const file = await f.request("GET", route + "/diff?path=src%2Fmain.js");
    for (const result of [changes, full, file]) {
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(result.headers["x-content-type-options"], "nosniff");
    }
    assert.deepEqual(f.calls.at(-1), ["diff", "project:1", "candidate:1", "tenant:1", "src/main.js"]);
    assert.equal(full.json().path, undefined);
    const limited = await f.request("GET", "/projects/project:1/workspace/candidates/candidate:oversized/diff");
    assert.equal(limited.statusCode, 409, limited.body);
    assert.equal(limited.json().code, "PROJECT_GIT_DIFF_LIMIT");
    assert.equal(limited.json().patch, undefined);
  });

  await assertContractCase("FR-GIT-001/NFR-SEC-001: native selections reject malformed paths and fence human, tenant, project and expiry", async (t) => {
    const f = await workspaceFixture(t);
    for (const payload of [null, [], {}, { mode: "managed", selectedPath: f.source },
      { mode: ["useFolder"], selectedPath: f.source }, { mode: "useFolder", selectedPath: [f.source] },
      { mode: "useFolder", selectedPath: f.source, unexpected: true }]) {
      assert.equal((await f.request("POST", "/native/project-workspace-selections", payload)).statusCode, 400);
    }
    for (const selectedPath of ["relative/path", parse(f.source).root, f.protectedRoot,
      `${f.source}\u0000`, join(f.source, ".git"), "\\\\server\\share", join(f.source, "missing")]) {
      const invalid = await f.request("POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath });
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    const selected = await f.request("POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath: f.source });
    assert.equal(selected.statusCode, 201, selected.body);
    assert.deepEqual(Object.keys(selected.json()).sort(), ["label", "mode", "selectionId"]);
    assert.equal(selected.body.includes(f.source), false, "the native grant response excludes host paths");
    const { selectionId } = selected.json();
    for (const [tenant, subject, project] of [["tenant:2", "human:1", "project:1"],
      ["tenant:1", "human:2", "project:1"]]) {
      assert.throws(() => f.selections.claim(selectionId, tenant, subject, project), /SELECTION_INVALID/u);
      assert.throws(() => f.selections.read(selectionId, tenant, subject), /SELECTION_INVALID/u);
    }
    const claimed = f.selections.claim(selectionId, "tenant:1", "human:1", "project:1");
    assert.equal(f.selections.read(selectionId, "tenant:1", "human:1").selectedPath, await realpath(f.source));
    assert.equal(claimed.selectedPath, await realpath(f.source));
    assert.equal(f.selections.claim(selectionId, "tenant:1", "human:1", "project:1").selectedPath, await realpath(f.source));
    if (process.platform === "win32") {
      const alternate = await f.request("POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath: f.source.toUpperCase() });
      assert.equal(alternate.statusCode, 201, alternate.body);
      assert.equal(f.selections.claim(alternate.json().selectionId, "tenant:1", "human:1", "project:1").selectedPath, await realpath(f.source));
    }
    const linked = join(f.source, "linked");
    await symlink(f.protectedRoot, linked, "junction");
    assert.equal((await f.request("POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath: linked })).statusCode, 400);
    assert.throws(() => f.selections.claim(selectionId, "tenant:1", "human:1", "project:2"), /SELECTION_INVALID/u);
    f.advance(15 * 60_000);
    assert.throws(() => f.selections.read(selectionId, "tenant:1", "human:1"), /SELECTION_INVALID/u);
    assert.throws(() => f.selections.claim(selectionId, "tenant:1", "human:1", "project:1"), /SELECTION_INVALID/u);
  });

  await assertContractCase("FR-GIT-001/NFR-SEC-001: workspace reads use only closed exact commit and relative path inputs", async (t) => {
    const f = await workspaceFixture(t);
    const sha = "a".repeat(40);
    for (const suffix of ["?commit=HEAD", `?commit=${sha}&extra=x`, "?prefix=../secret", "?prefix=.git/config",
      "?prefix=.orchestra/private", "?prefix=C%3A%2Fprivate", "?prefix=a%5Cb", "?prefix=a%00b"]) {
      const invalid = await f.request("GET", `/projects/project:1/workspace/tree${suffix}`);
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    for (const suffix of [`?commit=${sha}`, `?commit=${sha}&path=..%2Fsecret`, `?commit=${sha}&path=.git/config`,
      `?commit=${sha}&path=source.js&extra=x`, "?commit=HEAD&path=source.js"]) {
      const invalid = await f.request("GET", `/projects/project:1/workspace/file${suffix}`);
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    assert.equal(f.calls.some(([operation]) => operation === "tree" || operation === "file"), false);
    const tree = await f.request("GET", `/projects/project:1/workspace/tree?commit=${sha}&prefix=src`);
    assert.equal(tree.statusCode, 200, tree.body);
    assert.deepEqual(f.calls.at(-1), ["tree", "project:1", "tenant:1", sha, "src"]);
    const file = await f.request("GET", `/projects/project:1/workspace/file?commit=${sha}&path=src/main.js`);
    assert.equal(file.statusCode, 200, file.body);
    assert.deepEqual(file.rawPayload, Buffer.from([0, 1, 2, 255]));
    assert.equal(file.headers["cache-control"], "no-store");
    assert.equal(file.headers["x-content-type-options"], "nosniff");
    assert.equal(file.headers["content-type"], "application/octet-stream");
  });

  await assertContractCase("UI-159/FR-GIT-001: branch snapshots use a closed read-only project route and exact SHA reads", async (t) => {
    const f = await workspaceFixture(t);
    for (const query of ["?branch=main", "?includeAttempts=true", "?commit=HEAD"]) {
      assert.equal((await f.request("GET", "/projects/project:1/workspace/branches" + query)).statusCode, 400);
    }
    assert.deepEqual(f.calls, []);
    const result = await f.request("GET", "/projects/project:1/workspace/branches");
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(Object.keys(result.json()), ["branches"]);
    assert.deepEqual(result.json().branches.map(({ kind }) => kind), ["integrated", "candidate", "source"]);
    assert.deepEqual(f.calls.at(-1), ["branches", "project:1", "tenant:1"]);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.headers["x-content-type-options"], "nosniff");
    for (const branch of result.json().branches) {
      const tree = await f.request("GET", `/projects/project:1/workspace/tree?commit=${branch.commitSha}`);
      assert.equal(tree.statusCode, 200, tree.body);
      assert.equal(tree.json().commitSha, branch.commitSha);
    }
    assert.equal((await f.request("GET", "/projects/project:unbound/workspace/branches")).statusCode, 404);
    assert.equal((await f.request("GET", "/projects/project:foreign/workspace/branches")).statusCode, 404);
  });

  await assertContractCase("FR-GIT-002/FR-RUNTIME-004: installed evidence accepts product-generated core.longpaths configuration", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-git-longpaths-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const seed = join(root, "seed");
    // Derive the physical path depth rather than relying on a possible Windows 8.3 alias.
    const worktree = join(root, "a".repeat(Math.max(32, 240 - (await realpath(root)).length - 1)));
    await mkdir(seed);

    /** Run isolated Git commands with hooks, signing and ambient configuration disabled. */
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgSign=false",
      "-c", "core.autocrlf=false", "-c", "core.longpaths=true", ...args], { cwd: seed, encoding: "utf8", windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" } }).trim();
    git("init", "--initial-branch=orchestra/attempt/task-test");
    git("config", "user.name", "Evidence Test");
    git("config", "user.email", "evidence@orchestra.invalid");
    git("config", "core.longpaths", "true");
    git("config", "core.autocrlf", "false");
    await writeFile(join(seed, "source.txt"), "source\n");
    git("add", "--", "source.txt");
    git("commit", "-m", "temporary test baseline");
    const sha = git("rev-parse", "HEAD");
    // Move the initialized repository to the admitted checkout-depth boundary before evidence capture.
    await rename(seed, worktree);
    const evidence = await captureTaskGitEvidence({ manifestId: "manifest:1", manifestDigest: "sha256:manifest",
      workspace: { repository: "repository:1", executionRoot: root, worktreePath: worktree,
        branch: "orchestra/attempt/task-test", baseSha: sha, initialHead: sha, fence: 1 } });
    assert.equal(evidence.workspace.headSha, sha);
    assert.equal(evidence.commitSha, sha, "unchanged Git work still reports its observed commit");
    assert.equal(evidence.patch, null);
  });
}

/** A lost bridge acknowledgement must replay the already committed exact submission. */
export async function verifyGitSubmissionAcknowledgementReplay() {
  await assertContractCase("FR-GIT-004/PM-126: a committed Git Task submission replays its lost bridge acknowledgement", async (t) => {
    /** Run isolated Git commands with hooks, signing and ambient configuration disabled. */
    const git = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work" };
    const packet = { agentId: "agent:1", attemptId: "attempt:1", executorId: "executor:1", task: {
      workItemId: "task:1", workItemVersion: 4,
      scope: { tenantId: "tenant:1", projectId: "project:1", journeyId: "journey:1" },
      managerTask: { action: "work", artifactPolicy: "workspaceChanges" },
    } };
    const state = { id: "task:1", kind: "implementation", parentId: "feature:1", projectId: "project:1",
      workspaceId: "workspace:1", lifecycle: "IN_PROGRESS", version: 4, classification: ["internal"],
      aclSnapshotId: "acl:1", retentionPolicyId: "retention:1", executionContract: { git },
      submissions: [],
      assignments: [{ active: true, owner: { kind: "agent", id: "agent:1", agentAttemptId: "attempt:1" } }] };
    let jiraWrites = 0;
    let submissionFingerprint;
    let bridgeCalls = 0;
    let seals = 0;
    const tasks = new ConsultantTaskService({
      workItems: { /** Return the current Task state for submission validation. */
      async read() { return structuredClone(state); },

        /** Append one submission by idempotency fingerprint, then deduplicate its exact replay. */
        async submitCandidate(command) {
          if (submissionFingerprint !== undefined && submissionFingerprint !== command.idempotencyFingerprint) {
            return { append: { status: "idempotencyConflict" }, requestedState: structuredClone(state) };
          }
          const status = state.lifecycle === "VERIFYING" ? "deduplicated" : "appended";
          if (status === "appended") {
            submissionFingerprint = command.idempotencyFingerprint;
            jiraWrites++; state.lifecycle = "VERIFYING"; state.version++;
            state.submissions.push({ ...structuredClone(command.submission), submittedBy: {
              kind: "agent", id: packet.agentId, agentAttemptId: packet.attemptId, executorId: packet.executorId,
            } });
          }
          return { append: { status }, requestedState: structuredClone(state) };
        } },
      projectJira: async () => ({ items: [], truncated: false, asOfPosition: "0" }),
      digest: (value) => createHash("sha256").update(value).digest("hex"), uuid: () => "unused",
      // ADR-271: an explicitly reviewed Git Task stays VERIFYING for the Agent's decision.
      reviewRequired: async () => true,
    });
    const ids = { nextId: () => "test:1" };
    const server = await buildHttpServer({ authenticator: auth, requestIds: ids, correlationIds: ids,

      /** Bind the agent update route to a stateful submission service and one injected lost acknowledgement. */
      registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet,
          workingSetSession: () => ({ packet, workspaceRoot: "C:\\private\\attempt", continuity: { fence: 1 } }),

          /** Inject one lost bridge acknowledgement before returning the durable update coordinate. */
          async update() {
            if (++bridgeCalls === 1) throw new Error("INJECTED_LOST_BRIDGE_ACKNOWLEDGEMENT");
            return { eventRef: "event:submission", workItemId: "task:1", attemptId: "attempt:1", kind: "submission" };
          },
        }, undefined, tasks, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {

          /** Run the supplied validation and count the sole Git candidate seal. */
          async prepareSubmission(input) { await input.validate(); seals++; return { candidateId: "candidate:1" }; },
        });
      },
    });
    t.after(() => server.close());
    const command = { method: "POST", url: "/agent/v1/updates", headers: { authorization: "attempt" },
      payload: { kind: "submission", summary: "Exact commit complete.", idempotencyKey: "submission:1", artifactRefs: [], checkRefs: [] } };
    const first = await server.inject(command);
    assert.equal(first.statusCode, 409, first.body);
    assert.equal(first.json().code, "INJECTED_LOST_BRIDGE_ACKNOWLEDGEMENT");
    assert.equal(state.lifecycle, "VERIFYING");
    assert.equal(jiraWrites, 1);
    const retry = await server.inject(command);
    t.diagnostic(JSON.stringify({ first: first.statusCode, retry: retry.statusCode, body: retry.json(), jiraWrites, bridgeCalls, seals }));
    assert.equal(retry.statusCode, 202, "the exact acknowledgement retry must pass through VERIFYING without repeating publication");
    assert.equal(jiraWrites, 1);
    assert.equal(bridgeCalls, 2);
    assert.equal(seals, 1, "the acknowledgement replay has no Git side effect");
    for (const payload of [
      { ...command.payload, summary: "Changed body under the same key." },
      { ...command.payload, artifactRefs: ["artifact:changed"] },
      { ...command.payload, checkRefs: ["check:changed"] },
      { ...command.payload, idempotencyKey: "submission:other" },
    ]) {
      const rejected = await server.inject({ ...command, payload });
      assert.equal(rejected.statusCode, 409, rejected.body);
    }
    state.assignments[0].owner.agentAttemptId = "attempt:replacement";
    assert.equal((await server.inject(command)).statusCode, 409);
    state.assignments[0].owner.agentAttemptId = packet.attemptId;
    state.lifecycle = "RESOLVED";
    assert.equal((await server.inject(command)).statusCode, 409);
    assert.equal(jiraWrites, 1);
    assert.equal(bridgeCalls, 2);
    assert.equal(seals, 1);
  });
}
