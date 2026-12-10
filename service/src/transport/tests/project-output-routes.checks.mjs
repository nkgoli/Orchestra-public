/** Output and artifact route contracts with recording content/media readers. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerProjectArtifactRoutes,
  registerProjectOutputRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check project access, saved-output coordinates, media headers and typed error-to-HTTP mapping before file reads. */
export async function verifyContract() {
  await assertContractCase("UI-160: output reads require session auth and exact project authority", async () => {
    const reads = [];
    const linkedReads = [];
    const server = await buildHttpServer({
      authenticator: {

        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "local",
                  subjectId: "local-user",
                  method: "localSession",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:output" },
      correlationIds: { nextId: () => "correlation:output" },

      /** Install output routes with synthetic content readers. */
      registerRoutes(instance) {
        registerProjectOutputRoutes(instance, {
          authorizer: {
            /** Allow file reads only for the selected fixture project. */
            async authorize({ projectId }) {
              return projectId === "project:one";
            },
          },
          async readLinkedFile(projectId, reference) {
            linkedReads.push({ projectId, reference });
            return reference === "missing" ? undefined : { relativePath: "evidence/REPORT.md", content: "# Saved report", mediaType: "text/markdown",
              language: "markdown", byteLength: 14, truncated: false };
          },

          /** Capture the selected attempt or immutable output coordinates and return fixed text. */
          async readFile(projectId, relativePath, attemptId, output) {
            reads.push({ projectId, relativePath, attemptId, ...(output === undefined ? {} : { output }) });
            return {
              relativePath,
              content: "hello",
              mediaType: "text/plain",
              language: "text",
              byteLength: 5,
              truncated: false,
            };
          },

          /** Capture media reads and simulate size, format, drift or absence errors by fixture filename. */
          async readMedia(projectId, relativePath, attemptId) {
            reads.push({ projectId, relativePath, attemptId });
            const errors = { "large.pdf": "OUTPUT_FILE_TOO_LARGE", "bad.png": "OUTPUT_FILE_FORMAT_UNSUPPORTED", "changed.gif": "OUTPUT_FILE_CHANGED", "missing.png": "OUTPUT_FILE_NOT_FOUND" };
            if (errors[relativePath]) throw Object.assign(new Error(errors[relativePath]), { name: "ProjectOutputFileError" });
            return { content: Buffer.from([137, 80, 78, 71]), mediaType: "image/png" };
          },
        });
      },
    });
    try {
      const reference = "C:/retained/local-01234567-89ab-4cde-8fab-0123456789ab/evidence/REPORT.md";
      const linked = (projectId, ref = reference, extra = "", authenticated = true) => server.inject({ method: "GET",
        url: `/projects/linked-file?projectId=${encodeURIComponent(projectId)}&ref=${encodeURIComponent(ref)}${extra}`,
        ...(authenticated ? { headers: { "x-orchestra-session": "session" } } : {}) });
      assert.equal((await linked("project:one", reference, "", false)).statusCode, 401);
      assert.equal((await linked("project:other")).statusCode, 404);
      for (const invalid of ["", "x".repeat(4097), "private\0file.md", "private\nfile.md"]) assert.equal((await linked("project:one", invalid)).statusCode, 400);
      assert.equal((await linked("project:one", reference, "&extra=x")).statusCode, 400);
      assert.equal((await linked("project:one", reference, "&ref=duplicate")).statusCode, 400);
      assert.deepEqual(linkedReads, [], "authentication, scope and query-shape refusals never reach the retained-file reader");
      const linkedReport = await linked("project:one");
      assert.equal(linkedReport.statusCode, 200);
      assert.equal(linkedReport.headers["cache-control"], "no-store");
      assert.equal(linkedReport.headers["x-content-type-options"], "nosniff");
      assert.equal(linkedReport.json().content, "# Saved report");
      assert.deepEqual(linkedReads, [{ projectId: "project:one", reference }], "the transport forwards only the exact opaque selector and authorized project");
      assert.equal((await linked("project:one", "missing")).statusCode, 404);

      const unauthenticated = await server.inject({
        method: "GET",
        url: "/projects/output-file?projectId=project:one&relativePath=README.md",
      });
      assert.equal(unauthenticated.statusCode, 401);

      const hidden = await server.inject({
        method: "GET",
        url: "/projects/output-file?projectId=project:other&relativePath=README.md",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(hidden.statusCode, 404);

      const response = await server.inject({
        method: "GET",
        url: "/projects/output-file?projectId=project:one&relativePath=README.md",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().content, "hello");
      assert.deepEqual(reads, [{
        projectId: "project:one",
        relativePath: "README.md",
        attemptId: undefined,
      }]);

      const working = await server.inject({
        method: "GET",
        url: "/projects/output-file?projectId=project:one&relativePath=output%2Findex.html&agentAttemptId=attempt:gemma",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(working.statusCode, 200);
      assert.deepEqual(reads.at(-1), {
        projectId: "project:one",
        relativePath: "output/index.html",
        attemptId: "attempt:gemma",
      });

      const extraField = await server.inject({
        method: "GET",
        url: "/projects/output-file?projectId=project:one&relativePath=README.md&path=C:%5Csecret",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(extraField.statusCode, 400);
      const output = { workItemId: "task:one", submissionId: "submission:one", outputRevision: "a".repeat(64) };
      const query = new URLSearchParams({ projectId: "project:one", relativePath: "report.csv", ...output });
      const saved = await server.inject({ method: "GET", url: `/projects/output-file?${query}`, headers: { "x-orchestra-session": "session" } });
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(reads.at(-1), { projectId: "project:one", relativePath: "report.csv", attemptId: undefined, output });
      const beforeInvalid = reads.length;
      for (const update of [{ agentAttemptId: "attempt:one" }, { outputRevision: "a".repeat(32) }, { submissionId: "" }, { projectId: "project:other" }]) {
        const invalidQuery = new URLSearchParams({ projectId: "project:one", relativePath: "report.csv", ...output, ...update });
        const rejected = await server.inject({ method: "GET", url: `/projects/output-file?${invalidQuery}`, headers: { "x-orchestra-session": "session" } });
        assert.equal(rejected.statusCode, update.projectId === undefined ? 400 : 404);
      }
      assert.equal(reads.length, beforeInvalid);

      const beforeMedia = reads.length;
      for (const [query, headers, status] of [
        ["projectId=project:one&relativePath=plot.png", {}, 401],
        ["projectId=project:hidden&relativePath=plot.png", { "x-orchestra-session": "session" }, 404],
        ["projectId=project:one&relativePath=plot.png&extra=1", { "x-orchestra-session": "session" }, 400],
      ]) {
        const denied = await server.inject({ method: "GET", url: `/projects/output-file/media?${query}`, headers });
        assert.equal(denied.statusCode, status);
      }
      assert.equal(reads.length, beforeMedia, "NFR-SEC-001: refused requests never read bytes");
      const media = await server.inject({ method: "GET", url: "/projects/output-file/media?projectId=project:one&relativePath=plot.png&agentAttemptId=attempt:one", headers: { "x-orchestra-session": "session" } });
      assert.equal(media.statusCode, 200);
      assert.equal(media.headers["content-type"], "image/png");
      assert.equal(media.headers["content-length"], "4");
      assert.equal(media.headers["cache-control"], "no-store");
      assert.equal(media.headers["x-content-type-options"], "nosniff");
      assert.equal(media.headers["content-disposition"], "attachment");
      assert.deepEqual(media.rawPayload, Buffer.from([137, 80, 78, 71]));
      assert.deepEqual(reads.at(-1), { projectId: "project:one", relativePath: "plot.png", attemptId: "attempt:one" });
      for (const [path, status] of [["large.pdf", 413], ["bad.png", 415], ["changed.gif", 409], ["missing.png", 404]]) {
        const rejected = await server.inject({ method: "GET", url: `/projects/output-file/media?projectId=project:one&relativePath=${path}`, headers: { "x-orchestra-session": "session" } });
        assert.equal(rejected.statusCode, status);
        assert.equal(rejected.json().correlationId, "correlation:output", "media failure uses the normal error envelope");
      }
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-316 step 2/UI-173/NFR-SEC-001: the Code tab's artifact routes require the session, exact fields and the human's project", async () => {
    const calls = [];
    const refuse = (code) => Object.assign(new Error(code), { name: "ProjectArtifactError" });
    /** The composition's human check: only the local human's registered project resolves. */
    const human = (query) => {
      calls.push(query);
      if (query.subjectId !== "local-user" || query.projectId !== "project:one") throw Object.assign(new Error("resource not found"), { statusCode: 404 });
    };
    const server = await buildHttpServer({
      authenticator: {
        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method: "localSession" } } : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:artifacts" },
      correlationIds: { nextId: () => "correlation:artifacts" },
      /** Install the artifact routes over a scripted catalog. */
      registerRoutes(instance) {
        registerProjectArtifactRoutes(instance, {
          async list(query) {
            human(query);
            if (query.media === "video") throw refuse("ARTIFACT_FILTER_INVALID");
            return { artifacts: [], counts: { input: 0, design: 1, research: 0, asset: 0, deliverable: 0, evidence: 0 } };
          },
          async read(query) {
            human(query);
            if (query.id === "report:gone") throw refuse("ARTIFACT_NOT_FOUND");
            return { artifact: { id: query.id }, content: "# Findings" };
          },
          async media(query) {
            human(query);
            if (query.id === "input:text") throw refuse("ARTIFACT_MEDIA_UNAVAILABLE");
            return { content: new Uint8Array([37, 80, 68, 70]), mediaType: "application/pdf" };
          },
        });
      },
    });
    const headers = { "x-orchestra-session": "session" };
    const get = (url, withSession = true) => server.inject({ method: "GET", url, ...(withSession ? { headers } : {}) });
    try {
      // Deny by default: no session, another project, or an unknown field reads nothing.
      assert.equal((await get("/projects/project:one/artifacts?type=design", false)).statusCode, 401);
      assert.equal((await get("/projects/project:other/artifacts?type=design")).statusCode, 404);
      assert.equal((await get("/projects/project:one/artifacts?kind=design")).statusCode, 400);
      assert.equal((await get("/projects/project:one/artifacts/read")).statusCode, 400);
      assert.equal((await get(`/projects/project:one/artifacts?text=${"x".repeat(121)}`)).statusCode, 400);
      const page = await get("/projects/project:one/artifacts?type=design&text=title&media=data&after=design:emberfall");
      assert.equal(page.statusCode, 200, page.body);
      assert.equal(page.headers["cache-control"], "no-store");
      assert.equal(page.json().counts.design, 1);
      assert.deepEqual(calls.at(-1), { tenantId: "local", subjectId: "local-user", projectId: "project:one", type: "design", text: "title", media: "data",
        after: "design:emberfall" });
      // The catalog's refusals keep their meaning: a bad filter names its code, a missing artifact is not found.
      const refused = await get("/projects/project:one/artifacts?media=video");
      assert.deepEqual([refused.statusCode, refused.json().code], [400, "ARTIFACT_FILTER_INVALID"]);
      assert.equal((await get("/projects/project:one/artifacts/read?id=report:gone")).statusCode, 404);
      const read = await get("/projects/project:one/artifacts/read?id=deliverable:task-1&path=docs%2Fguide.md");
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(calls.at(-1), { tenantId: "local", subjectId: "local-user", projectId: "project:one", id: "deliverable:task-1", path: "docs/guide.md" });
      // A preview downloads inert bytes of the catalog's media type; one it will not preview is not found.
      const media = await get("/projects/project:one/artifacts/media?id=input:abc");
      assert.equal(media.statusCode, 200);
      assert.deepEqual([media.headers["content-type"], media.headers["x-content-type-options"], media.headers["content-disposition"], media.headers["cache-control"]],
        ["application/pdf", "nosniff", "attachment", "no-store"]);
      assert.deepEqual([...media.rawPayload], [37, 80, 68, 70]);
      assert.equal((await get("/projects/project:one/artifacts/media?id=input:text")).statusCode, 404);
      assert.equal((await get("/projects/project:one/artifacts/media?id=input:abc", false)).statusCode, 401);
    } finally {
      await server.close();
    }
  });
}
