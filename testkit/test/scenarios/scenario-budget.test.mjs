/** Enforce explicit bounded scenario registration, exactly-once helper ownership, and assertion deadline/cleanup semantics. */

import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { FakeClock } from "../../src/index.mjs";
import { assertContractCase, runContractModule } from "../../scenarios/contract-case.mjs";
import { DEFAULT_SCENARIO_LIMIT, serviceScenarios, schemaScenarios, fakeScenarios, scenarioFor } from "../../scenarios/catalog.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Enumerate files under the selected source/test directories for scenario ownership checks. */
function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/** Require a nonempty default suite no larger than the shared scenario limit. */
function withinBudget(count) {
  assert.ok(count > 0 && count <= DEFAULT_SCENARIO_LIMIT, `Default suite contains ${count} scenarios; limit is ${DEFAULT_SCENARIO_LIMIT}`);
}

/** Remove only the exact timer-mock import so helpers cannot hide test registration through other node:test imports. */
function withoutTimerMockImport(source) {
  // Node's mock export provides deterministic timers; it cannot register a test.
  // Keep rejecting default, namespace, aliased or mixed test-runner imports.
  return source.replace(/^import \{ mock \} from ["']node:test["'];\r?$/gmu, "");
}

test("P10TEST-01/NFR-MNT-001/REQ-111: scenario budget, complete case ownership and failure propagation", async () => {
  const roots = ["service/src", "app/src", "schemas/test", "testkit/test"];
  const allFiles = roots.flatMap((path) => filesUnder(join(root, path)));
  const scenarioFiles = allFiles.filter((path) => /\.test\.(?:mjs|ts|tsx)$/u.test(path));
  withinBudget(scenarioFiles.length);
  assert.throws(() => withinBudget(101), /limit is 100/u);
  assert.throws(() => withinBudget(0), /contains 0/u);
  assert.equal(withoutTimerMockImport('import { mock } from "node:test";'), "");
  for (const unsafe of ['import test from "node:test";', 'import { mock, test } from "node:test";',
    'import * as runner from "node:test";', 'import { test as mock } from "node:test";']) {
    assert.match(withoutTimerMockImport(unsafe), /from ["']node:test["']/u);
  }
  const importedCases = new Map();
  const caseOwners = new Map();
  for (const path of scenarioFiles) {
    const source = readFileSync(path, "utf8");
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const registrations = [];
    const bindings = [];

    /** Collect native test registrations and exact contract-helper imports from the current scenario AST. */
    function visit(node) {
      if (ts.isCallExpression(node) && /^(?:test|it)(?:\.|$)/u.test(node.expression.getText(tree))) registrations.push(node);
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.endsWith(".checks.mjs")) {
        const target = resolve(dirname(path), node.moduleSpecifier.text);
        importedCases.set(target, (importedCases.get(target) ?? 0) + 1);
        caseOwners.set(target, path);
        const imports = node.importClause?.namedBindings;
        assert.ok(imports && ts.isNamedImports(imports) && imports.elements.length === 1, `${path}: import the exact contract verifier`);
        const binding = imports.elements[0];
        assert.equal(binding.propertyName?.text ?? binding.name.text, "verifyContract", `${path}: import the exact contract verifier`);
        bindings.push(binding.name.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    assert.equal(registrations.length, 1, `${path} must contain one explicit native scenario registration`);
    const registration = registrations[0];
    assert.ok(ts.isExpressionStatement(registration.parent) && registration.parent.parent === tree, `${path}: scenario registration must be unconditional and top-level`);
    assert.ok(["test", "it"].includes(registration.expression.getText(tree)), `${path}: no skipped, focused, generated or hidden registrations`);
    assert.ok(ts.isStringLiteral(registration.arguments[0]), `${path}: scenario has a stable literal name`);
    const callback = registration.arguments[1];
    assert.ok(callback && ts.isArrowFunction(callback), `${path}: scenario has an explicit body`);
    /** The block of a `() => runContractModule(async () => { ... })` wrapper, if that is the node. */
    const moduleBlock = (node) => node !== undefined && ts.isCallExpression(node) && node.expression.getText(tree) === "runContractModule"
      && node.arguments.length === 1 && ts.isArrowFunction(node.arguments[0]) && ts.isBlock(node.arguments[0].body)
      ? node.arguments[0].body : undefined;
    /** The verifier called by `() => runContractModule(() => verifier(...))`, if that is the node. */
    const moduleCall = (node) => node !== undefined && ts.isArrowFunction(node) && ts.isCallExpression(node.body)
      && node.body.expression.getText(tree) === "runContractModule" && node.body.arguments.length === 1
      && ts.isArrowFunction(node.body.arguments[0]) && ts.isCallExpression(node.body.arguments[0].body)
      ? node.body.arguments[0].body.expression.getText(tree) : undefined;
    // Either one module runner wraps every verifier, or each per-module subtest wraps its own (P10TEST-02).
    const sequential = moduleBlock(callback.body);
    assert.ok(sequential !== undefined || ts.isBlock(callback.body), `${path}: scenario has an explicit body`);
    const statements = (sequential ?? callback.body).statements.filter((statement) => ts.isExpressionStatement(statement)
      && ts.isAwaitExpression(statement.expression) && ts.isCallExpression(statement.expression.expression));
    for (const binding of bindings) {
      const calls = statements.filter(({ expression: { expression: call } }) => sequential !== undefined
        ? call.expression.getText(tree) === binding
        : /^\w+\.test$/u.test(call.expression.getText(tree)) && ts.isStringLiteral(call.arguments[0]) && moduleCall(call.arguments[1]) === binding);
      assert.equal(calls.length, 1, `${path}: ${binding} must execute unconditionally exactly once inside runContractModule`);
    }
  }
  const caseFiles = allFiles.filter((path) => path.endsWith(".checks.mjs"));
  assert.equal(importedCases.size, caseFiles.length, "Every contract helper must be exercised by one scenario");
  for (const path of caseFiles) {
    assert.equal(importedCases.get(path), 1, `${path}: missing or duplicated case execution`);
    const relative = path.slice(root.length).replaceAll("\\", "/");
    const catalog = relative.startsWith("service/") ? serviceScenarios : relative.startsWith("schemas/") ? schemaScenarios : fakeScenarios;
    const [owner] = scenarioFor(relative, catalog);
    assert.equal(basename(caseOwners.get(path)), `${owner}.test.mjs`, `${path}: catalog and executing scenario must agree`);
    assert.doesNotMatch(withoutTimerMockImport(readFileSync(path, "utf8")), /from ["']node:test["']/u, `${path}: helpers cannot register hidden tests`);
  }

  const order = [];
  await assertContractCase("cleanup retains registration order", (context) => {
    context.after(() => order.push("first"));
    context.after(() => order.push("second"));
    order.push("body");
  });
  assert.deepEqual(order, ["body", "first", "second"]);
  const bodyFailure = new Error("deliberate assertion failure");
  const cleanupFailure = new Error("deliberate cleanup failure");
  await assert.rejects(assertContractCase("both failures remain visible", (context) => {
    context.diagnostic("preserved diagnostic");
    context.after(() => { throw cleanupFailure; });
    context.after(() => order.push("last cleanup"));
    throw bodyFailure;
  }), (error) => {
    assert.deepEqual(error.errors, [bodyFailure, cleanupFailure]);
    assert.equal(error.cause, bodyFailure);
    assert.match(error.message, /both failures remain visible/u);
    assert.match(error.message, /preserved diagnostic/u);
    return true;
  });
  assert.equal(order.at(-1), "last cleanup");
  await assert.rejects(assertContractCase("skip cannot mask a case", { skip: true }, () => assert.fail("must not run")), /Unsupported contract-case option/u);

  const clock = new FakeClock();
  const timers = {

    /** Use the fake clock to schedule a cancellable deadline callback without real sleeps. */
    setTimeout(callback, delay) {
      const controller = new AbortController();
      clock.sleep(delay, { signal: controller.signal }).then(callback, () => undefined);
      return controller;
    },

    /** Abort the fake-clock deadline handle so no pending sleep remains. */
    clearTimeout(controller) { controller?.abort(); },
  };
  let timeoutCleanup = false;
  const pending = assertContractCase("deadline remains enforced", { timeout: 25 }, (context) => {
    context.after(() => { timeoutCleanup = context.signal.aborted; });
    return new Promise(() => {});
  }, timers);
  await Promise.resolve();
  clock.advanceBy(25);
  await assert.rejects(pending, /exceeded its 25 ms deadline/u);
  assert.equal(timeoutCleanup, true);
  assert.equal(clock.pendingSleeps, 0);

  // One failing case never hides the later cases of its module; all failures are reported together.
  const ran = [];
  await assert.rejects(runContractModule(async () => {
    await assertContractCase("first failure", () => { ran.push("first"); throw new Error("first broke"); });
    await assertContractCase("still runs", () => { ran.push("second"); });
    await assertContractCase("second failure", () => { ran.push("third"); throw new Error("third broke"); });
  }), (error) => {
    assert.equal(error.errors.length, 2);
    assert.match(error.message, /2 contract failures:\nContract case failed: first failure: first broke\nContract case failed: second failure: third broke/u);
    return true;
  });
  assert.deepEqual(ran, ["first", "second", "third"]);
  await assert.rejects(runContractModule(() => assertContractCase("only failure", () => assert.fail("single"))),
    (error) => !(error instanceof AggregateError && error.errors.every((inner) => inner instanceof AggregateError)) && /only failure/u.test(error.message));
  // A nested case still fails its enclosing case, and a passing module resolves.
  await assert.rejects(runContractModule(() => assertContractCase("outer", async () => {
    await assertContractCase("inner", () => assert.fail("inner broke"));
    assert.fail("outer must not continue past a failed nested case");
  })), /Contract case failed: outer: Contract case failed: inner/u);
  await runContractModule(() => assertContractCase("passes", () => {}));
});
