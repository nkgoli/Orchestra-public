/** Preview contracts for static output, Node proxying and replacement-session races over loopback HTTP. */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  DeliveryPreviewSupervisor,
} from "../../../../dist/infrastructure/runtime/index.js";
import { VerifiedGameBuilds } from "../../../../dist/application/index.js";
import { ADJUSTABLE_LIMITS } from "../../../../dist/domain/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify output boundaries, scoped URLs, entry-point selection and stale-generation handling with temporary output and injected Node runtimes. */
export async function verifyContract() {

  await assertContractCase("UI-159: verified playtests follow sealed builds, survive stopAttempt and never select failed reports", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-sealed-game-"));
    const projectId = "game";
    const id = "task:one";
    const submission = (digit, outcome = "passed") => ({
      id: "submission:" + digit, submittedAt: "2026-05-12T12:00:0" + digit + "Z", submittedBy: { kind: "agent" },
      artifactRefs: ["artifact:project-output-revision:" + digit.repeat(64)],
      workReport: { source: "taskOwner", taskId: id, files: [{ path: "output/index.html", digest: "sha256:" + "f".repeat(64) }],
        checks: [{ kind: "browser", outcome, required: false }] },
    });
    const task = { projectId, id, tenantId: "tenant", lifecycle: "IN_PROGRESS", kind: "implementation", titleRef: "title:Garden",
      executionContract: { action: "work", artifactPolicy: "projectOutput" }, submissions: [submission("1")] };
    const builds = new VerifiedGameBuilds("tenant", async () => [task], {
      read: async (_tenant, _project, { outputRevision: revision }, purpose) => ({
        root: join(root, revision[0]), revision, files: ["index.html"], canPreview: () => purpose === "snapshot" && revision[0] !== "4",
      }),
    });
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined, verifiedBuildFor: p => builds.resolve(p) });
    try {
      for (const digit of ["1", "2"]) {
        await mkdir(join(root, digit));
        await writeFile(join(root, digit, "index.html"), "<p>Revision " + digit + "</p>");
      }
      const first = await supervisor.start(projectId);
      assert.equal(first.state, "ready");
      const attempt = { attemptId: "attempt:one", workItemId: id };
      await supervisor.publishStaticWeb(projectId, { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" }, join(root, "1"), attempt);
      task.submissions.push(submission("2"), submission("3", "failed"), submission("4"));
      assert.equal(await builds.resolve("other"), undefined);
      assert.equal(await builds.resolve(projectId, "3".repeat(64)), undefined);
      assert.equal(await builds.resolve(projectId, "4".repeat(64)), undefined);
      const next = await supervisor.refreshVerified(projectId);
      assert.notEqual(next.url, first.url);
      await supervisor.stopAttempt(attempt.attemptId);
      assert.equal((await supervisor.refreshVerified(projectId)).url, next.url);
      assert.match(await (await fetch(next.url)).text(), /Revision 2/u);
      task.reconciliationRequired = true;
      assert.equal(await builds.resolve(projectId), undefined);
      assert.equal(supervisor.observe(projectId).state, "ready");
    } finally {
      await supervisor.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  /** Expose a promise gate so the test controls when a stale probe or exit resumes. */
  function deferred() {
    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    return { promise, resolve: resolvePromise };
  }

  /** Bind a fixture HTTP handler to an ephemeral loopback port. */
  async function listenTestServer(handler) {
    const server = createServer(handler);
    const port = await new Promise((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("test listener unavailable"));
          return;
        }
        resolvePromise(address.port);
      });
    });
    return { server, port };
  }

  /** Close an owned fixture listener if it is still listening. */
  async function closeTestServer(server) {
    if (!server.listening) return;
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }

  await assertContractCase("ADR-074: static output is observed, capability-scoped, and restartable", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-preview-"));
    const root = join(parent, "output");
    await mkdir(join(root, "assets"), { recursive: true });
    await writeFile(
      join(root, "index.html"),
      "<!doctype html><script src=\"/assets/app.js\"></script><h1>Ready</h1>",
    );
    await writeFile(join(root, "assets", "app.js"), "document.body.dataset.ready='yes'");
    await mkdir(join(root, ".npm-cache"), { recursive: true });
    await writeFile(join(root, ".npm-cache", "secret.log"), "not projected");
    const diagnostics = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => root,
      now: () => "2026-07-30T00:00:00.000Z",
      diagnostics: {

        /** Capture lifecycle diagnostics for readiness and redaction assertions. */
        async record(event) {
          diagnostics.push(event);
          return { diagnosticId: `diagnostic-${diagnostics.length}` };
        },
      },
    });
    try {
      const ready = await supervisor.start("project:one");
      assert.equal(ready.state, "ready");
      assert.equal(ready.descriptor?.kind, "staticWeb");
      assert.deepEqual(ready.files, ["assets/app.js", "index.html"]);
      assert.match(
        ready.url,
        /^http:\/\/127\.0\.0\.1:\d+\/orchestra-preview\/[A-Za-z0-9_-]{32}\/$/u,
      );
      const page = await fetch(ready.url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<h1>Ready<\/h1>/u);
      const sessionCookie = page.headers.get("set-cookie")?.split(";")[0];
      assert.match(sessionCookie, /^orchestra_preview_[a-f0-9]{16}=[A-Za-z0-9_-]{32}$/u);
      const rootAssetDenied = await fetch(new URL("/assets/app.js", ready.url));
      assert.equal(rootAssetDenied.status, 404);
      const rootAsset = await fetch(new URL("/assets/app.js", ready.url), {
        headers: { cookie: sessionCookie },
      });
      assert.equal(rootAsset.status, 200);
      assert.match(await rootAsset.text(), /dataset\.ready/u);
      assert.equal(page.headers.get("cache-control"), "no-store");
      assert.match(
        page.headers.get("content-security-policy"),
        /connect-src 'self'/u,
      );
      assert.match(
        page.headers.get("permissions-policy"),
        /camera=\(\)/u,
      );
      assert.deepEqual(
        ready.logs.map(({ message }) => message),
        [
          "Preparing the generated application preview.",
          "Starting the managed localhost preview.",
          "Waiting for the preview readiness probe.",
          "Preview is ready.",
        ],
      );

      const denied = await fetch(new URL("../package.json", ready.url));
      assert.equal(denied.status, 404);

      const duplicate = await supervisor.start("project:one");
      assert.equal(duplicate.sessionGeneration, ready.sessionGeneration);
      assert.equal(duplicate.url, ready.url);

      const entryPath = join(root, "index.html");
      const originalTimes = await stat(entryPath);
      await writeFile(
        entryPath,
        "<!doctype html><script src=\"/assets/app.js\"></script><h1>Other</h1>",
      );
      await utimes(entryPath, originalTimes.atime, originalTimes.mtime);
      const restarted = await supervisor.restart("project:one");
      assert.equal(restarted.state, "ready");
      assert.notEqual(restarted.sessionGeneration, ready.sessionGeneration);
      assert.notEqual(restarted.url, ready.url);
      assert.match(await (await fetch(restarted.url)).text(), /Other/u);

      const stopped = await supervisor.stop("project:one");
      assert.equal(stopped.state, "stopped");
      assert.equal("url" in stopped, false);
      await assert.rejects(fetch(restarted.url));
      assert.equal(diagnostics.at(-1).code, "DELIVERY_PREVIEW_READY");
      assert.doesNotMatch(JSON.stringify(diagnostics), /orchestra-preview-|index\.html/iu);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-51: an agent publishes static output only from its bound attempt workspace", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-attempt-preview-"));
    const attemptRoot = join(parent, "attempt");
    const distRoot = join(attemptRoot, "dist");
    await mkdir(distRoot, { recursive: true });
    await writeFile(
      join(distRoot, "index.html"),
      "<!doctype html><h1>Attempt output</h1>",
    );
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => join(parent, "canonical-output-not-yet-promoted"),
    });
    try {
      const ready = await supervisor.publishStaticWeb(
        "project:attempt",
        {
          kind: "staticWeb",
          outputRoot: "dist",
          entryPoint: "index.html",
        },
        attemptRoot,
      );
      assert.equal(ready.state, "ready");
      assert.deepEqual(ready.files, ["index.html"]);
      assert.match(await (await fetch(ready.url)).text(), /Attempt output/u);

      const restarted = await supervisor.restart("project:attempt");
      assert.equal(restarted.state, "ready");
      assert.match(await (await fetch(restarted.url)).text(), /Attempt output/u);

      await assert.rejects(
        supervisor.publishStaticWeb(
          "project:attempt",
          {
            kind: "staticWeb",
            outputRoot: "../other-agent",
            entryPoint: "index.html",
          },
          attemptRoot,
        ),
        /DELIVERY_PREVIEW_DESCRIPTOR_INVALID/u,
      );
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-074: conventional build output is discovered without exposing source files", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-preview-dist-"));
    const root = join(parent, "output");
    await mkdir(join(root, "dist", "assets"), { recursive: true });
    await writeFile(join(root, "package.json"), "{\"private\":true}");
    await writeFile(
      join(root, "dist", "index.html"),
      "<!doctype html><script src=\"assets/app.js\"></script><h1>Built</h1>",
    );
    await writeFile(
      join(root, "dist", "assets", "app.js"),
      "document.body.dataset.ready='yes'",
    );
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => root,
    });
    try {
      const ready = await supervisor.start("project:dist");
      assert.equal(ready.state, "ready");
      assert.deepEqual(ready.files, ["assets/app.js", "index.html"]);
      assert.doesNotMatch(JSON.stringify(ready), /package\.json/u);
      assert.match(await (await fetch(ready.url)).text(), /<h1>Built<\/h1>/u);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-074: missing output fails closed with a stable diagnostic", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-preview-missing-"));
    const diagnostics = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => parent,
      diagnostics: {

        /** Attach a known diagnostic ID to missing-output failure. */
        async record(event) {
          diagnostics.push(event);
          return { diagnosticId: "diagnostic-missing" };
        },
      },
    });
    try {
      const projection = await supervisor.start("project:missing");
      assert.equal(projection.state, "failed");
      assert.equal(
        projection.reasonCode,
        "DELIVERY_PREVIEW_ENTRYPOINT_MISSING",
      );
      assert.equal(projection.diagnosticId, "diagnostic-missing");
      assert.equal(
        projection.logs.at(-1)?.message,
        "No HTML entry point was found in the accepted project output.",
      );
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-159/160: a sole named HTML report previews without rewriting sealed output", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-named-report-"));
    const entryPoint = "market-outlook-2026.html";
    const contents = "<!doctype html><title>Report</title><h1>Market outlook</h1>";
    await writeFile(join(root, entryPoint), contents);
    const diagnostics = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => root,
      diagnostics: {

        /** Capture report-preview diagnostics to check that report names and content stay out. */
        async record(event) {
          diagnostics.push(event);
          return { diagnosticId: `diagnostic-${diagnostics.length}` };
        },
      },
    });
    try {
      const ready = await supervisor.start("project:report");
      assert.equal(ready.state, "ready");
      assert.equal(ready.descriptor.entryPoint, entryPoint);
      assert.deepEqual(ready.files, [entryPoint]);
      const page = await fetch(ready.url);
      assert.equal(page.status, 200);
      assert.equal(await page.text(), contents);
      assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/u);
      assert.equal((await fetch(new URL(`/${entryPoint}`, ready.url))).status, 404);
      assert.equal((await fetch(new URL(entryPoint, ready.url))).status, 200);
      assert.equal((await fetch(new URL("other.html", ready.url))).status, 404);
      const duplicate = await supervisor.start("project:report");
      assert.equal(duplicate.sessionGeneration, ready.sessionGeneration);
      const restarted = await supervisor.restart("project:report");
      assert.equal(restarted.state, "ready");
      assert.equal(restarted.descriptor.entryPoint, entryPoint);
      assert.equal(await (await fetch(restarted.url)).text(), contents);
      assert.deepEqual(await readdir(root), [entryPoint]);
      assert.equal(await readFile(join(root, entryPoint), "utf8"), contents);
      assert.doesNotMatch(JSON.stringify(diagnostics), /market-outlook|orchestra-preview|<h1>/u);
    } finally {
      await supervisor.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-159: conventional index precedence is unchanged when a report is also present", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-index-priority-"));
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "report.html"), "Report");
    await writeFile(join(root, "dist", "index.html"), "Conventional entry");
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => root });
    try {
      const ready = await supervisor.start("project:index");
      assert.equal(ready.state, "ready");
      assert.equal(ready.descriptor.entryPoint, "index.html");
      assert.deepEqual(ready.files, ["index.html"]);
      assert.equal(await (await fetch(ready.url)).text(), "Conventional entry");
    } finally {
      await supervisor.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-159/160: ambiguous HTML output requires an exact declaration and preserves it on restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-ambiguous-report-"));
    await writeFile(join(root, "first.html"), "First report");
    await writeFile(join(root, "Second report.HTM"), "Second report");
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => root });
    try {
      const ambiguous = await supervisor.start("project:ambiguous");
      assert.equal(ambiguous.state, "failed");
      assert.equal(ambiguous.reasonCode, "DELIVERY_PREVIEW_ENTRYPOINT_AMBIGUOUS");
      assert.equal(ambiguous.url, undefined);
      const ready = await supervisor.publishStaticWeb("project:ambiguous", {
        kind: "staticWeb", outputRoot: ".", entryPoint: "Second report.HTM",
      }, root);
      assert.equal(ready.state, "ready");
      assert.equal(ready.descriptor.entryPoint, "Second report.HTM");
      const page = await fetch(ready.url);
      assert.match(page.headers.get("content-type"), /^text\/html/u);
      assert.equal(await page.text(), "Second report");
      const restarted = await supervisor.restart("project:ambiguous");
      assert.equal(restarted.state, "ready");
      assert.equal(restarted.descriptor.entryPoint, "Second report.HTM");
      assert.equal(await (await fetch(restarted.url)).text(), "Second report");
    } finally {
      await supervisor.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-160: static declarations reject escaping, hidden, and non-HTML entry points", async () => {
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined });
    try {
      for (const entryPoint of [
        "../report.html", "nested/report.html", "C:\\report.html", "/report.html",
        "https://example.com/report.html", ".hidden.html", "script.js",
        "report.html?x", "report.html#x", "report.html\0", `${"a".repeat(256)}.html`,
        "\u212a-report.html", "\u017f-report.html", null, undefined,
      ]) {
        await assert.rejects(supervisor.publishStaticWeb("project:invalid", {
          kind: "staticWeb", outputRoot: ".", entryPoint,
        }), /DELIVERY_PREVIEW_DESCRIPTOR_INVALID/u);
      }
    } finally {
      await supervisor.close();
    }
  });

  await assertContractCase("UI-160: automatic HTML discovery refuses an oversized candidate directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-report-discovery-bound-"));
    await Promise.all(Array.from({ length: 513 }, (_, index) =>
      writeFile(join(root, `document-${index}.txt`), "bounded fixture")));
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => root });
    try {
      const result = await supervisor.start("project:oversized");
      assert.equal(result.state, "failed");
      assert.equal(result.reasonCode, "DELIVERY_PREVIEW_DISCOVERY_LIMIT_EXCEEDED");
      assert.equal(result.url, undefined);
    } finally {
      await supervisor.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-32: admitted nodeWeb descriptor starts automatically and proxies one observed session", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-node-preview-"));
    const root = join(parent, "output");
    const attemptRoot = join(parent, "attempt");
    await mkdir(root, { recursive: true });
    await mkdir(attemptRoot, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ private: true, scripts: { test: "node --test" } }),
    );
    await writeFile(
      join(attemptRoot, "package.json"),
      JSON.stringify({ private: true, scripts: { preview: "node server.mjs" } }),
    );
    await writeFile(
      join(attemptRoot, "server.mjs"),
      "// owned by the generated project\n",
    );
    const starts = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => root,
      nodeRuntime: {

        /** Serve readiness, redirects and cookies in-process; isolation metadata is a fixture, not a sandbox launch. */
        async start(input) {
          starts.push(input);
          const server = createServer((request, response) => {
            if (request.url === "/health") {
              response.statusCode = 204;
              response.end();
              return;
            }
            if (request.url === "/redirect") {
              response.statusCode = 302;
              response.setHeader("location", "/session");
              response.setHeader("set-cookie", ["node_session=ready; Path=/", "orchestra_preview_1234567890abcdef=shadow; Path=/"]);
              response.end();
              return;
            }
            if (request.url === "/session") {
              response.statusCode = request.headers.cookie === "node_session=ready"
                ? 200
                : 401;
              response.end("session ready");
              return;
            }
            response.setHeader("content-type", "text/html; charset=utf-8");
            response.end(`<h1>Node ready at ${request.url}</h1>`);
          });
          const port = await new Promise((resolvePromise, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (address === null || typeof address === "string") {
                reject(new Error("test listener unavailable"));
                return;
              }
              resolvePromise(address.port);
            });
          });
          return {
            port,
            effectiveIsolationProfile: "containerStrong",
            isolationMechanism: "testStrongSandbox",
            exited: new Promise(() => undefined),

            /** Close the HTTP listener owned by this synthetic Node runtime session. */
            async stop() {
              await new Promise((resolvePromise) => server.close(resolvePromise));
            },
          };
        },
      },
    });
    try {
      const ready = await supervisor.publishNodeWeb(
        "project:node",
        {
          kind: "nodeWeb",
          packageRoot: ".",
          packageScript: "preview",
          initialRoute: "/app",
          readinessPath: "/health",
          expectedStatusClass: 2,
        },
        attemptRoot,
      );
      assert.equal(ready.state, "ready");
      assert.equal(ready.descriptor?.kind, "nodeWeb");
      assert.equal(ready.descriptor?.effectiveIsolationProfile, "containerStrong");
      assert.equal(starts.length, 1);
      assert.equal(starts[0].outputRoot, await realpath(attemptRoot));
      assert.equal(starts[0].packageScript, "preview");
      assert.equal("program" in starts[0], false);
      assert.equal("environment" in starts[0], false);
      assert.equal("port" in starts[0], false);
      const page = await fetch(ready.url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Node ready at \/app/u);
      assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/u);
      const capabilityCookie = page.headers.get("set-cookie")?.split(";")[0];
      const redirected = await fetch(new URL("/redirect", ready.url), {
        headers: { cookie: capabilityCookie },
        redirect: "manual",
      });
      assert.equal(redirected.status, 302);
      assert.match(
        redirected.headers.get("location"),
        /^\/orchestra-preview\/[A-Za-z0-9_-]{32}\/session$/u,
      );
      const applicationCookie = redirected.headers.get("set-cookie")?.split(";")[0];
      assert.equal(applicationCookie, "node_session=ready");
      assert.doesNotMatch(redirected.headers.get("set-cookie"), /shadow/u);
      const session = await fetch(new URL(redirected.headers.get("location"), ready.url), {
        headers: { cookie: `${capabilityCookie}; orchestra_preview_1234567890abcdef=other; ${applicationCookie}` },
      });
      assert.equal(session.status, 200);
      assert.equal(await session.text(), "session ready");
      assert.deepEqual(
        ready.logs.map(({ message }) => message),
        [
          "Validating the declared Node application preview.",
          "Starting the admitted private Node runtime.",
          "Waiting for the declared Node readiness endpoint.",
          "Preview is ready.",
        ],
      );
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-32: nodeWeb fails closed without a strong runtime or declared script", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-node-refusal-"));
    await writeFile(
      join(parent, "package.json"),
      JSON.stringify({ private: true, scripts: { dev: "node server.mjs" } }),
    );
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => parent });
    try {
      const missingScript = await supervisor.publishNodeWeb("project:node", {
        kind: "nodeWeb",
        packageRoot: ".",
        packageScript: "preview",
        initialRoute: "/",
        readinessPath: "/health",
        expectedStatusClass: 2,
      });
      assert.equal(missingScript.state, "failed");
      assert.equal(
        missingScript.reasonCode,
        "DELIVERY_PREVIEW_PACKAGE_SCRIPT_UNDECLARED",
      );

      await writeFile(
        join(parent, "package.json"),
        JSON.stringify({ private: true, scripts: { preview: "node server.mjs" } }),
      );
      const unavailable = await supervisor.publishNodeWeb("project:node", {
        kind: "nodeWeb",
        packageRoot: ".",
        packageScript: "preview",
        initialRoute: "/",
        readinessPath: "/health",
        expectedStatusClass: 2,
      });
      assert.equal(unavailable.state, "failed");
      assert.equal(
        unavailable.reasonCode,
        "DELIVERY_PREVIEW_NODE_RUNTIME_UNAVAILABLE",
      );
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-65: a stale readiness failure cannot stop or overwrite its replacement", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-node-generation-"));
    await writeFile(
      join(parent, "package.json"),
      JSON.stringify({ private: true, scripts: { preview: "node server.mjs" } }),
    );
    const oldProbeWaiting = deferred();
    const releaseOldProbe = deferred();
    const sessions = [];
    let runtimeStarts = 0;
    let nowMs = 0;
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => parent,
      nowMs: () => nowMs,
      wait: async () => {
        if (runtimeStarts === 1) {
          oldProbeWaiting.resolve();
          await releaseOldProbe.promise;
        }
      },
      nodeRuntime: {

        /** Return an unhealthy first listener and a healthy replacement to control the readiness race. */
        async start() {
          runtimeStarts += 1;
          const ordinal = runtimeStarts;
          const { server, port } = await listenTestServer((request, response) => {
            response.statusCode = ordinal === 1
              ? 503
              : request.url === "/health" ? 204 : 200;
            response.end();
          });
          const session = {
            server,
            port,
            effectiveIsolationProfile: "containerStrong",
            isolationMechanism: "testStrongSandbox",
            exited: new Promise(() => undefined),

            /** Close the HTTP listener owned by this synthetic Node runtime session. */
            async stop() {
              await closeTestServer(server);
            },
          };
          sessions.push(session);
          return session;
        },
      },
    });
    const declaration = {
      kind: "nodeWeb",
      packageRoot: ".",
      packageScript: "preview",
      initialRoute: "/",
      readinessPath: "/health",
      expectedStatusClass: 2,
    };
    try {
      const oldStart = supervisor.publishNodeWeb(
        "project:generation",
        declaration,
      );
      await oldProbeWaiting.promise;

      const replacement = await supervisor.publishNodeWeb(
        "project:generation",
        declaration,
      );
      assert.equal(replacement.state, "ready");
      assert.equal(replacement.sessionGeneration, 2);

      nowMs = 20_000;
      releaseOldProbe.resolve();
      const staleResult = await oldStart;
      assert.equal(staleResult.state, "ready");
      assert.equal(staleResult.sessionGeneration, 2);
      assert.equal(supervisor.observe("project:generation").sessionGeneration, 2);
      assert.equal((await fetch(replacement.url)).status, 200);
      assert.equal(sessions[1].server.listening, true);
    } finally {
      releaseOldProbe.resolve();
      await supervisor.close();
      await Promise.all(sessions.map(({ server }) => closeTestServer(server)));
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-65: a stale exit diagnostic cannot overwrite a newer ready generation", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-node-exit-generation-"));
    await writeFile(
      join(parent, "package.json"),
      JSON.stringify({ private: true, scripts: { preview: "node server.mjs" } }),
    );
    const exitDiagnosticStarted = deferred();
    const releaseExitDiagnostic = deferred();
    const sessions = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => parent,
      diagnostics: {

        /** Hold the old exit diagnostic until its replacement session is ready. */
        async record(event) {
          if (event.code === "DELIVERY_PREVIEW_NODE_EXITED") {
            exitDiagnosticStarted.resolve();
            await releaseExitDiagnostic.promise;
          }
          return { diagnosticId: `diagnostic-${event.code}` };
        },
      },
      nodeRuntime: {

        /** Return a healthy listener with an externally controlled exit signal. */
        async start() {
          const exit = deferred();
          const { server, port } = await listenTestServer((request, response) => {
            response.statusCode = request.url === "/health" ? 204 : 200;
            response.end();
          });
          const session = {
            server,
            exit,
            port,
            effectiveIsolationProfile: "containerStrong",
            isolationMechanism: "testStrongSandbox",
            exited: exit.promise,

            /** Close the HTTP listener owned by this synthetic Node runtime session. */
            async stop() {
              await closeTestServer(server);
            },
          };
          sessions.push(session);
          return session;
        },
      },
    });
    const declaration = {
      kind: "nodeWeb",
      packageRoot: ".",
      packageScript: "preview",
      initialRoute: "/",
      readinessPath: "/health",
      expectedStatusClass: 2,
    };
    try {
      const first = await supervisor.publishNodeWeb("project:exit", declaration);
      assert.equal(first.state, "ready");
      await closeTestServer(sessions[0].server);
      sessions[0].exit.resolve({ reasonCode: "RUNNER_EXITED" });
      await exitDiagnosticStarted.promise;

      const replacement = await supervisor.publishNodeWeb(
        "project:exit",
        declaration,
      );
      assert.equal(replacement.state, "ready");
      assert.equal(replacement.sessionGeneration, 2);

      releaseExitDiagnostic.resolve();
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      assert.equal(supervisor.observe("project:exit").state, "ready");
      assert.equal(supervisor.observe("project:exit").sessionGeneration, 2);
      assert.equal((await fetch(replacement.url)).status, 200);
    } finally {
      releaseExitDiagnostic.resolve();
      await supervisor.close();
      await Promise.all(sessions.map(({ server }) => closeTestServer(server)));
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-159/160: private static recovery is lazy, scoped and yields to a newer stop", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-preview-restore-"));
    const pending = deferred();
    const requested = deferred();
    const reads = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: id => id === "project:selected" ? parent : undefined,
      savedStaticRootFor: async id => {
        reads.push(id);
        if (id === "project:slow") {
          requested.resolve();
          return pending.promise;
        }
        return id === "project:saved" ? parent : undefined;
      },
    });
    try {
      await writeFile(join(parent, "index.html"), "<h1>Retained pond</h1>");
      assert.equal(supervisor.observe("project:saved").state, "absent");
      assert.equal((await supervisor.start("project:selected")).state, "ready");
      const task = { workItemId: "task:a", attemptId: "attempt:a" };
      const declaration = { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" };
      assert.equal((await supervisor.publishStaticWeb("project:saved", declaration, undefined, task)).state, "absent");
      assert.deepEqual(reads, [], "observation, selected output and Task scopes bypass recovery");
      const ready = await supervisor.start("project:saved");
      assert.equal(ready.state, "ready");
      assert.match(await (await fetch(ready.url)).text(), /Retained pond/u);
      assert.equal((await supervisor.start("project:unrelated")).state, "absent");
      const slow = supervisor.start("project:slow");
      await requested.promise;
      await supervisor.stop("project:slow");
      pending.resolve(parent);
      assert.equal((await slow).state, "stopped");
      assert.deepEqual(reads, ["project:saved", "project:unrelated", "project:slow"]);
      assert.deepEqual(supervisor.observe("project:saved"), ready);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  // ADR-482: each Task attempt may run its own Preview beside the project's.
  await assertContractCase("UI-159/160: shutdown revokes pending Preview starts and releases delayed review bundles", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-preview-close-"));
    const pending = deferred();
    const requested = deferred();
    let disposed = 0;
    let reads = 0;
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => { reads += 1; return undefined; },
      savedStaticRootFor: async () => {
        requested.resolve();
        return pending.promise;
      },
    });
    try {
      await writeFile(join(parent, "index.html"), "<h1>Pond</h1>");
      const start = supervisor.start("project:saved");
      const review = supervisor.startReview("project:review", async () => ({
        root: await pending.promise, dispose: async () => { disposed += 1; },
      }));
      await requested.promise;
      await supervisor.close();
      pending.resolve(parent);
      assert.equal((await start).state, "stopped");
      assert.equal(await review, undefined);
      assert.equal(disposed, 1);
      assert.equal((await supervisor.start("project:saved")).state, "stopped");
      assert.equal((await supervisor.start("project:other")).state, "absent");
      assert.equal(reads, 1, "no Output reads after shutdown");
    } finally {
      pending.resolve(parent);
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-482: parallel Tasks each serve their own Preview without replacing the project's or each other's", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-task-preview-"));
    const roots = {};
    for (const name of ["project", "one", "two", "three", "other"]) {
      roots[name] = join(parent, name);
      await mkdir(roots[name], { recursive: true });
      await writeFile(join(roots[name], "index.html"), `<!doctype html><h1>${name} build</h1>`);
    }
    const diagnostics = [];
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => roots.project,
      limits: { value: (key) => key === "previewTaskSessions" ? 2 : ADJUSTABLE_LIMITS[key].default },
      diagnostics: {

        /** Capture lifecycle diagnostics for Task identity and redaction assertions. */
        async record(event) {
          diagnostics.push(event);
          return { diagnosticId: `diagnostic-${diagnostics.length}` };
        },
      },
    });
    const declaration = { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" };
    const one = { workItemId: "task:one", attemptId: "attempt:one" };
    const two = { workItemId: "task:two", attemptId: "attempt:two" };
    const three = { workItemId: "task:three", attemptId: "attempt:three" };
    try {
      const project = await supervisor.start("project:shared");
      const [first, second] = await Promise.all([
        supervisor.publishStaticWeb("project:shared", declaration, roots.one, one),
        supervisor.publishStaticWeb("project:shared", declaration, roots.two, two),
      ]);
      assert.deepEqual([project.state, first.state, second.state], ["ready", "ready", "ready"]);
      assert.equal(new Set([project.url, first.url, second.url]).size, 3, "each Preview has its own address");
      assert.match(await (await fetch(first.url)).text(), /one build/u);
      assert.match(await (await fetch(second.url)).text(), /two build/u);
      assert.match(await (await fetch(project.url)).text(), /project build/u, "the project's Preview keeps running");
      assert.equal(supervisor.observe("project:shared").url, project.url);
      assert.equal(supervisor.observe("project:shared", one).url, first.url);

      // A second private project must not interrupt the original page, its root-relative assets, or its Tasks.
      const other = await supervisor.publishStaticWeb("project:other", declaration, roots.other);
      assert.equal(other.state, "ready");
      assert.deepEqual(supervisor.observe("project:shared"), project);
      assert.match(await (await fetch(project.url)).text(), /project build/u);
      const cookie = async url => (await fetch(url, { method: "HEAD" })).headers.get("set-cookie").split(";")[0];
      const left = await cookie(project.url), right = await cookie(other.url);
      assert.notEqual(left.split("=")[0], right.split("=")[0], "loopback ports share a browser cookie jar");
      const rootPage = (url, value) => fetch(new URL("/index.html", url), { headers: { cookie: value } });
      assert.equal((await rootPage(other.url, left)).status, 404);
      assert.equal((await rootPage(project.url, right)).status, 404);
      assert.match(await (await rootPage(project.url, left + "; " + right)).text(), /project build/u);
      assert.match(await (await rootPage(other.url, left + "; " + right)).text(), /other build/u);
      const fresh = await supervisor.restart("project:shared");
      assert.notEqual(fresh.url, project.url);
      assert.equal((await rootPage(fresh.url, left)).status, 404, "a replaced session loses access");
      await supervisor.stop("project:shared");
      await assert.rejects(fetch(fresh.url));
      assert.deepEqual(supervisor.observe("project:other"), other);
      assert.match(await (await fetch(other.url)).text(), /other build/u);
      assert.equal(supervisor.observe("project:shared", one).state, "ready");

      // A Task's republication replaces only its own session.
      await writeFile(join(roots.one, "index.html"), "<!doctype html><h1>one rebuilt</h1>");
      const republished = await supervisor.publishStaticWeb("project:shared", declaration, roots.one, one);
      assert.equal(republished.state, "ready");
      assert.notEqual(republished.url, first.url);
      await assert.rejects(fetch(first.url));
      assert.match(await (await fetch(republished.url)).text(), /one rebuilt/u);
      assert.match(await (await fetch(second.url)).text(), /two build/u);

      // Past the human's limit a Task is refused by name, and nothing else stops.
      const refused = await supervisor.publishStaticWeb("project:shared", declaration, roots.three, three);
      assert.deepEqual([refused.state, refused.reasonCode], ["failed", "DELIVERY_PREVIEW_TASK_LIMIT"]);
      assert.match(refused.logs.at(-1).message, /Every Task Preview place is in use/u);
      assert.equal(supervisor.observe("project:shared", two).state, "ready");

      // An ended attempt's Preview stops and is forgotten, which frees its place.
      await supervisor.stopAttempt("attempt:two");
      await assert.rejects(fetch(second.url));
      assert.deepEqual(supervisor.observe("project:shared", two),
        { projectId: "project:shared", state: "absent", sessionGeneration: 0, files: [], logs: [] });
      const third = await supervisor.publishStaticWeb("project:shared", declaration, roots.three, three);
      assert.equal(third.state, "ready");
      assert.match(await (await fetch(third.url)).text(), /three build/u);

      // Deleting a project ends its Task Previews; the other project's Preview runs on.
      await supervisor.stopProjectTasks("project:shared");
      await assert.rejects(fetch(third.url));
      await assert.rejects(fetch(republished.url));
      assert.equal(supervisor.observe("project:shared", three).state, "absent");
      assert.match(await (await fetch(other.url)).text(), /other build/u);

      const taskRecords = diagnostics.filter((event) => event.workItemId !== undefined);
      assert.ok(taskRecords.length > 0 && taskRecords.every((event) => event.projectId === "project:shared" && /^attempt:/u.test(event.attemptId)));
      assert.ok(diagnostics.some((event) => event.reasonCode === "DELIVERY_PREVIEW_TASK_LIMIT" && event.workItemId === "task:three"));
      assert.doesNotMatch(JSON.stringify(diagnostics), /orchestra-task-preview-|index\.html/iu);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("Feature siblings reuse a matching static server with independent, revocable grants", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-feature-preview-"));
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined });
    const declaration = { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" };
    const open = (id, feature = "a", revision = "1", project = "project:feature") => supervisor.publishStaticWeb(
      project, declaration, parent, { workItemId: "task:" + id, attemptId: "attempt:" + id,
        featureBuild: { sharedCheckout: "feature-" + feature.repeat(32), revision: revision.repeat(64) } });
    try {
      await writeFile(join(parent, "index.html"), "<h1>Build</h1>");
      const [one, two] = await Promise.all([open("one"), open("two")]);
      assert.equal(one.state, "ready");
      assert.equal(two.state, "ready");
      assert.notEqual(one.sessionGeneration, two.sessionGeneration);
      assert.notEqual(one.url, two.url);
      const origin = result => new URL(result.url).origin;
      assert.equal(origin(one), origin(two));
      const cookie = async url => (await fetch(url)).headers.get("set-cookie").split(";")[0];
      const left = await cookie(one.url), right = await cookie(two.url);
      assert.notEqual(left.split("=")[0], right.split("=")[0]);
      const read = (url, value) => fetch(url, { headers: { cookie: value } });
      assert.equal((await read(origin(one), left)).status, 200);
      assert.notEqual(origin(await open("other", "b")), origin(one));
      const other = await open("other-revision", "a", "2");
      assert.notEqual(origin(other), origin(one));
      const rebound = await open("other-revision");
      assert.equal(origin(rebound), origin(one), "a republished Task must bind to the current feature seal");
      const oldCookie = await cookie(rebound.url);
      const republished = await open("other-revision");
      const newCookie = await cookie(republished.url);
      assert.equal(oldCookie.split("=")[0], newCookie.split("=")[0], "ended sessions recycle cookie names");
      assert.notEqual(oldCookie, newCookie);
      assert.equal((await read(origin(republished), oldCookie)).status, 404);
      assert.equal(origin(republished), origin(one));
      assert.notEqual(republished.url, rebound.url, "explicit republish rotates its own grant");
      assert.equal((await fetch(rebound.url)).status, 404);
      await supervisor.stopAttempt("attempt:other-revision");
      assert.notEqual(origin(await open("other-project", "a", "1", "project:other")), origin(one));
      const output = id => supervisor.publishStaticWeb("project:feature", declaration, parent, {
        workItemId: "task:output-" + id, attemptId: "attempt:output-" + id,
        featureBuild: { sharedCheckout: "request-" + "a".repeat(32), revision: "1".repeat(64) },
      });
      const [first, second] = await Promise.all([output(1), output(2)]);
      assert.equal(origin(first), origin(second), "same-request sealed Output can share a listener");
      assert.notEqual(origin(first), origin(one), "a request and feature with the same suffix stay separate");

      await supervisor.stopAttempt("attempt:one");
      assert.equal((await read(one.url, right)).status, 404, "a sibling cookie cannot restore a stale URL");
      assert.equal((await read(origin(one), left)).status, 404);
      assert.equal((await read(origin(two), right)).status, 200);
      assert.equal((await fetch(two.url)).status, 200);
      await writeFile(join(parent, "index.html"), "<h1>Changed bytes</h1>");
      assert.notEqual(origin(await open("different")), origin(two), "a claimed revision never substitutes for content");
      await supervisor.stopAttempt("attempt:two");
      await assert.rejects(fetch(two.url), "the last grant releases the listener");
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-482: a Task Preview serves only its attempt's own output, and its identity is bounded", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-task-preview-root-"));
    await writeFile(join(parent, "index.html"), "<!doctype html><h1>project output</h1>");
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => parent });
    const declaration = { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" };
    try {
      const unbound = await supervisor.publishStaticWeb("project:one", declaration, undefined, { workItemId: "task:one", attemptId: "attempt:one" });
      assert.deepEqual([unbound.state, unbound.reasonCode], ["absent", "DELIVERY_PREVIEW_OUTPUT_UNAVAILABLE"], "never the project's output");
      for (const task of [{ workItemId: "", attemptId: "attempt:one" }, { workItemId: "task:one", attemptId: "a\nb" },
        { workItemId: "x".repeat(257), attemptId: "attempt:one" }]) {
        await assert.rejects(supervisor.publishStaticWeb("project:one", declaration, parent, task), /DELIVERY_PREVIEW_TASK_INVALID/u);
      }
      assert.throws(() => supervisor.observe("project:one", { workItemId: "task:one" }), /DELIVERY_PREVIEW_TASK_INVALID/u);

      // A publication still in flight when its attempt ends never leaves a session running, and a later one starts nothing.
      const ending = { workItemId: "task:ending", attemptId: "attempt:ending" };
      const inFlight = supervisor.publishStaticWeb("project:one", declaration, parent, ending);
      await supervisor.stopAttempt("attempt:ending");
      const settled = await inFlight;
      assert.notEqual(settled.state, "ready");
      assert.equal(supervisor.observe("project:one", ending).state, "absent");
      const late = await supervisor.publishStaticWeb("project:one", declaration, parent, ending);
      assert.deepEqual([late.state, supervisor.observe("project:one", ending).state], ["absent", "absent"]);
      const fresh = await supervisor.publishStaticWeb("project:one", declaration, parent, { workItemId: "task:ending", attemptId: "attempt:retry" });
      assert.equal(fresh.state, "ready", "the Task's next attempt runs its own Preview");
      assert.match(await (await fetch(fresh.url)).text(), /project output/u);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-482: two Tasks' Node Previews run at once, and an ended attempt stops only its runtime", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-task-node-preview-"));
    const stopped = [];
    for (const name of ["one", "two"]) {
      await mkdir(join(parent, name), { recursive: true });
      await writeFile(join(parent, name, "package.json"), JSON.stringify({ private: true, scripts: { preview: "node server.mjs" } }));
      await writeFile(join(parent, name, "server.mjs"), "// owned by the generated project\n");
    }
    const supervisor = new DeliveryPreviewSupervisor({
      rootFor: () => undefined,
      nodeRuntime: {

        /** Serve readiness and a page naming its Task's build; isolation metadata is a fixture, not a sandbox launch. */
        async start(input) {
          const name = input.outputRoot.endsWith("one") ? "one" : "two";
          const { server, port } = await listenTestServer((request, response) => {
            if (request.url === "/health") {
              response.statusCode = 204;
              response.end();
              return;
            }
            response.end(`<h1>${name} node</h1>`);
          });
          return {
            port,
            effectiveIsolationProfile: "containerStrong",
            isolationMechanism: "testStrongSandbox",
            exited: new Promise(() => undefined),

            /** Record and close this Task's synthetic runtime. */
            async stop() {
              stopped.push(name);
              await closeTestServer(server);
            },
          };
        },
      },
    });
    const declaration = { kind: "nodeWeb", packageRoot: ".", packageScript: "preview", initialRoute: "/", readinessPath: "/health", expectedStatusClass: 2 };
    try {
      const [one, two] = await Promise.all(["one", "two"].map((name) => supervisor.publishNodeWeb("project:node",
        declaration, join(parent, name), { workItemId: `task:${name}`, attemptId: `attempt:${name}` })));
      assert.deepEqual([one.state, two.state], ["ready", "ready"]);
      assert.match(await (await fetch(one.url)).text(), /one node/u);
      assert.match(await (await fetch(two.url)).text(), /two node/u);
      assert.deepEqual(stopped, [], "neither Task's runtime replaced the other's");
      await supervisor.stopAttempt("attempt:one");
      assert.deepEqual(stopped, ["one"]);
      assert.match(await (await fetch(two.url)).text(), /two node/u);

      // Project Node runtimes keep their exclusive slot, independent of static projects and Task runtimes.
      await writeFile(join(parent, "index.html"), "<h1>Private pond</h1>");
      const pond = await supervisor.publishStaticWeb("project:pond", { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" }, parent);
      const serverA = await supervisor.publishNodeWeb("project:a", declaration, join(parent, "one"));
      assert.equal(serverA.state, "ready");
      assert.match(await (await fetch(pond.url)).text(), /Private pond/u);
      const refreshed = await supervisor.restart("project:pond");
      assert.equal(supervisor.observe("project:a").url, serverA.url);
      const serverB = await supervisor.publishNodeWeb("project:b", declaration, join(parent, "two"));
      assert.equal(serverB.state, "ready");
      assert.equal(supervisor.observe("project:a").state, "stopped");
      assert.equal(supervisor.observe("project:pond").url, refreshed.url);
      assert.match(await (await fetch(refreshed.url)).text(), /Private pond/u);
      assert.match(await (await fetch(two.url)).text(), /two node/u);
    } finally {
      await supervisor.close();
      await rm(parent, { recursive: true, force: true });
    }
  });
}
