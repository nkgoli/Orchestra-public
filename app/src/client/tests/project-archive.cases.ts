/** ADR-353: export and import requests carry only grant and import IDs; replies pass the shared wire contract, and a refusal names only its typed reason. */
import { expect, vi } from "vitest";
import { ProjectArchiveClient } from "../project-archive.js";
import { ServiceRequestError } from "../service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};
const counts = { events: 40, tasks: 3, measurements: 5, files: 2, bytes: 2_000 };
const preview = {
  importId: "project-import:1", expiresAt: "2026-10-05T12:15:00.000Z", project: { id: "moving", name: "Moving day" },
  exportedAt: "2026-10-04T09:00:00.000Z", counts, repository: { branch: "main", commit: "a".repeat(40) },
  arrival: { checksTurnedOff: ["Unit tests"], agentsNeedingSetup: [] },
};
const registry = {
  id: "project-registry:local-user", tenantId: "local", subjectId: "local-user", version: 4,
  projects: [{ id: "moving", name: "Moving day", organization: "Local", environment: "Development", dataClassification: "local",
    definitionSchemaVersion: 1, team: { consultants: [] }, revision: 1, createdAt: "2026-10-01T09:00:00.000Z", updatedAt: "2026-10-05T12:00:00.000Z" }],
};

/** Exercise the archive client inside the existing live-cockpit client scenario. */
export async function verifyProjectArchiveContract(): Promise<void> {
  await assertUICase("UI-157: storage summaries are scoped and maintenance only accepts the current service's receipt", async () => {
    const usage = { projectId: "moving", category: "checkouts", bytes: 64, entries: 1, partial: false, cleanupAfterHours: 24 };
    const client = (body: unknown) => new ProjectArchiveClient(bootstrap, async () => new Response(JSON.stringify(body)));
    const read = (body: unknown) => client(body).storage("moving", "checkouts", new AbortController().signal);
    expect(await read(usage)).toEqual(usage);
    for (const malformed of [{ ...usage, projectId: "another" }, { ...usage, category: "git" }, { ...usage, bytes: -1 }, { ...usage, path: "private" }]) {
      await expect(read(malformed)).rejects.toThrow("PROJECT_STORAGE_RESPONSE_INVALID");
    }
    const queue = new ProjectArchiveClient(bootstrap, async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:4317/projects/moving/storage/cleanup");
      expect(JSON.parse(String(init?.body))).toEqual({ instanceId: "instance-1", idempotencyKey: "queued-1" });
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe("queued-1");
      return new Response(JSON.stringify({ projectId: "moving", status: "queued" }), { status: 202 });
    });
    await queue.queueCleanup("moving", "queued-1");
    await expect(client({ projectId: "other", status: "queued" }).queueCleanup("moving", "queued-1"))
      .rejects.toThrow("PROJECT_STORAGE_RESPONSE_INVALID");
  }, { before: [], after: [] });
  await assertUICase("ADR-353: each request is authenticated, uncached and keyed; the grant ID stands in for the file", async () => {
    const replies = [
      Response.json({ projectId: "moving", ready: false, blockers: [{ code: "PROJECT_ARCHIVE_TASKS_OPEN", count: 2 }] }),
      Response.json({ projectId: "moving", bytes: 4_096, counts, fileLabel: "Moving day.orchestra-project", repository: preview.repository }),
      Response.json(preview, { status: 201 }),
      Response.json({ project: preview.project, registry }),
      new Response(null, { status: 204 }),
    ];
    const fetchPort = vi.fn<typeof fetch>(async () => replies.shift()!);
    const client = new ProjectArchiveClient(bootstrap, fetchPort);
    expect((await client.readiness("moving")).blockers).toEqual([{ code: "PROJECT_ARCHIVE_TASKS_OPEN", count: 2 }]);
    expect((await client.exportProject("moving", "archive-selection:1", "export:1")).fileLabel).toBe("Moving day.orchestra-project");
    expect(await client.stageImport("archive-selection:2")).toEqual(preview);
    expect((await client.commitImport(preview, "workspace-selection:9", "import:1")).registry.projects.map(({ id }) => id)).toEqual(["moving"]);
    await client.discardImport(preview.importId);
    const calls = fetchPort.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body]);
    expect(calls).toEqual([
      ["http://127.0.0.1:4317/projects/moving/archive/readiness", "GET", undefined],
      ["http://127.0.0.1:4317/projects/moving/archive/export", "POST", JSON.stringify({ selectionId: "archive-selection:1", idempotencyKey: "export:1" })],
      ["http://127.0.0.1:4317/project-archives/imports", "POST", JSON.stringify({ selectionId: "archive-selection:2" })],
      ["http://127.0.0.1:4317/project-archives/imports/project-import%3A1/commit", "POST",
        JSON.stringify({ idempotencyKey: "import:1", workspace: { selectionId: "workspace-selection:9" } })],
      ["http://127.0.0.1:4317/project-archives/imports/project-import%3A1", "DELETE", undefined],
    ]);
    for (const [, init] of fetchPort.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store",
        headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value" }) });
    }
    expect(fetchPort.mock.calls[1]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "export:1" });
    expect(fetchPort.mock.calls[3]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "import:1" });
  }, { before: [], after: [] });

  await assertUICase("ADR-353: refusals keep their archive reason and request coordinates; anything else stays generic", async () => {
    const reply = (status: number, body: string) => new ProjectArchiveClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(body,
      { status, headers: { "content-type": "application/problem+json", "x-request-id": "req-7", "x-correlation-id": "correlation-7" } })));
    const notReady = await reply(409, JSON.stringify({ code: "PROJECT_ARCHIVE_NOT_READY" })).exportProject("moving", "archive-selection:1")
      .catch((error: unknown) => error);
    expect(notReady).toBeInstanceOf(ServiceRequestError);
    expect(notReady).toMatchObject({ message: "PROJECT_ARCHIVE_NOT_READY", status: 409, requestId: "req-7", correlationId: "correlation-7" });
    await expect(reply(400, JSON.stringify({ code: "PROJECT_GIT_ARCHIVE_HEAD_MISMATCH" })).stageImport("archive-selection:1"))
      .rejects.toThrow("PROJECT_GIT_ARCHIVE_HEAD_MISMATCH");
    await expect(reply(404, JSON.stringify({ code: "RESOURCE_NOT_FOUND" })).commitImport(preview, "workspace-selection:9")).rejects.toThrow("PROJECT_ARCHIVE_IMPORT_EXPIRED");
    await expect(reply(400, JSON.stringify({ code: "PROJECT_GIT_ARCHIVE_COMMIT_MISSING" })).commitImport(preview, "workspace-selection:9"))
      .rejects.toThrow("PROJECT_GIT_ARCHIVE_COMMIT_MISSING");
    for (const [status, body] of [[500, JSON.stringify({ code: "INTERNAL_ERROR" })], [409, JSON.stringify({ code: "STATE_CONFLICT" })],
      [400, "not json"], [409, JSON.stringify({ code: "PROJECT_ARCHIVE_NOT_READY", pad: "x".repeat(5_000) })]] as const) {
      await expect(reply(status, body).readiness("moving")).rejects.toThrow("PROJECT_ARCHIVE_REFUSED");
    }
  }, { before: [], after: [] });

  await assertUICase("ADR-353: a reply outside the contract is refused before anything renders it", async () => {
    const client = (body: unknown) => new ProjectArchiveClient(bootstrap, vi.fn<typeof fetch>(async () => Response.json(body)));
    await expect(client({ projectId: "moving", ready: true, blockers: [{ code: "PROJECT_ARCHIVE_TASKS_OPEN" }] }).readiness("moving"))
      .rejects.toThrow("PROJECT_ARCHIVE_READINESS_INVALID");
    await expect(client({ projectId: "other", ready: true, blockers: [] }).readiness("moving")).rejects.toThrow("PROJECT_ARCHIVE_READINESS_INVALID");
    await expect(client({ projectId: "moving", bytes: 1, counts, fileLabel: "C:\\Users\\x.orchestra-project", repository: preview.repository }).exportProject("moving", "archive-selection:1"))
      .rejects.toThrow("PROJECT_ARCHIVE_EXPORT_RECEIPT_INVALID");
    await expect(client({ ...preview, sourcePath: "C:\\x" }).stageImport("archive-selection:1")).rejects.toThrow("PROJECT_ARCHIVE_IMPORT_PREVIEW_INVALID");
    await expect(client({ project: { id: "elsewhere", name: "Elsewhere" }, registry }).commitImport(preview, "workspace-selection:9"))
      .rejects.toThrow("PROJECT_ARCHIVE_IMPORT_RECEIPT_INVALID");
    await expect(client({ project: preview.project, registry: { ...registry, projects: [] } }).commitImport(preview, "workspace-selection:9"))
      .rejects.toThrow("PROJECT_ARCHIVE_IMPORT_RECEIPT_INVALID");
  }, { before: [], after: [] });
}
