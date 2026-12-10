// Exercises composition-root import rules so wiring modules cannot absorb domain or infrastructure behavior.
import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectComposition,
  inspectLegacyOrchestration,
  isServiceSourceFile,
} from "../check-composition-boundary.mjs";

const NO_WAIVERS = new Map();

test("ADR-065 §1/§2: a nullish-coalesced port substitution fails the gate", () => {
  const { failures } = inspectComposition(
    [["composition/thing.ts", "executor: deps.workExecutor ?? { async execute() {} },"]],
    NO_WAIVERS,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /substituted port fallback/u);
});

test("ADR-065 §2: a ternary fallback to a literal port fails the gate", () => {
  const { failures } = inspectComposition(
    [[
      "composition/thing.ts",
      "executor: deps.x === undefined ? { async assign(i) { return f(i); } } : real(),",
    ]],
    NO_WAIVERS,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /substituted port fallback/u);
});

test("an explicit opt-in branch is not a substitution", () => {
  const { failures } = inspectComposition(
    [[
      "composition/thing.ts",
      `if (mode === "externalAgentRuntime") return real();
       if (mode === "developmentSimulation") return simulated();
       return refusing();`,
    ]],
    NO_WAIVERS,
  );
  assert.deepEqual(failures, []);
});

test("ADR-065 §5: a constant digest literal fails the gate", () => {
  const { failures } = inspectComposition(
    [["composition/seed.ts", 'const H = `sha256:${"1".repeat(64)}`;']],
    NO_WAIVERS,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /constant digest literal/u);
});

test("a computed digest is not a constant digest", () => {
  const { failures } = inspectComposition(
    [[
      "composition/seed.ts",
      'const h = `sha256:${createHash("sha256").update(preimage).digest("hex")}`;',
    ]],
    NO_WAIVERS,
  );
  assert.deepEqual(failures, []);
});

test("a waiver permits exactly its recorded count and no more", () => {
  const waivers = new Map([["composition/seed.ts", { constantDigests: 1 }]]);
  const one = inspectComposition(
    [["composition/seed.ts", 'const A = `sha256:${"1".repeat(64)}`;']],
    waivers,
  );
  assert.deepEqual(one.failures, []);

  // Adding one more to an already-waived file must still fail — the waiver is a pinned
  // debt register, not a pattern exclusion, so the list can shrink but never grow.
  const two = inspectComposition(
    [[
      "composition/seed.ts",
      'const A = `sha256:${"1".repeat(64)}`; const B = `sha256:${"2".repeat(64)}`;',
    ]],
    waivers,
  );
  assert.equal(two.failures.length, 1);
  assert.match(two.failures[0], /2 constant digest literal\(s\), 1 permitted/u);
});

test("a waiver that is no longer needed is reported as stale", () => {
  const waivers = new Map([["composition/seed.ts", { constantDigests: 2 }]]);
  const { failures, stale } = inspectComposition(
    [["composition/seed.ts", 'const A = `sha256:${"1".repeat(64)}`;']],
    waivers,
  );
  assert.deepEqual(failures, []);
  assert.equal(stale.length, 1);
  assert.match(stale[0], /lower the waiver/u);
});

test("ADR-067/071/072/077: service-selected routing and semantic startup replay fail the gate", () => {
  const failures = inspectLegacyOrchestration([
    ["service/src/composition/router.ts", "new AgentInteractionCoordinator(deps)"],
    ["service/src/composition/runtime.ts", "await recoverManagerJiraWork()"],
    [
      "service/src/composition/development-autonomous-factory.ts",
      "class DevelopmentAutonomousFactory { async runAgentDrivenObjective() {} }",
    ],
    [
      "service/src/composition/manager-turn.ts",
      'await factory.discover({ idempotencyKey: "manager:discover-command" })',
    ],
  ]);

  assert.equal(failures.length, 6);
  assert.match(failures[0], /Project Lead owns workflow decisions/u);
  assert.match(failures[1], /Project Lead owns workflow decisions/u);
  assert.match(failures[2], /DevelopmentAutonomousFactory/u);
  assert.match(failures[3], /development-autonomous-factory/u);
  assert.match(failures[4], /runAgentDrivenObjective/u);
  assert.match(failures[5], /discover-command/u);
});

test("ADR-077: exact manager-command transport is allowed", () => {
  const failures = inspectLegacyOrchestration([
    [
      "service/src/application/manager-jira-delivery-service.ts",
      "await executor.execute(managerCommand.assignedAgentId, managerCommand.action)",
    ],
  ]);

  assert.deepEqual(failures, []);
});

test("ADR-078: fixed materializers and alternate workflow runners fail the gate", () => {
  const failures = inspectLegacyOrchestration([
    ["service/src/application/plan-materializer.ts", "new PlanMaterializer(deps)"],
    [
      "service/src/domain/work-graph.ts",
      "materializeSerialPlanTask(input); materializeSerialResearchTask(input);",
    ],
    [
      "service/src/application/dev-console/template-run.mjs",
      "await runTemplateToTerminal(runtime, input)",
    ],
  ]);

  assert.equal(failures.length, 6);
  assert.ok(failures.every((failure) =>
    failure.includes("Project Lead owns workflow decisions")
  ));
});

test("the production-source walk includes JavaScript modules", () => {
  assert.equal(isServiceSourceFile("service/src/application/runtime.mjs"), true);
  assert.equal(isServiceSourceFile("service/src/application/runtime.ts"), true);
  assert.equal(isServiceSourceFile("service/src/application/runtime.d.ts"), false);
  assert.equal(isServiceSourceFile("service/src/application/runtime.js"), false);
});
