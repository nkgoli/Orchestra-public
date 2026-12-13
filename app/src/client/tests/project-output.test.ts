/** Checks revision-pinned output and Git reads and bounded response validation through scripted HTTP. */

import { it, expect } from "vitest";
import { ProjectOutputClient } from "../project-output.js";
import { createProjectWorkspaceFilesClient } from "../project-workspace-files.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { createProjectGitChangesClient, validateGitChangesSummary, validateGitDiff, validateRequestUndoResult, validateTaskUndoResult } from "../project-git-changes.js";
import { ProjectChecksClient } from "../project-checks.js";
import { gitChangeFixture, gitChangesSummaryFixture } from "../../../../testkit/ui/fake-project-git-changes.js";
import { validateCommitHistory, validateCommitHistoryDiff } from "../../core/project-git-changes.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

it("UI-157/NFR-MNT-001: project-output scenario", async () => {
  await assertUICase("UI-120/123/173/NFR-SEC-001: linked reports are authenticated bounded service reads with complete inert text DTOs", async () => {
    const signal = new AbortController().signal, reference = "C:/retained/local-01234567-89ab-4cde-8fab-0123456789ab/evidence/REPORT.md";
    const content = "# Report\n\nSaved résumé and Ω.\n";
    const file = { relativePath: "evidence/REPORT.md", content, mediaType: "text/markdown", language: "markdown",
      byteLength: new TextEncoder().encode(content).byteLength, truncated: false };
    const calls: { url: URL; init?: RequestInit }[] = [];
    let reply = () => Response.json(file);
    const client = createProjectWorkspaceFilesClient(bootstrap, async (input, init) => {
      calls.push({ url: new URL(String(input)), ...(init === undefined ? {} : { init }) }); return reply();
    });
    await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal })).resolves.toEqual(file);
    expect(calls[0]!.url.pathname).toBe("/projects/linked-file");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ projectId: "project:one", ref: reference });
    expect(calls[0]!.init).toMatchObject({ method: "GET", signal, credentials: "omit", cache: "no-store", redirect: "error" });
    expect(new Headers(calls[0]!.init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    expect(String(calls[0]!.url)).not.toContain(bootstrap.sessionAuthorization);
    // Even a forged caller supplies only a selector; this port never fetches the selected reference as a URL.
    const forged = "https://outside.example/private.md";
    await client.readLinkedFile!({ projectId: "project:one", reference: forged, signal });
    expect(calls.at(-1)!.url.origin).toBe(new URL(bootstrap.serviceBaseUrl).origin);
    expect(calls.at(-1)!.url.searchParams.get("ref")).toBe(forged);

    for (const changed of [
      { relativePath: "../outside.md" }, { relativePath: "C:/private.md" }, { relativePath: ".git/hidden.md" }, { relativePath: "run.exe" },
      { content: null }, { content: "x\0y", byteLength: 3 }, { mediaType: "text/html" }, { language: "javascript" }, { truncated: true },
      { byteLength: -1 }, { byteLength: 1.5 }, { byteLength: content.length }, { byteLength: file.byteLength + 1 }, { byteLength: 16 * 1_048_576 + 1 }, { extra: "private" },
    ]) {
      reply = () => Response.json({ ...file, ...changed });
      await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    for (const invalid of [() => Response.json(null), () => Response.json([]), () => new Response("{", { headers: { "content-type": "application/json" } }),
      () => new Response("{}", { headers: { "content-type": "text/html" } })]) {
      reply = invalid;
      await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    reply = () => new Response("{}", { headers: { "content-type": "application/json", "content-length": String(16 * 1_048_576 * 6 + 8_193) } });
    await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_TOO_LARGE");
    for (const status of [401, 403, 404, 503]) {
      reply = () => new Response("private failure body", { status });
      await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal })).rejects.toThrow("PROJECT_WORKSPACE_UNAVAILABLE");
    }
    const before = calls.length, abort = new AbortController(); abort.abort();
    await expect(client.readLinkedFile!({ projectId: "project:one", reference, signal: abort.signal })).rejects.toThrow();
    for (const invalid of ["", "x".repeat(4097), "private\0report.md", "private\nreport.md"]) {
      await expect(client.readLinkedFile!({ projectId: "project:one", reference: invalid, signal })).rejects.toThrow("PROJECT_WORKSPACE_REQUEST_INVALID");
    }
    expect(calls).toHaveLength(before);
  }, { before: [], after: [] });

  await assertUICase("UI-173/NFR-SEC-001: report-file aliases require matching canonical report metadata without weakening exact artifact reads", async () => {
    const digest = "a".repeat(64), signal = new AbortController().signal;
    const artifact = { id: "report:memory:actual", type: "research", title: "Saved report", mediaType: "text/markdown", sha256: digest,
      version: 1, savedBy: "agent", savedAt: "2026-11-15T12:00:00.000Z", cite: "Artifacts/report:memory:actual" };
    const read = { artifact, content: "# Saved report" }, calls: URL[] = [];
    let reply = () => Response.json(read);
    const client = createProjectWorkspaceFilesClient(bootstrap, async input => { calls.push(new URL(String(input))); return reply(); });
    const request = { projectId: "project:one", id: `report-file:${digest}`, signal };
    await expect(client.readArtifact!(request)).resolves.toEqual(read);
    expect(calls[0]!.pathname).toBe("/projects/project%3Aone/artifacts/read");
    expect(calls[0]!.searchParams.get("id")).toBe(request.id);
    for (const changed of [{ id: "design:other" }, { type: "evidence" }, { mediaType: "text/plain" }, { sha256: "b".repeat(64) }, { sha256: undefined }]) {
      reply = () => Response.json({ ...read, artifact: { ...artifact, ...changed } });
      await expect(client.readArtifact!(request)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    for (const changed of [{ content: undefined, outline: "# Outline" }, { path: "REPORT.md", mediaType: "text/markdown" }]) {
      reply = () => Response.json({ ...read, ...changed });
      await expect(client.readArtifact!(request)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    reply = () => Response.json(read);
    await expect(client.readArtifact!({ ...request, path: "REPORT.md" })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    await expect(client.readArtifact!({ ...request, id: "report:memory:other" })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    await expect(client.readArtifact!({ ...request, id: artifact.id })).resolves.toEqual(read);
  }, { before: [], after: [] });

  await assertUICase("ADR-300/343/344/UI-159: the Git changes client reads, reads check output and undoes a request; finished results merge in the service", async () => {
    const client = createProjectGitChangesClient(bootstrap, async () => Response.json({}));
    expect(Object.keys(client).sort()).toEqual(["previewTaskUndo", "readChecks", "readDiff", "readHistory", "readHistoryDiff", "readSummary", "undoRequest", "undoTask"]);
  }, { before: [], after: [] });
  await assertUICase("P10CHECKS-01/ADR-344: a result's check output is read for that result only and parsed by the shared contract", async () => {
    const run = { candidateId: "candidate:work", status: "failed", startedAt: "2026-10-03T12:00:00.000Z", completedAt: "2026-10-03T12:01:00.000Z",
      checks: [{ name: "Tests", command: "npm test", status: "failed", exitCode: 1, durationMs: 900, output: "expected 2, got 3\n" },
        { name: "Lint", status: "skipped" }] };
    const calls: { url: URL; init?: RequestInit }[] = [];
    const signal = new AbortController().signal;
    const client = createProjectGitChangesClient(bootstrap, async (input, init) => {
      calls.push({ url: new URL(String(input)), ...(init === undefined ? {} : { init }) });
      return Response.json(run);
    });
    await expect(client.readChecks!("project:one", "candidate:work", signal)).resolves.toEqual(run);
    expect(calls[0]!.url.pathname).toBe("/projects/project%3Aone/workspace/candidates/candidate%3Awork/checks");
    expect(calls[0]!.init).toMatchObject({ method: "GET", signal, credentials: "omit", redirect: "error", cache: "no-store" });
    expect(new Headers(calls[0]!.init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    for (const value of [{ ...run, candidateId: "candidate:other" }, { ...run, status: "held" }, { ...run, extra: true },
      { ...run, checks: Array.from({ length: 9 }, (_, index) => ({ name: `Check ${index}`, status: "passed" })) },
      { ...run, checks: [{ name: "Tests", status: "failed", output: "x".repeat(16_385) }] },
      { ...run, checks: [{ name: "Tests", status: "error", reasonCode: "not a code" }] }]) {
      const bad = createProjectGitChangesClient(bootstrap, async () => Response.json(value));
      await expect(bad.readChecks!("project:one", "candidate:work", signal)).rejects.toThrow("RESPONSE_INVALID");
    }
    const refused = createProjectGitChangesClient(bootstrap, async () => new Response("private payload", { status: 404 }));
    await expect(refused.readChecks!("project:one", "candidate:work", signal)).rejects.toThrow("REFUSED");
  }, { before: [], after: [] });
  await assertUICase("P10CHECKS-01/ADR-344/NFR-SEC-001: the check list loads and saves under its version and names only typed refusals", async () => {
    const view = { version: 1, settings: { commands: [{ name: "Tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 10 },
      limits: { commands: 8, name: 60, command: 2000, timeoutMinutes: { minimum: 1, maximum: 120, default: 10 } } };
    const calls: { url: URL; init?: RequestInit }[] = [];
    const client = new ProjectChecksClient(bootstrap, async (input, init) => {
      calls.push({ url: new URL(String(input)), ...(init === undefined ? {} : { init }) });
      return Response.json(init?.method === "PUT" ? { ...view, version: 2, settings: JSON.parse(String(init.body)).settings } : view);
    });
    await expect(client.load("project:one")).resolves.toEqual(view);
    expect(calls[0]!.url.pathname).toBe("/projects/project%3Aone/checks");
    expect(calls[0]!.init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", cache: "no-store" });
    expect(new Headers(calls[0]!.init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    const settings = { commands: [{ name: "Lint", command: "npm run lint" }], holdMerge: false, timeoutMinutes: 5 };
    await expect(client.save("project:one", 1, settings)).resolves.toMatchObject({ version: 2, settings });
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(calls[1]!.init?.method).toBe("PUT");
    expect(body).toMatchObject({ expectedVersion: 1, settings });
    expect(new Headers(calls[1]!.init?.headers).get("Idempotency-Key")).toBe(body.idempotencyKey);
    for (const [status, response, code] of [[400, { status: 400, code: "PROJECT_CHECKS_NAME_REPEATED" }, "PROJECT_CHECKS_NAME_REPEATED"],
      [409, { status: 409, code: "PROJECT_CHECKS_CHANGED" }, "PROJECT_CHECKS_CHANGED"],
      [400, { status: 400, code: "SOMETHING_ELSE" }, "PROJECT_CHECKS_REFUSED"], [500, "private payload", "PROJECT_CHECKS_REFUSED"]] as const) {
      const refused = new ProjectChecksClient(bootstrap, async () => typeof response === "string" ? new Response(response, { status })
        : Response.json(response, { status, headers: { "content-type": "application/problem+json" } }));
      await expect(refused.save("project:one", 1, settings)).rejects.toThrow(code);
    }
    for (const value of [{ ...view, version: -1 }, { ...view, settings: { ...view.settings, commands: Array.from({ length: 9 },
      (_, index) => ({ name: `Check ${index}`, command: "true" })) } }, { ...view, extra: true }]) {
      await expect(new ProjectChecksClient(bootstrap, async () => Response.json(value)).load("project:one")).rejects.toThrow("PROJECT_CHECKS_INVALID");
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-497: a Task's undo and go-back post the human's command, name only the kept result and accept only typed answers", async () => {
    const calls: { url: URL; init?: RequestInit }[] = [];
    const back = { workItemId: "task:one", keepCandidateId: "candidate:one", status: "undone", commitSha: "f".repeat(40) };
    let reply: unknown = back;
    const client = createProjectGitChangesClient(bootstrap, async (input, init) => {
      calls.push({ url: new URL(String(input)), ...(init === undefined ? {} : { init }) });
      return Response.json(reply);
    });
    await expect(client.undoTask!("project:one", "task:one", "candidate:one", "task-undo:1")).resolves.toEqual(back);
    expect(calls[0]!.url.pathname).toBe("/projects/project%3Aone/tasks/task%3Aone/undo");
    expect(new Headers(calls[0]!.init?.headers).get("Idempotency-Key")).toBe("task-undo:1");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ idempotencyKey: "task-undo:1", keepCandidateId: "candidate:one" });
    reply = { workItemId: "task:one", status: "undone", commitSha: "f".repeat(40) };
    await expect(client.undoTask!("project:one", "task:one", undefined, "task-undo:2")).resolves.toEqual(reply);
    expect(JSON.parse(String(calls[1]!.init?.body)), "an undo of the whole Task names no result").toEqual({ idempotencyKey: "task-undo:2" });
    await expect(client.undoTask!("project:one", "task:one", "bad id", "task-undo:3")).rejects.toThrow("RESPONSE_INVALID");
    expect(calls).toHaveLength(2);
    const preview = { workItemId: "task:one", previewKey: "b".repeat(64), targetCommit: "c".repeat(40),
      files: ["a.ts"], fileCount: 1, tasks: [{ workItemId: "task:two", title: "Related" }], taskCount: 1 };
    reply = preview;
    await expect(client.previewTaskUndo!("project:one", "task:one", undefined, new AbortController().signal)).resolves.toEqual(preview);
    expect(calls[2]!.url.pathname).toBe("/projects/project%3Aone/tasks/task%3Aone/undo-preview");
    reply = { workItemId: "task:one", status: "undone", commitSha: "f".repeat(40) };
    await client.undoTask!("project:one", "task:one", undefined, "task-undo:confirmed", preview.previewKey);
    expect(JSON.parse(String(calls[3]!.init?.body)).previewKey).toBe(preview.previewKey);
    for (const value of [{ files: ["../bad"] }, { previewKey: "bad" }, { fileCount: 2 }, { keepCandidateId: "other" }]) {
      reply = { ...preview, ...value };
      await expect(client.previewTaskUndo!("project:one", "task:one", undefined, new AbortController().signal)).rejects.toThrow("RESPONSE_INVALID");
    }
    for (const value of [{ ...back, keepCandidateId: "candidate:two" }, { ...back, workItemId: "task:two" }, { ...back, extra: true },
      { workItemId: "task:one", keepCandidateId: "candidate:one", status: "undone" }]) {
      expect(() => validateTaskUndoResult(value, "task:one", "candidate:one")).toThrow("RESPONSE_INVALID");
    }
    expect(() => validateTaskUndoResult(back, "task:one", undefined), "an answer for a go-back is not an undo of the whole Task").toThrow("RESPONSE_INVALID");
    for (const [status, body, code] of [[409, { status: 409, code: "TASK_UNDO_RESULT_NOT_FOUND" }, "TASK_UNDO_RESULT_NOT_FOUND"],
      [409, { status: 409, code: "REQUEST_UNDO_TASKS_ACTIVE" }, "REQUEST_UNDO_TASKS_ACTIVE"], [404, { code: "TASK_NOT_FOUND" }, "REQUEST_UNDO_REFUSED"]] as const) {
      const refused = createProjectGitChangesClient(bootstrap, async () => Response.json(body, { status, headers: { "content-type": "application/problem+json" } }));
      await expect(refused.undoTask!("project:one", "task:one", undefined, "task-undo:4")).rejects.toThrow(code);
    }
  }, { before: [], after: [] });
  await assertUICase("P10UNDO-01/ADR-343: the undo posts the human's command once and names only typed refusals", async () => {
    const calls: { url: URL; init?: RequestInit }[] = [];
    const undone = { requestId: "request:one", status: "undone", commitSha: "e".repeat(40) };
    const client = createProjectGitChangesClient(bootstrap, async (input, init) => {
      calls.push({ url: new URL(String(input)), ...(init === undefined ? {} : { init }) });
      return Response.json(undone);
    });
    await expect(client.undoRequest!("project:one", "request:one", "request-undo:1")).resolves.toEqual(undone);
    expect(calls[0]!.url.pathname).toBe("/projects/project%3Aone/requests/request%3Aone/undo");
    expect(calls[0]!.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store" });
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    expect(headers.get("Idempotency-Key")).toBe("request-undo:1");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ idempotencyKey: "request-undo:1" });
    await expect(client.undoRequest!("project:one", "request:one", "bad key!")).rejects.toThrow("RESPONSE_INVALID");
    await expect(client.undoRequest!("project:one", "../other", "request-undo:2")).rejects.toThrow("RESPONSE_INVALID");
    expect(calls).toHaveLength(1);
    expect(validateRequestUndoResult({ requestId: "request:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" }, "request:one").status)
      .toBe("blocked");
    for (const value of [{ ...undone, requestId: "request:other" }, { requestId: "request:one", status: "undone" },
      { requestId: "request:one", status: "blocked" }, { ...undone, extra: true }, { ...undone, commitSha: "short" },
      { requestId: "request:one", status: "blocked", reasonCode: "not a code" }, { ...undone, status: "merged" }]) {
      expect(() => validateRequestUndoResult(value, "request:one")).toThrow("RESPONSE_INVALID");
    }
    for (const [status, body, code] of [[409, { status: 409, code: "REQUEST_UNDO_TASKS_ACTIVE" }, "REQUEST_UNDO_TASKS_ACTIVE"],
      [409, { status: 409, code: "PROJECT_GIT_WORKSPACE_DIRTY" }, "PROJECT_GIT_WORKSPACE_DIRTY"],
      [409, { status: 409, code: "SOMETHING private" }, "REQUEST_UNDO_UNAVAILABLE"], [404, { code: "REQUEST_NOT_FOUND" }, "REQUEST_UNDO_REFUSED"],
      [503, "private payload", "REQUEST_UNDO_UNAVAILABLE"]] as const) {
      const refused = createProjectGitChangesClient(bootstrap, async () => typeof body === "string" ? new Response(body, { status })
        : Response.json(body, { status, headers: { "content-type": "application/problem+json" } }));
      await expect(refused.undoRequest!("project:one", "request:one", "request-undo:3")).rejects.toThrow(code);
    }
  }, { before: [], after: [] });
  await assertUICase("UI-159/160: history client pins exact revisions, filters and validates immutable responses", async () => {
    const revision = "a".repeat(40), commitSha = "b".repeat(40), signal = new AbortController().signal;
    const history = { revision, path: "src/app.ts", offset: 50, entries: [{ commitSha, subject: "Change", author: "Author", committedAt: "2026-09-13T00:00:00Z" }] };
    const diff = { revision, commitSha, path: history.path, patch: "diff --git a/a b/a\n+new\n" };
    const calls: { url: URL; init?: RequestInit }[] = [];
    const client = createProjectGitChangesClient(bootstrap, async (input, init) => {
      const url = new URL(String(input)); calls.push({ url, ...(init === undefined ? {} : { init }) });
      return Response.json(url.pathname.endsWith("/diff") ? diff : history);
    });
    await expect(client.readHistory!("project:one", signal, { revision, path: history.path, offset: 50 })).resolves.toEqual(history);
    await expect(client.readHistoryDiff!("project:one", revision, commitSha, signal, history.path)).resolves.toEqual(diff);
    expect(calls[0]!.url.pathname).toBe("/projects/project%3Aone/workspace/history");
    expect(calls[0]!.url.searchParams.get("revision")).toBe(revision);
    expect(calls[0]!.url.searchParams.get("offset")).toBe("50");
    expect(new Headers(calls[1]!.init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    for (const invalid of [{ ...history, revision: commitSha }, { ...history, path: "other.ts" }, { ...history, nextOffset: 100 },
      { ...history, entries: [history.entries[0], history.entries[0]] }]) expect(() => validateCommitHistory(invalid, { revision, path: history.path, offset: 50 })).toThrow();
    expect(() => validateCommitHistoryDiff({ ...diff, revision: commitSha }, diff)).toThrow();
    expect(() => validateCommitHistoryDiff({ ...diff, patch: "+x\n".repeat(20_001) }, diff)).toThrow("TOO_LARGE");
    await expect(client.readHistory!("project:one", signal, { offset: -1 })).rejects.toThrow();
  }, { before: [], after: [] });
  await assertUICase("UI-169: saved output requests carry exact Task, submission and revision coordinates", async () => {
    const output = { workItemId: "task:one", submissionId: "submission:one", outputRevision: "a".repeat(64) };
    const calls: string[] = [];
    const client = new ProjectOutputClient(bootstrap, async (input) => {
      calls.push(String(input));
      return Response.json({ relativePath: "result.csv", content: "title,author\nA,B\n", mediaType: "text/plain", language: "text", byteLength: 17, truncated: false });
    });
    await client.read("project:one", "result.csv", undefined, undefined, output);
    const query = new URL(calls[0]!).searchParams;
    for (const [key, value] of Object.entries(output)) expect(query.get(key)).toBe(value);
    expect(query.has("agentAttemptId")).toBe(false);
    await expect(client.read("project:one", "result.csv", undefined, "attempt:one", output)).rejects.toThrow();
    await expect(client.read("project:one", "result.csv", undefined, undefined, { ...output, outputRevision: "short" })).rejects.toThrow();
    expect(calls).toHaveLength(1);

    const path = "videos/clip/video.MP4";
    const videos = new ProjectOutputClient(bootstrap, async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/projects/output-file/media");
      expect(Object.fromEntries(url.searchParams)).toEqual({ projectId: "project:one", relativePath: path, ...output });
      expect(new Headers(init?.headers).get("Accept")).toBe("video/mp4");
      expect(new Headers(init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4", "content-length": "3" } });
    });
    await expect(videos.read("project:one", path, undefined, undefined, output)).resolves.toMatchObject({ kind: "media", mediaType: "video/mp4", relativePath: path });
    const model = new ProjectOutputClient(bootstrap, async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/projects/output-file/media");
      expect(Object.fromEntries(url.searchParams)).toEqual({ projectId: "project:one", relativePath: "model.stl", ...output });
      expect(new Headers(init?.headers).get("Accept")).toBe("model/stl");
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "model/stl", "content-length": "3" } });
    });
    await expect(model.read("project:one", "model.stl", undefined, undefined, output)).resolves.toMatchObject({ mediaType: "model/stl" });
    await expect(model.read("project:one", "model.stl")).rejects.toThrow("PROJECT_OUTPUT_REFERENCE_INVALID");
    await expect(model.read("project:one", "model.stl", undefined, "attempt:one")).rejects.toThrow("PROJECT_OUTPUT_REFERENCE_INVALID");
    await expect(videos.read("project:one", path)).rejects.toThrow("PROJECT_OUTPUT_REFERENCE_INVALID");
    await expect(videos.read("project:one", path, undefined, "attempt:current")).rejects.toThrow("PROJECT_OUTPUT_REFERENCE_INVALID");
  }, { before: [], after: [] });
  await assertUICase("UI-159/160: Git changes client authenticates exact candidate reads and refuses mismatches, estimates and partial patches", async () => {
    const summary = gitChangesSummaryFixture(), change = gitChangeFixture(), signal = new AbortController().signal;
    const patch = "diff --git a/a b/a\r\n-<script>old</script>\r\n+new\r\n";
    const diff = { candidateId: change.candidateId, baseCommit: change.baseCommit, commitSha: change.commitSha, patch };
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createProjectGitChangesClient(bootstrap, async (input, init) => {
      const url = new URL(String(input)); calls.push({ url: String(input), init });
      return Response.json(url.pathname.endsWith("/changes") ? summary : { ...diff, ...(url.searchParams.has("path") ? { path: url.searchParams.get("path") } : {}) });
    });
    await expect(client.readSummary("project:one", change.candidateId, signal)).resolves.toEqual(summary);
    await expect(client.readDiff("project:one", change.candidateId, signal)).resolves.toEqual(diff);
    await expect(client.readDiff("project:one", change.candidateId, signal, "src/app.ts")).resolves.toMatchObject({ path: "src/app.ts", patch });
    expect(calls[0]?.url).toContain("/projects/project%3Aone/workspace/candidates/candidate%3Awork/changes");
    expect(calls[2]?.url).toContain("?path=src%2Fapp.ts");
    for (const call of calls) {
      expect(call.init).toMatchObject({ method: "GET", signal, credentials: "omit", redirect: "error", cache: "no-store" });
      expect(new Headers(call.init?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
      expect(new Headers(call.init?.headers).has("Authorization")).toBe(false);
      expect(call.url).not.toContain(bootstrap.sessionAuthorization);
    }
    for (const update of [{ candidateId: "candidate:other" }, { additions: 999 }, { deletions: -1 }, { filesChanged: 3 },
      { binaryFiles: 0 }, { files: [...summary.files, summary.files[0]] },
      { files: [{ ...summary.files[0], path: "../private" }, ...summary.files.slice(1)] },
      { files: [{ ...summary.files[0], binary: true }, ...summary.files.slice(1)] }]) {

      expect(() => validateGitChangesSummary({ ...summary, ...update }, change.candidateId)).toThrow();
    }

    expect(() => validateGitDiff({ ...diff, patch: "+x\n".repeat(20_000) }, change.candidateId)).not.toThrow();

    expect(() => validateGitDiff({ ...diff, patch: "+x\n".repeat(20_001) }, change.candidateId)).toThrow("TOO_LARGE");

    expect(() => validateGitDiff({ ...diff, patch: "é".repeat(524_289) }, change.candidateId)).toThrow("TOO_LARGE");

    expect(() => validateGitDiff({ ...diff, path: "other" }, change.candidateId)).toThrow();
    for (const [status, code] of [[401, "REFUSED"], [403, "REFUSED"], [404, "REFUSED"], [500, "UNAVAILABLE"], [413, "TOO_LARGE"]] as const) {
      const bad = createProjectGitChangesClient(bootstrap, async () => new Response("private payload", { status }));
      await expect(bad.readSummary("project:one", change.candidateId, signal)).rejects.toThrow(code);
    }
    for (const reason of ["PROJECT_GIT_DIFF_LIMIT", "PROJECT_GIT_CHANGESET_LIMIT"]) {
      const big = createProjectGitChangesClient(bootstrap, async () => Response.json({ status: 409, code: reason, title: "private payload" },
        { status: 409, headers: { "content-type": "application/problem+json" } }));
      await expect(big.readDiff("project:one", change.candidateId, signal)).rejects.toThrow("TOO_LARGE");
    }
    for (const response of [() => Response.json({ ...summary, candidateId: "other" }),
      () => new Response("{}", { headers: { "content-type": "text/html" } }),
      () => new Response("{", { headers: { "content-type": "application/json" } }),
      () => new Response(new Uint8Array([0xff]), { headers: { "content-type": "application/json" } }),
      () => new Response("{}", { headers: { "content-type": "application/json", "content-length": "3" } })]) {
      const bad = createProjectGitChangesClient(bootstrap, async () => response());
      await expect(bad.readSummary("project:one", change.candidateId, signal)).rejects.toThrow("RESPONSE_INVALID");
    }
    const before = calls.length, abort = new AbortController(); abort.abort();
    await expect(client.readSummary("project:one", change.candidateId, abort.signal)).rejects.toThrow();
    await expect(client.readDiff("project:one", change.candidateId, signal, "../private")).rejects.toThrow();
    expect(calls).toHaveLength(before);
    for (const serviceBaseUrl of ["https://127.0.0.1/", "http://example.com/", "http://127.0.0.1/private", "http://user:secret@127.0.0.1/"]) {

      expect(() => createProjectGitChangesClient({ ...bootstrap, serviceBaseUrl })).toThrow("BOOTSTRAP_INVALID");
    }
  }, { before: [], after: [] });
  {
    await assertUICase("UI-160/166: bounded authenticated media reads preserve exact attempt and reject invalid bytes/headers", async () => {
      for (const [path, mime] of [["plot.PNG", "image/png"], ["photo.jpg", "image/jpeg"], ["photo.jpeg", "image/jpeg"], ["motion.gif", "image/gif"], ["report.pdf", "application/pdf"]]) {
        let requested: RequestInit | undefined;
        let address = "";
        const client = new ProjectOutputClient(bootstrap, async (input, init) => {
          requested = init;
          address = String(input);
          return new Response(new Uint8Array([0, 1, 2]), { headers: { "Content-Type": mime!, "Content-Length": "3" } });
        });
        const abort = new AbortController();
        const file = await client.read("project:one", path!, abort.signal, "attempt:current");
        expect(file).toMatchObject({ kind: "media", relativePath: path, mediaType: mime, byteLength: 3, truncated: false });
        expect("bytes" in file && [...file.bytes]).toEqual([0, 1, 2]);
        expect(address).toContain("/projects/output-file/media?");
        expect(address).toContain("agentAttemptId=attempt%3Acurrent");
        expect(address).not.toContain(bootstrap.sessionAuthorization);
        expect(requested).toMatchObject({ signal: abort.signal, credentials: "omit", redirect: "error", cache: "no-store" });
        expect(new Headers(requested?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
      }
      for (const [mime, size, body] of [["text/html", "3", [1, 2, 3]], ["image/png", null, [1]], ["image/png", "16777217", [1]], ["image/png", "0", []], ["image/png", "2", [1]], ["image/png", "2", [1, 2, 3]] ] as const) {
        const client = new ProjectOutputClient(bootstrap, async () => new Response(new Uint8Array(body), { headers: { "content-type": mime, ...(size === null ? {} : { "content-length": size }) } }));
        await expect(client.read("project:one", "plot.png")).rejects.toThrow("PROJECT_OUTPUT_RESPONSE_INVALID");
      }
      for (const [status, reason] of [[401, "PROJECT_OUTPUT_REQUEST_REFUSED"], [404, "PROJECT_OUTPUT_REQUEST_REFUSED"], [409, "PROJECT_OUTPUT_CHANGED"], [413, "PROJECT_OUTPUT_TOO_LARGE"], [415, "PROJECT_OUTPUT_MEDIA_UNSUPPORTED"]] as const) {
        const client = new ProjectOutputClient(bootstrap, async () => new Response(null, { status, headers: { "x-request-id": "request:media" } }));
        await expect(client.read("project:one", "plot.png")).rejects.toMatchObject({ message: reason, requestId: "request:media" });
      }
    }, { before: [], after: [] });
    await assertUICase("reads one authenticated project-relative file", async () => {
        const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
        /** Records the output-file request and returns the exact text-file projection asserted below. */
        const fetchPort: typeof fetch = async (input, init) => {
          calls.push({ input, init });
          return new Response(JSON.stringify({
            relativePath: "src/app.ts",
            content: "export {};",
            mediaType: "text/typescript",
            language: "typescript",
            byteLength: 10,
            truncated: false,
          }), { status: 200 });
        };
        const client = new ProjectOutputClient(bootstrap, fetchPort);

        await expect(client.read("project:one", "src/app.ts")).resolves.toEqual({
          relativePath: "src/app.ts",
          content: "export {};",
          mediaType: "text/typescript",
          language: "typescript",
          byteLength: 10,
          truncated: false,
        });
        expect(String(calls[0]?.input)).toContain(
          "/projects/output-file?projectId=project%3Aone&relativePath=src%2Fapp.ts",
        );
        expect(new Headers(calls[0]?.init?.headers).get("X-Orchestra-Session")).toBe(
          "session-authorization-value",
        );
      }, { before: [], after: [] });

    await assertUICase("rejects malformed output projections", async () => {
        const client = new ProjectOutputClient(
          bootstrap,

          async () => new Response(JSON.stringify({
            relativePath: "src/app.ts",
            content: "x",
            mediaType: "text/plain",
            language: "text",
            byteLength: -1,
            truncated: false,
          }), { status: 200 }),
        );
        await expect(client.read("project:one", "src/app.ts")).rejects.toThrow(
          "PROJECT_OUTPUT_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("addresses one exact active attempt without widening project authority", async () => {
        let requested = "";
        const client = new ProjectOutputClient(
          bootstrap,

          async (input) => {
            requested = String(input);
            return new Response(JSON.stringify({
              relativePath: "index.html",
              content: "working",
              mediaType: "text/html",
              language: "html",
              byteLength: 7,
              truncated: false,
            }), { status: 200 });
          },
        );
        await client.read(
          "project:one",
          "index.html",
          undefined,
          "attempt:gemma",
        );
        expect(requested).toContain("agentAttemptId=attempt%3Agemma");
      }, { before: [], after: [] });
  }
}, 120_000);
