/** ADR-344 route contracts: only the local human reads or changes a project's checks and reads a result's check output. */

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { parseLibraryItems } from "@orchestra/schemas/wire/project-library";
import { ProjectLibrary } from "../../../dist/application/index.js";
import { buildHttpServer, registerProjectLibraryRoutes, registerProjectCheckRoutes } from "../../../dist/transport/index.js";
import { parseProjectCheckSettings } from "../../../dist/domain/index.js";
import { parseProjectChecks, parseProjectCheckRun } from "../../../../schemas/wire/project-checks.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify the human-only check routes and their typed refusals. */
export async function verifyContract() {
  await assertContractCase("P10CHECKS-01/ADR-344/NFR-SEC-001: only the local human reads and changes the checks; agents and malformed commands are refused", async () => {
    let saved = { version: 0, settings: { commands: [], holdMerge: false, timeoutMinutes: 10 } };
    const updates = [];
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt"
            : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } },
      requestIds: { nextId: () => "request:checks" }, correlationIds: { nextId: () => "correlation:checks" },
      registerRoutes(instance) {
        registerProjectCheckRoutes(instance, {
          authorize: (subject, projectId) => subject.tenantId === "local" && subject.subjectId === "local-user" && projectId === "project:one",
          settings: async () => saved,
          async update(projectId, command) {
            updates.push({ projectId, ...command });
            if (command.expectedVersion !== saved.version) throw Object.assign(new Error("PROJECT_CHECKS_CHANGED"), { statusCode: 409, orchestraReasonCode: "PROJECT_CHECKS_CHANGED" });
            saved = { version: saved.version + 1, settings: parseProjectCheckSettings(command.settings) };
            return saved;
          },
          run: async (_projectId, candidateId) => candidateId === "candidate:none" ? { candidateId, status: "none", checks: [] }
            : { candidateId, status: "failed", startedAt: "2026-10-03T12:00:00.000Z", completedAt: "2026-10-03T12:01:00.000Z",
              checks: [{ name: "Tests", command: "npm test", status: "failed", exitCode: 1, durationMs: 900, output: "expected 2, got 3\n" }] },
        });
      },
    });
    const url = "/projects/project:one/checks";
    const put = (payload, headers = {}) => server.inject({ method: "PUT", url, payload,
      headers: { "x-orchestra-session": "session", "idempotency-key": "checks:1", ...headers } });
    try {
      assert.equal((await server.inject({ method: "GET", url })).statusCode, 401);
      for (const header of ["agent", "read"]) {
        assert.equal((await server.inject({ method: "GET", url, headers: { "x-orchestra-session": header } })).statusCode, 404,
          "agent credentials never see the human's checks");
        assert.equal((await put({ expectedVersion: 0, idempotencyKey: "checks:1", settings: { commands: [], holdMerge: true } },
          { "x-orchestra-session": header })).statusCode, 404);
      }
      assert.equal((await server.inject({ method: "GET", url: url.replace("project:one", "project:other"),
        headers: { "x-orchestra-session": "session" } })).statusCode, 404);
      const view = await server.inject({ method: "GET", url, headers: { "x-orchestra-session": "session" } });
      assert.equal(view.statusCode, 200, view.body);
      const { presets, ...listed } = parseProjectChecks(JSON.parse(view.body));
      assert.deepEqual(listed, { version: 0, settings: { commands: [], holdMerge: false, timeoutMinutes: 10 },
        limits: { commands: 8, name: 60, command: 2000, timeoutMinutes: { minimum: 1, maximum: 120, default: 10 } } });
      // ADR-480: every suggestion fits one saved row and any tools downloaded by npx have exact versions.
      assert.deepEqual(presets.slice(0, 4).map(({ id, name }) => [id, name]), [["design-anti-patterns", "Design anti-patterns"], ["design-tokens", "Design tokens"],
        ["accessibility-lint", "Accessibility lint"], ["playwright-tests", "Playwright tests"]]);
      for (const preset of presets) {
        assert.doesNotThrow(() => parseProjectCheckSettings({ commands: [{ name: preset.name, command: preset.command }], holdMerge: true }), preset.id);
        for (const tool of preset.command.matchAll(/npx --yes ([@a-z0-9/-]+)@(\S+)/gu)) assert.match(tool[2], /^\d+\.\d+\.\d+$/u, `${preset.id}: ${tool[1]}`);
      }
      assert.equal(presets[1].command.includes("--config design-tokens/stylelint.json"), true);
      assert.equal([...presets[2].command.matchAll(/ -D jsx-a11y\//gu)].length, 31);
      assert.equal(presets[3].command, "npx --no-install playwright test");

      // The catalog can exceed the saved list. Each language offers independent checks with no source fixes or installs.
      const languages = [
        ["typescript-javascript", "TypeScript / JavaScript", /node .*node_modules\/eslint\/.*--max-warnings 0/u, /node .*node_modules\/prettier\/.*--check/u],
        ["rust", "Rust", /rustup run stable cargo clippy .*--frozen -- -D warnings/u, /rustup run stable cargo fmt --all --check/u],
        ["python", "Python", /ruff check --no-fix --no-fix-only --no-cache/u, /ruff format --check --no-cache/u],
        ["go", "Go", /revive -set_exit_status/u, /golangci-lint fmt --enable gofmt --diff/u],
        ["csharp", "C#", /dotnet format style --verify-no-changes --no-restore/u, /dotnet format whitespace --verify-no-changes --no-restore/u],
        ["java", "Java", /mvn --offline --batch-mode checkstyle:check/u, /mvn --offline --batch-mode spotless:check/u],
      ];
      assert.equal(new Set(presets.map(preset => preset.id)).size, presets.length);
      for (const [id, language, lint, format] of languages) {
        for (const [kind, pattern] of [["lint", lint], ["format", format]]) {
          const preset = presets.find(entry => entry.id === id + "-" + kind);
          assert.equal(preset?.name, language + " " + kind);
          assert.match(preset.command, pattern);
          assert.doesNotMatch(preset.command, /\b(?:npx|install|apply)\b|--(?:fix|write)\b/u);
        }
      }
      const suggestions = presets.map(({ name, command }) => ({ name, command }));
      assert.throws(() => parseProjectCheckSettings({ commands: suggestions, holdMerge: false }), /PROJECT_CHECKS_TOO_MANY/u);
      assert.throws(() => parseProjectChecks({ ...listed, settings: { ...listed.settings, commands: suggestions } }), /PROJECT_CHECKS_INVALID/u);
      for (const payload of [{ expectedVersion: 0, settings: { commands: [], holdMerge: true } },
        { expectedVersion: 0, idempotencyKey: "other", settings: { commands: [], holdMerge: true } },
        { expectedVersion: -1, idempotencyKey: "checks:1", settings: { commands: [], holdMerge: true } },
        { expectedVersion: 0, idempotencyKey: "checks:1", settings: { commands: [], holdMerge: true }, force: true }]) {
        const response = await put(payload);
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
        assert.match(response.body, /PROJECT_CHECKS_REQUEST_INVALID/u);
      }
      const refused = await put({ expectedVersion: 0, idempotencyKey: "checks:1", settings: { commands: [{ name: "Tests", command: "" }], holdMerge: true } });
      assert.equal(refused.statusCode, 400);
      assert.match(refused.body, /PROJECT_CHECKS_COMMAND_INVALID/u, "a refused list names its reason");
      const engineering = { enabled: true, documentation: false, observability: true, regressionTests: true, autoFormat: false, selfReview: true };
      for (const invalid of [null, false, [], { enabled: true }, { ...engineering, extra: true }, { ...engineering, autoFormat: "yes" }]) {
        const settings = { ...listed.settings, engineering: invalid };
        assert.throws(() => parseProjectChecks({ ...listed, settings }), /PROJECT_CHECKS_INVALID/u);
        const response = await put({ expectedVersion: 0, idempotencyKey: "checks:1", settings });
        assert.equal(response.statusCode, 400);
        assert.match(response.body, /PROJECT_CHECKS_INVALID/u);
      }
      const changed = await put({ expectedVersion: 0, idempotencyKey: "checks:1",
        settings: { commands: [{ name: "Tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 20 } });
      assert.equal(changed.statusCode, 200, changed.body);
      assert.deepEqual(parseProjectChecks(JSON.parse(changed.body)).settings, { commands: [{ name: "Tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 20 });
      assert.equal(updates.at(-1).subjectId, "local-user");
      const commands = [{ name: "Build", command: "npm run build" }, { name: "Lint", command: "node --check page.js", after: [], fileScope: { feature: "Page", inputs: ["page.js"] } },
        { name: "Preview", command: "npm run preview", after: ["Build"] }];
      const scheduled = await put({ expectedVersion: 1, idempotencyKey: "checks:1", settings: { commands, holdMerge: true, engineering } });
      assert.equal(scheduled.statusCode, 200);
      const expected = { commands, holdMerge: true, timeoutMinutes: 10, engineering };
      assert.deepEqual(parseProjectChecks(scheduled.json()).settings, expected);
      const reloaded = await server.inject({ method: "GET", url, headers: { "x-orchestra-session": "session" } });
      assert.deepEqual(parseProjectChecks(reloaded.json()).settings, expected);
      const invalid = JSON.parse(scheduled.body);
      const missingInputs = structuredClone(invalid);
      missingInputs.settings.commands[1].fileScope.inputs = [];
      assert.throws(() => parseProjectChecks(missingInputs), /PROJECT_CHECKS_INVALID/u);
      invalid.settings.commands[1].after = ["Preview"];
      assert.throws(() => parseProjectChecks(invalid), /PROJECT_CHECKS_INVALID/u);
      assert.equal((await put({ expectedVersion: 0, idempotencyKey: "checks:1", settings: { commands: [], holdMerge: false } })).statusCode, 409);
      const run = await server.inject({ method: "GET", url: "/projects/project:one/workspace/candidates/candidate:one/checks",
        headers: { "x-orchestra-session": "session" } });
      assert.equal(run.statusCode, 200, run.body);
      assert.equal(parseProjectCheckRun(JSON.parse(run.body), "candidate:one").checks[0].output, "expected 2, got 3\n");
      assert.equal((await server.inject({ method: "GET", url: "/projects/project:one/workspace/candidates/candidate:one/checks",
        headers: { "x-orchestra-session": "agent" } })).statusCode, 404, "check output is the human's to read");
      assert.equal((await server.inject({ method: "GET", url: "/projects/project:one/workspace/candidates/bad%20id/checks",
        headers: { "x-orchestra-session": "session" } })).statusCode, 400);
      assert.equal(JSON.parse((await server.inject({ method: "GET", url: "/projects/project:one/workspace/candidates/candidate:none/checks",
        headers: { "x-orchestra-session": "session" } })).body).status, "none");
    } finally {
      await server.close();
    }
  });
  await assertContractCase("UI-157/FR-GIT-001: local project workflows and release evidence are scoped, versioned and inert", async () => {
    const events = new FakeEventStore();
    const library = () => new ProjectLibrary({ events, parseLibraryItems, tenantId: "local", createId: randomUUID, now: () => "2026-12-12T00:00:00.000Z",
      digest: value => createHash("sha256").update(value).digest("hex") });
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user",
          method: request.localSessionHeader === "user" ? "localSession" : "agentRead" } };
      } },
      requestIds: { nextId: randomUUID }, correlationIds: { nextId: randomUUID },
      registerRoutes(app) { registerProjectLibraryRoutes(app, { library: library(), authorize: async (_, id) => ["p1", "p2"].includes(id) }); },
    });
    const call = (kind, items, version = 0, key = "save", project = "p1", user = "user") => server.inject({
      url: "/projects/" + project + "/library/" + kind, method: items ? "PUT" : "GET",
      headers: { "x-orchestra-session": user, ...(items && { "idempotency-key": key }) },
      ...(items && { payload: { items, expectedVersion: version, idempotencyKey: key } }),
    });
    try {
      const items = [{ id: "smoke", name: "Check build", instructions: "Review before publishing" }];
      for (const body of [undefined, items]) {
        assert.equal((await call("workflows", body, 0, "save", "p1", "agent")).statusCode, 404);
        assert.equal((await call("workflows", body, 0, "save", "other")).statusCode, 404);
      }
      assert.equal((await call("workflows", [...items, ...items])).statusCode, 400);
      assert.equal((await call("workflows", [{ ...items[0], run: true }])).statusCode, 400);
      const result = await call("workflows", items);
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().version, 1);
      assert.deepEqual((await call("workflows", items)).json(), result.json());
      assert.equal((await call("workflows", [], 0, "late")).statusCode, 409);
      assert.deepEqual((await library().read("p1", "workflows")).items, items);
      assert.deepEqual((await library().read("p2", "workflows")).items, []);
      const record = { candidateId: "c1", commitSha: "a".repeat(40), releaseSha: "b".repeat(40), pushed: "main",
        deployed: "", productionVerified: "access verified" };
      assert.equal((await call("releases", [record])).statusCode, 400);
      record.deployed = "production build 1";
      assert.equal((await call("releases", [record])).statusCode, 200);
      assert.deepEqual((await call("releases")).json().items, [record]);
      assert.equal((await call("workflows", [], 1, "clear")).statusCode, 200);
      assert.deepEqual((await call("workflows", items)).json().items, []);
      assert.deepEqual((await library().read("p1", "releases")).items, [record]);
    } finally { await server.close(); }
  });
}
