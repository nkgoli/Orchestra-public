/** P10TOKENS-01/ADR-256: the user-configurable Task token budget, its executor gate, human-only routes and retry accounting. */

import assert from "node:assert/strict";
import { buildHttpServer } from "../../../dist/transport/index.js";
import { registerTaskTokenBudgetRoutes } from "../../../dist/transport/task-token-budget-routes.js";
import { ProjectBudgetService, TaskTokenBudgetService, withTaskTokenBudget, buildTaskUsage, TASK_USAGE_TURN_LIMIT } from "../../../dist/application/index.js";
import { parseTaskExecution } from "@orchestra/schemas/wire/task-execution";
import { readTaskExecution } from "../../../dist/application/index.js";
import { parseTaskUsage, parseTaskTokenBudgetSettings } from "@orchestra/schemas/wire/task-usage";
import { managerTaskRetriesWithoutSubmission } from "../../../dist/application/manager-mcp-controller.js";
import { executionFailureOf, executionFailureRetryable } from "../../../dist/ports/index.js";
import {
  DEFAULT_TASK_TOKEN_LIMIT,
  taskTokenBudgetContinueAssignmentId,
} from "../../../dist/domain/index.js";
import { FakeEventStore, FakeUsageTelemetryStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const scope = { tenantId: "local", projectId: "project-1", taskId: "task-1" };

/** A budget over fake events and usage, with helpers to record spend. */
function fixture(executionStartedAt, defaultExecutionRequestLimit) {
  const usage = new FakeUsageTelemetryStore();
  const events = new FakeEventStore();
  let id = 0;
  const budget = new TaskTokenBudgetService({
    events, usage,
    clock: { now: () => "2026-09-23T00:00:00.000Z" }, ids: { nextId: () => `event-${++id}` },
    settingsOwner: { tenantId: "local", subjectId: "human" },
    ...(executionStartedAt === undefined ? {} : { executionStartedAt }),
    ...(defaultExecutionRequestLimit === undefined ? {} : { defaultExecutionRequestLimit }),
  });
  /** Record one measured increment for the Task. */
  const spend = (tokens, extra = {}) => usage.append({ id: `usage-${++id}`, tenantId: "local", projectId: scope.projectId,
    taskId: scope.taskId, attemptId: "attempt-1", provider: "claude", model: "m", measuredAt: `2026-09-23T00:00:${String(id).padStart(2, "0")}.000Z`,
    inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, totalTokens: tokens, costUsd: null, costProvenance: "unknown", ...extra });
  const command = (key) => ({ subjectId: "human", correlationId: `correlation-${key}`, idempotencyKey: key });
  const projectBudget = new ProjectBudgetService({ events, usage,
    now: () => "2026-09-23T00:00:00.000Z", nextId: () => `project-budget-${++id}` });
  return { budget, projectBudget, events, usage, spend, command };
}

/** Verify defaults, weighting, limits, grants and the typed pause outcome. */
export async function verifyBudgetService() {
  await assertContractCase("FR-COST-003: shared project spend survives retries, edits and replay while other projects stay independent", async () => {
    const f = fixture();
    f.spend(800_000, { costUsd: "105.000000" }); // historical spend predates opt-in
    const save = (key, expectedVersion, tokenLimit, costLimitCents, reset = false) =>
      f.projectBudget.set(scope, { ...f.command(key), expectedVersion, tokenLimit, costLimitCents, reset });
    const enabled = await save("enable", 0, 500, 125);
    assert.equal(enabled.tokens, 0);
    assert.equal(enabled.microUsd, 0);
    f.spend(100, { taskId: "manager", cacheReadTokens: 11, costUsd: "0.300000" });
    f.spend(150, { taskId: "task:other", attemptId: "helper", costUsd: "0.949999" });
    f.spend(100, { attemptId: "retry" });
    f.spend(900, { projectId: "project-2" });
    f.spend(900, { tenantId: "other" });
    const snapshot = await f.projectBudget.read(scope);
    assert.equal(snapshot.tokens, 352);
    assert.equal(snapshot.microUsd, 1249999);
    assert.equal(snapshot.unpriced, 1);
    assert.equal(snapshot.reached, false);
    await f.projectBudget.assertAvailable(scope);
    f.spend(1, { taskId: "task:other", costUsd: "0.000001" });
    assert.equal((await f.projectBudget.read(scope)).reached, true);
    const gated = withTaskTokenBudget({ async execute() { assert.fail("should not start"); },
      async continue() { assert.fail("should not continue"); },
      async prepareRetry() { assert.fail("should not prepare"); } }, f.budget, "local", f.projectBudget);
    const input = { projectId: scope.projectId, workItemId: scope.taskId, workItem: { id: scope.taskId } };
    await Promise.all([gated.execute(input), gated.continue(input), gated.prepareRetry(input)].map(call =>
      assert.rejects(call, error => executionFailureOf(error)?.cause === "PROJECT_BUDGET_REACHED" &&
        !executionFailureRetryable(executionFailureOf(error)))));
    await f.projectBudget.assertAvailable({ ...scope, projectId: "project-2" });
    assert.equal((await save("raise", 1, 354, null)).tokens, 353, "edits keep all prior usage");
    f.spend(1);
    assert.equal((await f.projectBudget.read(scope)).reached, true, "token limit works without USD");
    const reset = await save("reset", 2, 354, null, true);
    assert.equal(reset.tokens, 0);
    f.spend(10);
    assert.equal((await save("reset", 2, 354, null, true)).tokens, 10, "a duplicate reset cannot erase later usage");
    await assert.rejects(save("other", 2, 354, null, true), /PROJECT_BUDGET_CHANGED/);
    await assert.rejects(save("invalid", 3, 354, -1), /PROJECT_BUDGET_INVALID/);
    const edits = await Promise.allSettled([save("edit-a", 3, 400, null), save("edit-b", 3, 500, null)]);
    assert.equal(edits.filter(edit => edit.status === "fulfilled").length, 1, "one writer owns the version");
    assert.equal((await f.usage.read(scope)).length, 7, "a reset keeps historical telemetry");
  });

  await assertContractCase("P10LIMITGUIDANCETOKENS-01/FR-COST-003: a 10M default, weighted spend, a configurable limit and human grants", async () => {
    const f = fixture();
    assert.deepEqual(await f.budget.settings(), { version: 0, taskTokenLimit: DEFAULT_TASK_TOKEN_LIMIT, executionRequestLimit: 500,
      useDefaultExecutionRequestLimit: true });
    f.spend(400_000);
    // Cache reads count at a tenth: 1,000,000 cache-read tokens spend 100,000.
    f.spend(0, { cacheReadTokens: 1_000_000 });
    let status = await f.budget.status(scope);
    assert.deepEqual(status, { limit: 10_000_000, granted: 0, spent: 500_000, remaining: 9_500_000, reached: false });

    const updated = await f.budget.updateSettings({ ...f.command("limit-1"), expectedVersion: 0, taskTokenLimit: 500_000 });
    assert.equal(updated.taskTokenLimit, 500_000);
    assert.equal((await f.budget.updateSettings({ ...f.command("limit-1"), expectedVersion: 0, taskTokenLimit: 500_000 })).version, updated.version,
      "a replayed settings command is idempotent");
    await assert.rejects(f.budget.updateSettings({ ...f.command("limit-2"), expectedVersion: 0, taskTokenLimit: 2_000_000 }),
      { message: "TASK_TOKEN_BUDGET_SETTINGS_CHANGED" });
    for (const invalid of [0, 9_999, 1.5, "1000000", -1]) {
      await assert.rejects(f.budget.updateSettings({ ...f.command(`bad-${invalid}`), expectedVersion: updated.version, taskTokenLimit: invalid }),
        { message: "TASK_TOKEN_BUDGET_LIMIT_INVALID" });
    }

    status = await f.budget.status(scope);
    assert.equal(status.reached, true);
    const refused = await f.budget.assertAvailable(scope).then(() => undefined, (error) => error);
    const failure = executionFailureOf(refused);
    assert.equal(failure?.cause, "TASK_TOKEN_BUDGET_REACHED");
    assert.equal(failure?.effect, "notStarted");
    assert.equal(executionFailureRetryable(failure), false, "no automatic layer may retry a budget pause");

    const granted = await f.budget.grant(scope, { ...f.command("grant-1"), tokens: 250_000 });
    assert.deepEqual(granted, { limit: 500_000, granted: 250_000, spent: 500_000, remaining: 250_000, reached: false });
    assert.equal((await f.budget.grant(scope, { ...f.command("grant-1"), tokens: 250_000 })).granted, 250_000, "a replayed grant counts once");
    await assert.rejects(f.budget.grant(scope, { ...f.command("grant-2"), tokens: 5 }), { message: "TASK_TOKEN_BUDGET_GRANT_INVALID" });

    const off = await f.budget.updateSettings({ ...f.command("off"), expectedVersion: updated.version, taskTokenLimit: null });
    assert.equal(off.taskTokenLimit, null);
    f.spend(50_000_000);
    assert.deepEqual(await f.budget.status(scope), { limit: null, granted: 250_000, spent: 50_500_000, remaining: null, reached: false });

    const requestCommand = { ...f.command("requests"), expectedVersion: off.version, taskTokenLimit: null, executionRequestLimit: 80 };
    const requestSettings = await f.budget.updateSettings(requestCommand);
    assert.equal(requestSettings.executionRequestLimit, 80);
    assert.equal((await f.budget.updateSettings(requestCommand)).version, requestSettings.version);
    await assert.rejects(f.budget.updateSettings({ ...requestCommand, executionRequestLimit: 81 }), { message: "TASK_TOKEN_BUDGET_SETTINGS_CHANGED" });
    const legacy = await f.budget.updateSettings({ ...f.command("legacy"), expectedVersion: requestSettings.version, taskTokenLimit: 2_000_000 });
    assert.equal(legacy.executionRequestLimit, 80, "older clients preserve the saved request limit");
    const disabled = await f.budget.updateSettings({ ...f.command("requests-off"), expectedVersion: legacy.version, taskTokenLimit: null, executionRequestLimit: null });
    assert.equal(disabled.executionRequestLimit, null);
    const reopened = new TaskTokenBudgetService({ events: f.events, usage: f.usage,
      clock: { now: () => "2026-09-23T00:00:00.000Z" }, ids: { nextId: () => "unused" },
      settingsOwner: { tenantId: "local", subjectId: "human" } });
    assert.equal((await reopened.settings()).executionRequestLimit, null, "off survives a service restart");
    for (const invalid of [0, -1, 1.5, 10_001, "200"]) {
      await assert.rejects(f.budget.updateSettings({ ...f.command(`requests-bad-${invalid}`), expectedVersion: disabled.version,
        taskTokenLimit: null, executionRequestLimit: invalid }), { message: "EXECUTION_REQUEST_LIMIT_INVALID" });
    }
  });

  await assertContractCase("P10LIMITGUIDANCETOKENS-01/FR-COST-003: a large execution passes the former default and stops exactly at 10M", async () => {
    const f = fixture();
    f.spend(1_500_000);
    assert.equal((await f.budget.assertAvailable(scope)).remaining, 8_500_000,
      "an unsaved default supports work beyond the former 1M ceiling");
    f.spend(8_500_000);
    assert.deepEqual(await f.budget.status(scope), { limit: 10_000_000, granted: 0, spent: 10_000_000, remaining: 0, reached: true });
    const refused = await f.budget.assertAvailable(scope).then(() => undefined, error => error);
    assert.equal(executionFailureOf(refused)?.cause, "TASK_TOKEN_BUDGET_REACHED");
    assert.equal(executionFailureRetryable(executionFailureOf(refused)), false,
      "the higher default retains the hard stop and never authorizes automatic retries");
  });

  await assertContractCase("P10LIMITMIGRATE-01/ADR-338: earlier records' former defaults follow today's; other saved values and off stay", async () => {
    /** A settings record as an earlier Orchestra saved it. */
    const earlier = (f, payload) => f.events.append({ expectedVersion: 0, idempotencyKey: "earlier-settings", idempotencyFingerprint: "earlier-settings",
      event: { id: "earlier-event", schema: "orchestra.taskTokenBudgetSettings.event.v1", tenantId: "local",
        aggregateType: "task_token_budget_settings", aggregateId: "human", occurredAt: "2026-09-27T00:00:00.000Z",
        actor: { kind: "human", id: "human" }, correlationId: "earlier-correlation", classification: ["internal"], payload } });
    // Saved before 2026-10-02, and by the 2026-10-02 build: each save stored the defaults the form showed.
    for (const payload of [{ taskTokenLimit: 1_000_000, executionRequestLimit: 200 },
      { taskTokenLimit: 1_000_000, executionRequestLimit: 200, useDefaultExecutionRequestLimit: false }]) {
      const f = fixture(undefined, () => 900);
      await earlier(f, payload);
      const saved = await f.budget.settings();
      assert.deepEqual([saved.taskTokenLimit, saved.executionRequestLimit, saved.useDefaultExecutionRequestLimit], [DEFAULT_TASK_TOKEN_LIMIT, 900, true],
        JSON.stringify(payload));
      // Saving the shown values again keeps following both defaults.
      const resaved = await f.budget.updateSettings({ ...f.command("resave"), expectedVersion: saved.version, taskTokenLimit: saved.taskTokenLimit });
      assert.deepEqual([resaved.taskTokenLimit, resaved.executionRequestLimit, resaved.useDefaultExecutionRequestLimit], [DEFAULT_TASK_TOKEN_LIMIT, 900, true]);
    }
    // Values the person chose, and off, stay as saved; a record from before the request limit follows its default.
    for (const [payload, tokens, requests] of [[{ taskTokenLimit: 2_000_000, executionRequestLimit: 80 }, 2_000_000, 80],
      [{ taskTokenLimit: null, executionRequestLimit: null }, null, null], [{ taskTokenLimit: 1_000_000 }, DEFAULT_TASK_TOKEN_LIMIT, 900]]) {
      const f = fixture(undefined, () => 900);
      await earlier(f, payload);
      const saved = await f.budget.settings();
      assert.deepEqual([saved.taskTokenLimit, saved.executionRequestLimit], [tokens, requests], JSON.stringify(payload));
    }
    // From now on, 1,000,000 tokens or 200 requests is the person's own choice and stays, also after a restart.
    const f = fixture(undefined, () => 900);
    let saved = await f.budget.updateSettings({ ...f.command("chosen"), expectedVersion: 0, taskTokenLimit: 1_000_000, executionRequestLimit: 200 });
    assert.deepEqual([saved.taskTokenLimit, saved.executionRequestLimit], [1_000_000, 200]);
    const restarted = new TaskTokenBudgetService({ events: f.events, usage: f.usage, clock: { now: () => "2026-10-03T00:00:00.000Z" },
      ids: { nextId: () => "unused" }, settingsOwner: { tenantId: "local", subjectId: "human" }, defaultExecutionRequestLimit: () => 800 });
    const reread = await restarted.settings();
    assert.deepEqual([reread.taskTokenLimit, reread.executionRequestLimit], [1_000_000, 200]);
    // A token limit saved at today's default follows the default, so a later default reaches it.
    saved = await f.budget.updateSettings({ ...f.command("at-default"), expectedVersion: saved.version, taskTokenLimit: DEFAULT_TASK_TOKEN_LIMIT });
    const [latest] = await f.events.loadAggregate({ tenantId: "local", aggregateType: "task_token_budget_settings", aggregateId: "human", limit: 1 });
    assert.equal(latest.payload.useDefaultTaskTokenLimit, true);
    assert.equal(saved.taskTokenLimit, DEFAULT_TASK_TOKEN_LIMIT);
  });

  await assertContractCase("ADR-334/FR-COST-003: file defaults, explicit Settings and off survive restart; older clients preserve the selection", async () => {
    let fileLimit = 700;
    const f = fixture(undefined, () => fileLimit);
    assert.equal((await f.budget.settings()).executionRequestLimit, 700);
    let settings = await f.budget.updateSettings({ ...f.command("explicit"), expectedVersion: 0,
      taskTokenLimit: 2_000_000, executionRequestLimit: 200 });
    assert.equal(settings.useDefaultExecutionRequestLimit, false);
    fileLimit = 900;
    assert.equal((await f.budget.settings()).executionRequestLimit, 200, "a saved older value keeps priority over the new file/default");
    settings = await f.budget.updateSettings({ ...f.command("off"), expectedVersion: settings.version,
      taskTokenLimit: 2_000_000, executionRequestLimit: null });
    const reopened = new TaskTokenBudgetService({ events: f.events, usage: f.usage,
      clock: { now: () => "2026-10-02T00:00:00.000Z" }, ids: { nextId: () => "reopened" },
      settingsOwner: { tenantId: "local", subjectId: "human" }, defaultExecutionRequestLimit: () => 800 });
    assert.equal((await reopened.settings()).executionRequestLimit, null, "a restart preserves explicit off");
    const selectDefault = { ...f.command("file"), expectedVersion: settings.version, taskTokenLimit: 2_000_000,
      useDefaultExecutionRequestLimit: true };
    settings = await f.budget.updateSettings(selectDefault);
    assert.equal(settings.executionRequestLimit, 900);
    assert.equal((await reopened.settings()).executionRequestLimit, 800, "file mode resolves the admitted value at the new startup");
    assert.equal((await f.budget.updateSettings(selectDefault)).version, settings.version);
    await assert.rejects(f.budget.updateSettings({ ...selectDefault, useDefaultExecutionRequestLimit: false }),
      { message: "TASK_TOKEN_BUDGET_SETTINGS_CHANGED" });
    settings = await f.budget.updateSettings({ ...f.command("old-client"), expectedVersion: settings.version, taskTokenLimit: 3_000_000 });
    assert.equal(settings.useDefaultExecutionRequestLimit, true);
    assert.equal(settings.taskTokenLimit, 3_000_000);
    for (const update of [{ useDefaultExecutionRequestLimit: "true" }, { useDefaultExecutionRequestLimit: true, executionRequestLimit: 500 }]) {
      await assert.rejects(f.budget.updateSettings({ ...f.command(`bad-source-${JSON.stringify(update)}`), expectedVersion: settings.version,
        taskTokenLimit: 3_000_000, ...update }), { message: "EXECUTION_REQUEST_LIMIT_SOURCE_INVALID" });
    }
    settings = await f.budget.updateSettings({ ...f.command("new-explicit"), expectedVersion: settings.version,
      taskTokenLimit: 3_000_000, executionRequestLimit: 500 });
    assert.equal(settings.useDefaultExecutionRequestLimit, false);
    assert.equal(settings.executionRequestLimit, 500);
    assert.equal(settings.taskTokenLimit, 3_000_000, "the request choice leaves the token choice intact");
  });

  await assertContractCase("ADR-256: a turn guard trips once the in-turn spend reaches the remaining budget", async () => {
    const f = fixture();
    f.spend(DEFAULT_TASK_TOKEN_LIMIT - 10_000);
    const guard = await f.budget.turnGuard(scope);
    assert.equal(guard.remainingAtStart, 10_000);
    assert.equal(guard.add({ inputTokens: 4_000, outputTokens: 1_000, cacheReadTokens: 10_000 }), false);
    assert.equal(guard.add({ inputTokens: 4_000, outputTokens: 0, cacheReadTokens: 0 }), true);
  });

  await assertContractCase("ADR-308: an explicit assignment retry starts a fresh budget while Task totals retain prior spend", async () => {
    let assignedAt = "2026-09-23T00:00:00.000Z";
    const f = fixture(async () => assignedAt);
    f.spend(DEFAULT_TASK_TOKEN_LIMIT + 50_000);
    assert.equal((await f.budget.status(scope)).reached, true);
    assignedAt = "2026-09-23T00:01:00.000Z";
    assert.deepEqual(await f.budget.status(scope), { limit: 10_000_000, granted: 0, spent: 0, remaining: 10_000_000, reached: false });
    await f.budget.assertAvailable(scope);
    f.spend(400_000, { measuredAt: "2026-09-23T00:01:01.000Z", attemptId: "attempt-2" });
    assert.equal((await f.budget.status(scope)).remaining, 9_600_000);
    assert.equal((await f.usage.readTask(scope)).length, 2, "both executions remain in durable usage history");
  });

  await assertContractCase("ADR-304: cached input crosses one million raw tokens but pauses only at the saved weighted Task limit", async () => {
    const f = fixture();
    await f.budget.updateSettings({ ...f.command("saved-token-ceiling"), expectedVersion: 0, taskTokenLimit: 1_000_000 });
    f.spend(0, { cacheReadTokens: 9_000_000 });
    assert.equal((await f.budget.assertAvailable(scope)).remaining, 100_000);
    const guard = await f.budget.turnGuard(scope);
    assert.equal(guard.add({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 999_990 }), false);
    assert.equal(guard.add({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 10 }), true);
    f.spend(0, { cacheReadTokens: 1_000_000 });
    assert.equal((await f.budget.status(scope)).spent, 1_000_000);
    await assert.rejects(f.budget.assertAvailable(scope));
  });
}

/** Verify every automatic entry into a Task turn passes the budget. */
export async function verifyExecutorGate() {
  await assertContractCase("ADR-308: automatic turns refuse an exhausted execution, but explicit retry preflight is admitted", async () => {
    const f = fixture();
    const calls = [];
    class Executor {
      #owner = "executor";
      async assign() { return { agentId: this.#owner }; }
      async execute(input) { calls.push(["execute", input.workItemId]); return {}; }
      async continue(input) { calls.push(["continue", input.workItemId]); return {}; }
      async recover(input) { calls.push(["recover", input.workItem.id]); return undefined; }
      async prepareRetry(input) { calls.push(["prepareRetry", input.workItem.id]); }
    }
    const gated = withTaskTokenBudget(new Executor(), f.budget, "local");
    assert.deepEqual(await gated.assign(), { agentId: "executor" }, "other members forward bound to the executor");
    const workItem = { id: scope.taskId };
    await gated.execute({ projectId: scope.projectId, workItemId: scope.taskId });
    f.spend(DEFAULT_TASK_TOKEN_LIMIT);
    for (const run of [
      () => gated.execute({ projectId: scope.projectId, workItemId: scope.taskId }),
      () => gated.continue({ projectId: scope.projectId, workItemId: scope.taskId }),
      () => gated.recover({ projectId: scope.projectId, workItem }),
    ]) {
      const error = await run().then(() => undefined, (caught) => caught);
      assert.equal(executionFailureOf(error)?.cause, "TASK_TOKEN_BUDGET_REACHED");
    }
    assert.deepEqual(calls, [["execute", scope.taskId]], "nothing past the budget reaches automatic execution");
    await gated.prepareRetry({ projectId: scope.projectId, workItem, executionStarted: true });
    assert.deepEqual(calls.at(-1), ["prepareRetry", scope.taskId]);
    await f.budget.grant(scope, { ...f.command("grant"), tokens: 100_000 });
    await gated.prepareRetry({ projectId: scope.projectId, workItem, executionStarted: true });
    assert.deepEqual(calls.at(-1), ["prepareRetry", scope.taskId]);
  });
}

/** Verify human-only routes and the Continue hand-off. */
export async function verifyRoutes() {
  await assertContractCase("ADR-256: settings and Continue are local-human only and validated", async (t) => {
    const f = fixture();
    const continued = [];
    const server = await buildHttpServer({
      authenticator: { authenticate: async (request) => ({ status: "authenticated", subject: {
        tenantId: "local", subjectId: request.authorizationHeader ? "agent" : "human", method: request.authorizationHeader ? "agentAttempt" : "localSession",
      } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) {
        registerTaskTokenBudgetRoutes(instance, {
          budget: f.budget, projectBudget: f.projectBudget,
          async taskExecution(projectId, taskId) {
            return { projectId, taskId, partial: false, helpers: [] };
          },
          async continueTask(input) {
            continued.push(input);
            await f.budget.grant({ tenantId: "local", projectId: input.projectId, taskId: input.workItemId },
              { subjectId: input.subjectId, correlationId: input.correlationId, idempotencyKey: input.idempotencyKey, tokens: input.tokens });
            return { resume: "resumed", workItemVersion: 7 };
          },
          async taskUsage(target) {
            return buildTaskUsage({ projectId: target.projectId, taskId: target.taskId, records: await f.usage.readTask(target),
              budget: await f.budget.status(target), now: "2026-09-23T00:01:00.000Z" });
          },
          authorize: (subject, projectId) => subject.subjectId === "human" && (projectId === undefined || projectId === scope.projectId),
        });
      },
    });
    t.after(() => server.close());
    const url = "/projects/project-1/budget";
    const edit = { tokenLimit: 5_000, costLimitCents: 600, reset: false, expectedVersion: 0, idempotencyKey: "budget-edit" };
    const saveBudget = (payload = edit, headers = { "idempotency-key": edit.idempotencyKey }) =>
      server.inject({ method: "PUT", url, payload, headers });
    assert.equal((await server.inject({ method: "GET", url })).json().version, 0);
    assert.equal((await server.inject({ method: "GET", url: "/projects/other/budget" })).statusCode, 404);
    assert.ok([403, 404].includes((await saveBudget(edit, { authorization: "Bearer agent", "idempotency-key": edit.idempotencyKey })).statusCode));
    assert.equal((await saveBudget(edit, { "idempotency-key": "unrelated" })).statusCode, 400);
    assert.equal((await saveBudget({ ...edit, costLimitCents: 1.5 })).statusCode, 400);
    assert.equal((await saveBudget({ ...edit, tokens: 0 })).statusCode, 400);
    assert.equal((await saveBudget()).json().version, 1);
    assert.equal((await saveBudget()).json().version, 1);
    assert.equal((await server.inject({ method: "GET", url })).json().projectId, scope.projectId);
    const settings = await server.inject({ method: "GET", url: "/settings/token-budget" });
    assert.equal(settings.statusCode, 200, settings.body);
    assert.equal(settings.json().taskTokenLimit, 10_000_000);
    assert.equal(settings.json().defaultTaskTokenLimit, 10_000_000);
    assert.equal(parseTaskTokenBudgetSettings(settings.json()).executionRequestLimit, 500);
    assert.equal(parseTaskTokenBudgetSettings(settings.json()).useDefaultExecutionRequestLimit, true);
    const legacyView = { ...settings.json() }; delete legacyView.useDefaultExecutionRequestLimit;
    assert.equal(parseTaskTokenBudgetSettings(legacyView).executionRequestLimit, 500, "the source field stays additive");
    assert.throws(() => parseTaskTokenBudgetSettings({ ...settings.json(), useDefaultExecutionRequestLimit: "true" }));
    assert.equal(parseTaskTokenBudgetSettings(settings.json()).cacheReadWeight, 0.1);
    // Agent credentials are refused before or at the route; either way nothing is disclosed.
    assert.ok([403, 404].includes((await server.inject({ method: "GET", url: "/settings/token-budget", headers: { authorization: "Bearer agent" } })).statusCode));
    const put = (payload, key = payload.idempotencyKey) => server.inject({ method: "PUT", url: "/settings/token-budget",
      headers: key === undefined ? {} : { "idempotency-key": key }, payload });
    const saved = await put({ expectedVersion: 0, idempotencyKey: "limit-1", taskTokenLimit: 2_000_000, executionRequestLimit: 75 });
    assert.equal(saved.json().taskTokenLimit, 2_000_000);
    assert.equal(saved.json().executionRequestLimit, 75);
    assert.equal(saved.json().useDefaultExecutionRequestLimit, false);
    assert.equal((await put({ expectedVersion: 1, idempotencyKey: "bad-source", taskTokenLimit: 2_000_000,
      useDefaultExecutionRequestLimit: "true" })).statusCode, 400);
    assert.equal((await put({ expectedVersion: 1, idempotencyKey: "conflicting-source", taskTokenLimit: 2_000_000,
      useDefaultExecutionRequestLimit: true, executionRequestLimit: 500 })).statusCode, 400);
    assert.equal((await put({ expectedVersion: 1, idempotencyKey: "bad-requests", taskTokenLimit: 2_000_000, executionRequestLimit: 0 })).statusCode, 400);
    const agentSettings = await server.inject({ method: "PUT", url: "/settings/token-budget",
      headers: { authorization: "Bearer agent", "idempotency-key": "agent-settings" },
      payload: { expectedVersion: 1, idempotencyKey: "agent-settings", taskTokenLimit: null, executionRequestLimit: null } });
    assert.ok([403, 404].includes(agentSettings.statusCode));
    assert.equal((await f.budget.settings()).executionRequestLimit, 75);
    assert.equal((await put({ expectedVersion: 0, idempotencyKey: "limit-2", taskTokenLimit: 1 })).statusCode, 400);
    assert.equal((await put({ expectedVersion: 1, idempotencyKey: "limit-3", taskTokenLimit: 3_000_000 }, "other")).statusCode, 400);
    assert.equal((await put({ expectedVersion: 0, idempotencyKey: "limit-4", taskTokenLimit: 3_000_000 })).statusCode, 409);
    assert.equal((await put({ expectedVersion: 1, idempotencyKey: "limit-5", taskTokenLimit: 3_000_000, extra: true })).statusCode, 400);
    const restored = await put({ expectedVersion: 1, idempotencyKey: "use-file", taskTokenLimit: 2_000_000, useDefaultExecutionRequestLimit: true });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(parseTaskTokenBudgetSettings(restored.json()).executionRequestLimit, 500);
    assert.equal(restored.json().useDefaultExecutionRequestLimit, true);

    const task = `/projects/${scope.projectId}/tasks/${scope.taskId}/token-budget`;
    f.spend(2_000_000);
    const usage = await server.inject({ method: "GET", url: `/projects/${scope.projectId}/tasks/${scope.taskId}/usage` });
    assert.equal(parseTaskUsage(usage.json()).budget.reached, true);
    assert.equal((await server.inject({ method: "GET", url: `/projects/other/tasks/${scope.taskId}/usage` })).statusCode, 404);
    const execution = `/projects/${scope.projectId}/tasks/${scope.taskId}/execution`;
    const measured = await server.inject({ method: "GET", url: execution });
    assert.equal(measured.statusCode, 200, measured.body);
    assert.deepEqual(parseTaskExecution(measured.json(), scope.projectId, scope.taskId).helpers, []);
    assert.equal((await server.inject({ method: "GET", url: execution, headers: { authorization: "Bearer agent" } })).statusCode, 404);
    assert.equal((await server.inject({ method: "GET", url: execution + "?projectId=other" })).statusCode, 400);
    assert.equal((await server.inject({ method: "GET", url: "/projects/other/tasks/task-1/execution" })).statusCode, 404);
    const agentContinue = await server.inject({ method: "POST", url: `${task}/continue`,
      headers: { authorization: "Bearer agent", "idempotency-key": "c1" }, payload: { idempotencyKey: "c1", tokens: 500_000 } });
    assert.ok([403, 404].includes(agentContinue.statusCode), "an agent credential never continues a Task");
    const human = await server.inject({ method: "POST", url: `${task}/continue`, headers: { "idempotency-key": "c1" }, payload: { idempotencyKey: "c1", tokens: 500_000 } });
    assert.equal(human.statusCode, 200, human.body);
    const resumed = parseTaskUsage(human.json());
    assert.equal(resumed.resume, "resumed");
    assert.equal(resumed.workItemVersion, 7);
    assert.equal(resumed.budget.remaining, 500_000);
    assert.equal(continued.length, 1);
  });
}

/** Verify a human budget Continue restarts the Manager's same-owner retry allowance. */
export async function verifyRetryAccounting() {
  await assertContractCase("ADR-256: a human Continue is not a Manager retry", () => {
    const owner = { kind: "agent", id: "worker" };
    const assignment = (generation, responsibilityAssignmentId, active = false) => ({ generation, owner, responsibilityAssignmentId,
      assignedAt: `2026-09-23T00:00:0${generation}.000Z`, active });
    const plain = (generation, active) => assignment(generation, "responsibility:task-1:worker", active);
    const state = (assignments) => ({ assignments, submissions: [] });
    assert.equal(managerTaskRetriesWithoutSubmission(state([plain(1), plain(2), plain(3, true)])), 2);
    const continuedId = taskTokenBudgetContinueAssignmentId("task-1", "worker", "human-token-budget:1");
    assert.equal(managerTaskRetriesWithoutSubmission(state([plain(1), plain(2), assignment(3, continuedId, true)])), 0);
    assert.equal(managerTaskRetriesWithoutSubmission(state([plain(1), plain(2), assignment(3, continuedId), plain(4, true)])), 1);
  });
}

/** Verify the per-turn and per-Task usage view. */
export async function verifyTaskUsageView() {
  await assertContractCase("ADR-256: a Task's usage groups increments by turn and totals every attempt", () => {
    const record = (id, attemptId, turnId, measuredAt, counts) => ({ id, tenantId: "local", projectId: "p", taskId: "t", attemptId, turnId,
      provider: "codex", model: "gpt", measuredAt, inputTokens: null, outputTokens: null, cacheReadTokens: null,
      costUsd: null, costProvenance: "unknown", ...counts });
    const view = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "2026-09-23T01:00:00.000Z",
      budget: { limit: 1_000_000, granted: 0, spent: 1_620, remaining: 998_380, reached: false },
      records: [
        record("r3", "a2", "turn-3", "2026-09-23T00:00:03.000Z", { inputTokens: 500, outputTokens: 20 }),
        record("r1", "a1", "turn-1", "2026-09-23T00:00:01.000Z", { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1_000, reasoningTokens: 10,
          costUsd: "0.010000", costProvenance: "providerReported" }),
        record("r2", "a1", "turn-1", "2026-09-23T00:00:02.000Z", { inputTokens: 200, outputTokens: 50, cacheWriteTokens: 600,
          costUsd: "0.020000", costProvenance: "estimated" }),
        record("r0", "a0", undefined, "2026-09-23T00:00:00.000Z", { inputTokens: 1 }),
      ] }));
    // ADR-347: the Task's spend is the known costs, labeled incomplete while any turn has none.
    assert.deepEqual(view.cost, { costUsd: "0.030000", costProvenance: "unknown" });
    const priced = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n", budget: { limit: null, granted: 0, spent: 0, remaining: null, reached: false },
      records: [record("e1", "a", "turn-1", "2026-09-23T00:00:00.000Z", { inputTokens: 10, costUsd: "0.500000", costProvenance: "estimated" })] }));
    assert.deepEqual(priced.cost, { costUsd: "0.500000", costProvenance: "estimated" });
    const unmeasured = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n", records: [],
      budget: { limit: null, granted: 0, spent: 0, remaining: null, reached: false } }));
    assert.equal("cost" in unmeasured, false, "no spend figure before the first measurement");
    assert.deepEqual(view.turns.map(turn => [turn.attemptId, turn.turnId, turn.usage.measurements]),
      [["a0", null, 1], ["a1", "turn-1", 2], ["a2", "turn-3", 1]], "records without a turn group by attempt, in measured order");
    assert.deepEqual(view.turns[1].usage, { inputTokens: 300, outputTokens: 100, cacheReadTokens: 1_000, cacheWriteTokens: 600,
      reasoningTokens: 10, weightedTokens: 1_100, measurements: 2 });
    assert.equal(view.turns[1].firstMeasuredAt, "2026-09-23T00:00:01.000Z");
    assert.equal(view.turns[1].lastMeasuredAt, "2026-09-23T00:00:02.000Z");
    assert.deepEqual(view.totals, { inputTokens: 801, outputTokens: 120, cacheReadTokens: 1_000, cacheWriteTokens: 600,
      reasoningTokens: 10, weightedTokens: 1_621, measurements: 4 });
    assert.equal(view.turnsTruncated, false);

    const many = Array.from({ length: TASK_USAGE_TURN_LIMIT + 2 }, (_, index) =>
      record(`m${index}`, "a", `turn-${index}`, `2026-09-23T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`, { inputTokens: 1 }));
    const bounded = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n", records: many,
      budget: { limit: null, granted: 0, spent: many.length, remaining: null, reached: false } }));
    assert.equal(bounded.turns.length, TASK_USAGE_TURN_LIMIT);
    assert.equal(bounded.turnsTruncated, true);
    assert.equal(bounded.turns.at(-1).turnId, `turn-${TASK_USAGE_TURN_LIMIT + 1}`, "the newest turns are kept");
    assert.equal(bounded.totals.inputTokens, many.length, "older turns stay in the totals");
  });
}

/** Verify the per-Task attempt ledger. */
export async function verifyAttemptLedger() {
  await assertContractCase("FR-RUNTIME-008: continuing after sign-in preserves the receipt and distinguishes retries and handovers", () => {
    const assignment = (generation, id, marker = "responsibility:t:worker") => ({
      generation, owner: { kind: "agent", id }, responsibilityAssignmentId: marker, active: generation === 6,
      assignedAt: `2026-09-23T00:0${generation}:00.000Z`,
    });
    const failed = { attempt: 1, maximumAttempts: 3, executionStarted: true, status: "failed" };
    const view = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n", records: [],
      budget: { limit: null, granted: 0, spent: 0, remaining: null, reached: false },
      assignments: [assignment(1, "worker"), assignment(2, "worker"), assignment(3, "worker"),
        assignment(4, "worker", "responsibility:sign-in:human-provider-retry:resume"), assignment(5, "worker"), assignment(6, "other")],
      starts: new Map([
        [1, { ...failed, failure: { version: 1, cause: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED", stage: "execution",
          effect: "uncertain", recovery: "none", identity: { taskId: "t" } } }],
        [2, { ...failed, reasonCode: "PROJECT_RUNTIME_NOT_AUTHENTICATED", executionStarted: false }],
        [4, { ...failed, reasonCode: "PERSISTENT_TURN_TIMEOUT" }],
        [5, { ...failed, reasonCode: "AUTHENTICATION_REQUIRED" }],
      ]) }));
    assert.deepEqual(view.attempts.map(row => row.trigger), ["dispatch", "humanContinue", "humanContinue", "humanContinue", "retry", "handover"]);
    assert.equal(view.attempts[0].start.reasonCode, "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED");
    assert.equal(view.attempts[0].start.retryable, false);
    assert.equal(view.attempts[2].start, null, "the continuation marker works without a prior start record");
  });
  await assertContractCase("FR-RUNTIME-008: the ledger keeps an oversized request distinct from authentication and token limits", () => {
    const cause = "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE";
    const view = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n", records: [],
      budget: { limit: null, granted: 0, spent: 0, remaining: null, reached: false },
      assignments: [1, 2].map(generation => ({ generation, owner: { kind: "agent", id: "worker" }, active: generation === 2,
        responsibilityAssignmentId: "responsibility:t:worker", assignedAt: `2026-09-23T00:0${generation}:00.000Z` })),
      starts: new Map([[1, { attempt: 1, maximumAttempts: 3, executionStarted: true, status: "failed", reasonCode: "OTHER",
        failure: { version: 1, cause, stage: "execution", effect: "uncertain", recovery: "none", identity: { taskId: "t" } } }]]) }));
    assert.equal(view.attempts[0].start.reasonCode, cause);
    assert.equal(view.attempts[0].start.retryable, false);
    assert.equal(view.attempts[1].trigger, "retry", "the Manager may retry a Task after size recovery without asserting a human sign-in");
  });
  await assertContractCase("ADR-257: the attempt ledger names how each generation began, its start record and its tokens", () => {
    const agent = (id) => ({ kind: "agent", id });
    const assignments = [
      { generation: 1, owner: agent("worker"), responsibilityAssignmentId: "responsibility:t:worker", assignedAt: "2026-09-23T00:00:00.000Z", active: false },
      { generation: 2, owner: agent("worker"), responsibilityAssignmentId: "responsibility:t:worker", assignedAt: "2026-09-23T00:10:00.000Z", active: false },
      { generation: 3, owner: agent("worker"), responsibilityAssignmentId: taskTokenBudgetContinueAssignmentId("t", "worker", "human-token-budget:1"),
        assignedAt: "2026-09-23T00:20:00.000Z", active: false },
      { generation: 4, owner: agent("reviewer"), responsibilityAssignmentId: "responsibility:t:reviewer", assignedAt: "2026-09-23T00:30:00.000Z", active: true },
    ];
    const starts = new Map([
      [1, { attempt: 1, maximumAttempts: 3, executionStarted: true, status: "completed" }],
      [2, { attempt: 3, maximumAttempts: 3, executionStarted: false, status: "failed", reasonCode: "TASK_TOKEN_BUDGET_REACHED",
        failure: { version: 1, cause: "TASK_TOKEN_BUDGET_REACHED", stage: "admission", effect: "notStarted", recovery: "none", identity: { taskId: "t" } } }],
      [4, { attempt: 1, maximumAttempts: 3, executionStarted: false, status: "pending", reasonCode: "not a code" }],
    ]);
    const record = (id, measuredAt, inputTokens) => ({ id, tenantId: "local", projectId: "p", taskId: "t", attemptId: `a-${id}`, turnId: id,
      provider: "claude", model: "m", measuredAt, inputTokens, outputTokens: 0, cacheReadTokens: 0 });
    const view = parseTaskUsage(buildTaskUsage({ projectId: "p", taskId: "t", now: "n",
      budget: { limit: 1_000_000, granted: 0, spent: 0, remaining: 1_000_000, reached: false },
      records: [record("r1", "2026-09-23T00:05:00.000Z", 100), record("r2", "2026-09-23T00:25:00.000Z", 40), record("r3", "2026-09-23T00:25:30.000Z", 2)],
      assignments: [...assignments].reverse(), starts, retries: { usedWithoutSubmission: 0, limit: 2 } }));
    assert.deepEqual(view.attempts.map(({ generation, ownerId, trigger, active }) => [generation, ownerId, trigger, active]), [
      [1, "worker", "dispatch", false], [2, "worker", "retry", false], [3, "worker", "humanContinue", false], [4, "reviewer", "handover", true],
    ]);
    assert.deepEqual(view.attempts[0].start, { status: "completed", startAttempts: 1, maximumStartAttempts: 3, executionStarted: true });
    assert.deepEqual(view.attempts[1].start, { status: "failed", startAttempts: 3, maximumStartAttempts: 3, executionStarted: false,
      reasonCode: "TASK_TOKEN_BUDGET_REACHED", retryable: false });
    assert.equal(view.attempts[2].start, null);
    assert.equal(view.attempts[3].start.reasonCode, undefined, "only bounded symbolic reason codes are shown");
    assert.deepEqual(view.attempts.map(({ usage }) => usage.inputTokens), [100, 0, 42, 0], "tokens belong to the generation in force when measured");
    assert.deepEqual(view.retries, { usedWithoutSubmission: 0, limit: 2 });
  });
}

/** Run every budget contract. */
export async function verifyContract() {
  await assertContractCase("FR-COST-003: measured coverage excludes gaps and counts overlap once, even across helpers", async () => {
    const { projectId, taskId } = scope;
    const record = (code, end, fields) => ({ code, observedAt: new Date(end).toISOString(),
      fields: { projectId, workItemId: taskId, outcome: "succeeded", ...fields } });
    const helper = { operationId: "worker", runId: "helper:1", stage: "investigate", prompt: "never expose me" };
    const turn = record("ACP_TURN_TIMING", 10000, { diagnosticId: "d", durationMs: 8000,
      counters: { outputMs: 500, reasoningMs: 1000, toolWaitMs: 5000, permissionWaitMs: 500, quietMs: 1000 } });
    turn.diagnosticId = "d";
    const reader = records => ({ query: async query => {
      assert.equal(query.projectId, projectId);
      assert.equal(query.workItemId, taskId);
      assert.equal(query.limit, 500);
      return { status: "ok", scanned: records.length, records, truncatedScan: false };
    } });
    const result = await readTaskExecution(reader([
      record("TASK_WORKSPACE_PREPARATION_STAGE", 1000, { durationMs: 1000 }),
      record("TASK_WORKSPACE_PREPARATION_STAGE", 950, { durationMs: 300 }),
      record("TASK_WORKSPACE_PREPARATION_STAGE", 1000, { durationMs: 1000, projectId: "other" }),
      record("TASK_HELPER_TURN", 3000, { ...helper, outcome: "started" }),
      record("TASK_HELPER_TURN", 8000, { ...helper, durationMs: 5000 }),
      record("TASK_HELPER_TURN", 8000, { ...helper, durationMs: 5000 }), // repeated terminal helper receipt
      record("TASK_HELPER_TURN", 7000, { ...helper, runId: "helper:2", outcome: "started" }),
      record("TASK_HELPER_TURN", 9000, { ...helper, runId: "wrong", workItemId: "other", durationMs: 4000 }),
      turn, turn,
    ]), projectId, taskId);
    assert.deepEqual(parseTaskExecution(result, projectId, taskId), {
      projectId, taskId, observedMs: 9000, preparationMs: 1000, agentMs: 13000, overlapMs: 5000, partial: false,
      turns: { count: 1, modelMs: 1500, outputMs: 500, reasoningMs: 1000, toolWaitMs: 5000, permissionWaitMs: 500, quietMs: 1000 },
      helpers: [{ profileId: "worker", mode: "investigate", durationMs: 5000, outcome: "succeeded" },
        { profileId: "worker", mode: "investigate", outcome: "started" }],
    });
    const stalled = record("ACP_TURN_TIMING", 20000, { durationMs: 8000, outcome: "failed", reasonCode: "MODEL_IDLE_TIMEOUT",
      counters: { ...turn.fields.counters, providerWaitMs: 700 } });
    const summary = parseTaskExecution(await readTaskExecution(reader([turn, stalled]), projectId, taskId), projectId, taskId);
    assert.deepEqual(summary.turns.timeouts, { model: 1, tool: 0, compaction: 0 });
    assert.equal(summary.turns.quietMs, 2000);
    assert.equal(summary.turns.providerWaitMs, 700);
    assert.equal(summary.turns.measuredProviderTurns, 1);
    const direct = record("ACP_TURN_TIMING", 14000, { durationMs: 8000, counters: { ...turn.fields.counters, firstActivityMs: 0 } });
    const mixed = parseTaskExecution(await readTaskExecution(reader([direct, stalled]), projectId, taskId), projectId, taskId);
    assert.equal(mixed.observedMs, 14000, "overlap must not inflate wall time");
    assert.equal(mixed.turns.firstActivityTurns, 1);
    assert.equal(mixed.turns.firstActivityMs, 0, "zero latency differs from an absent sample");
    for (const invalid of [{ firstActivityMs: 1400 }, { firstActivityTurns: 2 }, { measuredProviderTurns: 3 }]) {
      assert.throws(() => parseTaskExecution({ ...mixed, turns: { ...mixed.turns, ...invalid } }, projectId, taskId), /TASK_EXECUTION_INVALID/);
    }
    stalled.fields.counters.providerWaitMs = 1001;
    const invalid = await readTaskExecution(reader([stalled]), projectId, taskId);
    assert.equal(invalid.partial, true);
    assert.equal(invalid.turns.providerWaitMs, undefined);
    assert.throws(() => parseTaskExecution(result, "foreign", taskId), /TASK_EXECUTION_INVALID/);
    assert.throws(() => parseTaskExecution({ ...result, prompt: "untrusted" }, projectId, taskId), /TASK_EXECUTION_INVALID/);
    const empty = await readTaskExecution(reader([record("ACP_TURN_TIMING", 700, { durationMs: 100, counters: {} })]), projectId, taskId);
    assert.deepEqual(empty, { projectId, taskId, helpers: [], partial: true });
  });
  await assertContractCase("FR-COST-003: profile exact turns, keep interrupted calls and distinguish missing groups from zero activity", async () => {
    const { projectId, taskId } = scope;
    const record = (code, runtimeTurnId, stage, counters, end = 1000) => ({
      code, observedAt: new Date(end).toISOString(),
      fields: { projectId, workItemId: taskId, runtimeTurnId, stage, counters, durationMs: 1000, outcome: "succeeded" },
    });
    const read = async records => parseTaskExecution(await readTaskExecution({ query: async () =>
      ({ status: "ok", records, scanned: records.length, truncatedScan: false }) }, projectId, taskId), projectId, taskId);
    const turn = (id, end, tools = 3, toolWaitMs = 650) => record("ACP_TURN_TIMING", id, "turnTiming", {
      outputMs: 0, reasoningMs: 0, toolWaitMs, quietMs: 1000 - toolWaitMs, permissionWaitMs: 0, tools }, end);
    const activity = { toolOpenMs: 650, foregroundMs: 350, backgroundMs: 200, unresolvedMs: 100,
      parallelMs: 500, unfinished: 1, oldestOpenMs: 300, peakTools: 3, backgroundCalls: 2, trackedCalls: 3 };
    const profile = (id, edits = {}) => record("ACP_TOOL_TIMING", id, "toolTiming", { ...activity, ...edits });
    const calls = { calls: 2, activeMs: 1100, longestMs: 600, failed: 1, unfinished: 1, backgroundCalls: 2 };
    const group = (id, name = "shell", edits = {}) => record("ACP_TOOL_GROUP", id, name, { ...calls, ...edits });
    const remaining = id => group(id, "browser", { calls: 1, activeMs: 100, longestMs: 100, failed: 0, unfinished: 0, backgroundCalls: 0 });
    // Interleaving turns with identical durations must never attach a group to the wrong turn.
    const rows = [group("a"), profile("b", { peakTools: 2, oldestOpenMs: 490 }), remaining("b"), turn("a", 1000),
      group("b", "shell", { longestMs: 700 }), remaining("a"), profile("a"), turn("b", 1700)];
    const result = await read(rows);
    assert.equal(result.partial, false);
    assert.equal(result.agentMs, 2000);
    assert.equal(result.observedMs, 1700);
    assert.equal(result.overlapMs, 300);
    const expected = { profiledTurns: 2, toolOpenMs: 1300, foregroundMs: 700, backgroundMs: 400, unresolvedMs: 200,
      parallelMs: 1000, unfinished: 2, oldestOpenMs: 490, peakTools: 3, backgroundCalls: 4, trackedCalls: 6,
      groups: [{ name: "shell", calls: 4, activeMs: 2200, longestMs: 700, failed: 2, unfinished: 2, backgroundCalls: 4 },
        { name: "browser", calls: 2, activeMs: 200, longestMs: 100, failed: 0, unfinished: 0, backgroundCalls: 0 }] };
    assert.deepEqual(result.turns.toolActivity, expected);
    const mixed = await read([...rows, turn(undefined, 3000)]);
    assert.equal(mixed.partial, true);
    assert.equal(mixed.turns.count, 3);
    assert.deepEqual(mixed.turns.toolActivity, expected);
    assert.equal((await read([turn(undefined, 1000)])).turns.toolActivity, undefined);
    const empty = Object.fromEntries(Object.keys(activity).map(key => [key, 0]));
    const zero = await read([turn("zero", 1000, 0, 0), profile("zero", empty)]);
    assert.deepEqual(zero.turns.toolActivity, { ...empty, profiledTurns: 1, groups: [] });
    assert.equal(zero.partial, false);
    const truncated = await read([turn("a", 1000), profile("a"), remaining("a"), group("a", "untrusted"), group("b")]);
    assert.equal(truncated.partial, true);
    assert.deepEqual(truncated.turns.toolActivity.groups.map(row => row.name), ["browser"]);
    assert.doesNotMatch(JSON.stringify(truncated), /untrusted|runtimeTurnId/u);
    const duplicate = await read([...rows, group("a"), turn("a", 1000)]);
    assert.equal(duplicate.partial, true);
    assert.equal(duplicate.agentMs, 2000);
    assert.deepEqual(duplicate.turns.toolActivity, expected);
    for (const invalid of [profile("foreign"), profile("a", { foregroundMs: 1 }), profile("a", { parallelMs: 651 }),
      profile("a", { unfinished: 4 }), profile("a", { oldestOpenMs: 1001 }), profile("a", { backgroundMs: "200" })]) {
      const rejected = await read([turn("a", 1000), invalid]);
      assert.equal(rejected.partial, true);
      assert.equal(rejected.turns.toolActivity, undefined);
      assert.equal(rejected.turns.toolWaitMs, 650);
    }
    for (const change of [{ profiledTurns: 3 }, { toolOpenMs: 1301 }, { parallelMs: 1301 },
      { groups: [...expected.groups, expected.groups[0]] }, { groups: [{ ...expected.groups[0], name: "secret" }] }]) {
      assert.throws(() => parseTaskExecution({ ...result, turns: { ...result.turns,
        toolActivity: { ...expected, ...change } } }, projectId, taskId), /TASK_EXECUTION_INVALID/u);
    }
    assert.throws(() => parseTaskExecution({ ...result, overlapMs: 2001 }, projectId, taskId), /TASK_EXECUTION_INVALID/u);
  });
  await verifyBudgetService();
  await verifyExecutorGate();
  await verifyRoutes();
  await verifyRetryAccounting();
  await verifyTaskUsageView();
  await verifyAttemptLedger();
}
