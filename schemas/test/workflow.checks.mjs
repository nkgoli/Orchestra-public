/** Checks the pinned workflow DSL, explicit execution bounds, and typed node outcomes. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates workflow examples and rejects unsupported node kinds, incomplete safety bounds, and direct graph mutation. */
export async function verifyContract() {
  // P0-09 — Workflow DSL v1 schema tests
  // FR-ORC-001, FR-ORC-003, FR-ORC-008; baseline 8.1-8.8; ADR-005.
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example relative to this test module. */
  const load = (path) => JSON.parse(readFileSync(join(here, path), "utf8"));

  const schema = load("../workflow/v1/workflow.schema.json");
  const validMinimal = load("../workflow/v1/examples/valid.minimal.json");
  const validFull = load("../workflow/v1/examples/valid.full.json");

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(schema);

  const validate = ajv.getSchema(schema.$id);
  const validateNodeValue = ajv.compile({
    $ref: `${schema.$id}#/$defs/NodeValue`,
  });
  const validateNodeResult = ajv.compile({
    $ref: `${schema.$id}#/$defs/NodeResult`,
  });

  /** Clones the valid baseline before applying a case-specific change. */
  const mutate = (base, fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return copy;
  };

  /** Checks acceptance and includes validator errors when the example fails. */
  const assertValid = (document, validator = validate) => {
    assert.equal(validator(document), true, JSON.stringify(validator.errors, null, 2));
  };

  /** Checks rejection by the workflow validator or a supplied node validator. */
  const assertInvalid = (document, validator = validate) => {
    assert.equal(validator(document), false, "expected schema rejection");
  };

  await assertContractCase("FR-ORC-001: minimal immutable typed graph validates", () => {
    assertValid(validMinimal);
  });

  await assertContractCase("FR-ORC-001: full seven-kind graph with a nested loop validates", () => {
    assertValid(validFull);

    const kinds = new Set();

    /** Collects node kinds recursively through inline loop bodies. */
    const visit = (nodes) => {
      for (const node of Object.values(nodes)) {
        kinds.add(node.type);
        if (node.type === "loop") visit(node.body.nodes);
      }
    };
    visit(validFull.spec.nodes);

    assert.deepEqual(
      [...kinds].sort(),
      ["agent_turn", "approval", "checkpoint", "condition", "loop", "terminal", "tool"],
    );
  });

  await assertContractCase("FR-ORC-001: every deferred or aliased node kind fails closed", () => {
    for (const kind of [
      "model_turn",
      "coding_agent_turn",
      "external_agent_turn",
      "git_integrate",
      "handoff",
      "deliberation",
      "assistance",
      "role_switch",
      "work_item_command",
      "work_item_wait",
      "router",
      "fan_out",
      "join",
      "evaluator",
      "delay",
      "subworkflow",
    ]) {
      const document = mutate(validMinimal, (workflow) => {
        workflow.spec.nodes.answer.type = kind;
      });
      assertInvalid(document);
    }
  });

  await assertContractCase("FR-ORC-001: unknown workflow and node fields are rejected", () => {
    const unknownTopLevel = mutate(validMinimal, (workflow) => {
      workflow.futureExtension = true;
    });
    assertInvalid(unknownTopLevel);

    const unknownNodeField = mutate(validMinimal, (workflow) => {
      workflow.spec.nodes.answer.agentPool = "engineering-agents@1";
    });
    assertInvalid(unknownNodeField);
  });

  await assertContractCase("FR-ORC-001: aliases and mutable version ranges are rejected", () => {
    const apiAlias = mutate(validMinimal, (workflow) => {
      workflow.apiVersion = "orchestration.platform/latest";
    });
    assertInvalid(apiAlias);

    const versionRange = mutate(validMinimal, (workflow) => {
      workflow.interpreterVersion = "orchestra-interpreter@^1";
    });
    assertInvalid(versionRange);
  });

  await assertContractCase("FR-ORC-001: every workflow has explicit hard budgets", () => {
    for (const field of [
      "maxWallTime",
      "maxProviderCalls",
      "maxToolCalls",
      "maxMessages",
      "maxTokens",
      "maxCost",
    ]) {
      const document = mutate(validMinimal, (workflow) => {
        delete workflow.spec.budgets[field];
      });
      assertInvalid(document);
    }

    const floatingCost = mutate(validMinimal, (workflow) => {
      workflow.spec.budgets.maxCost.amount = 5.25;
    });
    assertInvalid(floatingCost);
  });

  await assertContractCase("FR-ORC-001: outcome defaults include unknown reconciliation routing", () => {
    for (const outcome of ["success", "failure", "cancelled", "timeout", "unknown"]) {
      const document = mutate(validMinimal, (workflow) => {
        delete workflow.spec.outcomeDefaults[outcome];
      });
      assertInvalid(document);
    }
  });

  await assertContractCase("FR-ORC-001: terminal nodes cannot expose outgoing edges", () => {
    const document = mutate(validMinimal, (workflow) => {
      workflow.spec.nodes.done.outcomes = {
        success: { target: "done" },
      };
    });
    assertInvalid(document);
  });

  await assertContractCase("FR-ORC-001: conditions require ordered cases and a default edge", () => {
    const missingDefault = mutate(validFull, (workflow) => {
      delete workflow.spec.nodes.select_path.default;
    });
    assertInvalid(missingDefault);

    const truthyPredicate = mutate(validFull, (workflow) => {
      delete workflow.spec.nodes.select_path.cases[0].when.resultType;
    });
    assertInvalid(truthyPredicate);
  });

  await assertContractCase("FR-ORC-001: side-effecting tools declare idempotency or reconciliation", () => {
    const missingIdempotencyKey = mutate(validFull, (workflow) => {
      workflow.spec.nodes.run_tool.effect = { mode: "idempotent" };
    });
    assertInvalid(missingIdempotencyKey);

    const missingReconciliation = mutate(validFull, (workflow) => {
      workflow.spec.nodes.run_tool.effect = { mode: "outcome_unknown" };
    });
    assertInvalid(missingReconciliation);

    const reconcilable = mutate(validFull, (workflow) => {
      workflow.spec.nodes.run_tool.effect = {
        mode: "outcome_unknown",
        reconciliation: {
          strategy: "tool-reconciliation@1",
          referenceSchemaId: "urn:orchestra:reconciliation:v1",
        },
      };
    });
    assertValid(reconcilable);
  });

  await assertContractCase("FR-ORC-003: every loop safety and progress bound is required", () => {
    for (const field of [
      "maxIterations",
      "maxWallTime",
      "maxProviderCalls",
      "maxToolCalls",
      "maxMessages",
      "maxIncrementalTokens",
      "maxIncrementalCost",
      "iterationTimeout",
      "maxRetriesPerIteration",
      "progressMeasures",
      "repeatedErrorLimit",
      "noProgress",
      "checkpoint",
      "modelJudge",
    ]) {
      const document = mutate(validFull, (workflow) => {
        delete workflow.spec.nodes.review_loop.bounds[field];
      });
      assertInvalid(document);
    }
  });

  await assertContractCase("FR-ORC-003: loop success/failure predicates and a non-empty inline graph are required", () => {
    for (const field of ["successWhen", "failureWhen", "body"]) {
      const document = mutate(validFull, (workflow) => {
        delete workflow.spec.nodes.review_loop[field];
      });
      assertInvalid(document);
    }

    const emptyBody = mutate(validFull, (workflow) => {
      workflow.spec.nodes.review_loop.body.nodes = {};
    });
    assertInvalid(emptyBody);
  });

  await assertContractCase("FR-ORC-003: unsafe zero limits are rejected where execution must make progress", () => {
    const noIterations = mutate(validFull, (workflow) => {
      workflow.spec.nodes.review_loop.bounds.maxIterations = 0;
    });
    assertInvalid(noIterations);

    const noErrorThreshold = mutate(validFull, (workflow) => {
      workflow.spec.nodes.review_loop.bounds.repeatedErrorLimit = 0;
    });
    assertInvalid(noErrorThreshold);
  });

  await assertContractCase("FR-ORC-008: graph-change policy is proposal-only and fail-closed", () => {
    const directMutation = mutate(validMinimal, (workflow) => {
      workflow.spec.graphChangePolicy.mode = "mutate_in_place";
    });
    assertInvalid(directMutation);

    const noDiff = mutate(validMinimal, (workflow) => {
      workflow.spec.graphChangePolicy.diffRequired = false;
    });
    assertInvalid(noDiff);

    const noRiskApproval = mutate(validMinimal, (workflow) => {
      workflow.spec.graphChangePolicy.approvalWhenRiskIncreases = false;
    });
    assertInvalid(noRiskApproval);
  });

  await assertContractCase("FR-ORC-001: typed mappings require a schema and pinned CEL declaration", () => {
    const missingSchema = mutate(validFull, (workflow) => {
      delete workflow.spec.nodes.plan.inputMappings[0].schemaId;
    });
    assertInvalid(missingSchema);

    const unpinnedExpression = mutate(validFull, (workflow) => {
      workflow.spec.nodes.plan.inputMappings[0].expression.version = "latest";
    });
    assertInvalid(unpinnedExpression);
  });

  await assertContractCase("FR-ORC-001: approval escalation is explicit when timeout escalates", () => {
    const document = mutate(validFull, (workflow) => {
      delete workflow.spec.nodes.approve_plan.escalationPolicy;
    });
    assertInvalid(document);
  });

  await assertContractCase("FR-ORC-001: NodeValue carries schema, references, classification, and provenance", () => {
    const value = {
      schemaId: "urn:orchestra:value:plan:v1",
      value: { tasks: ["implement"] },
      artifactRefs: ["artifact_1"],
      evidenceRefs: ["evidence_1"],
      classification: ["internal"],
      provenance: {
        nodeRunId: "node_run_1",
        attemptId: "attempt_1",
        eventId: "event_1",
      },
    };
    assertValid(value, validateNodeValue);

    const missingProvenance = mutate(value, (nodeValue) => {
      delete nodeValue.provenance.eventId;
    });
    assertInvalid(missingProvenance, validateNodeValue);
  });

  await assertContractCase("FR-ORC-001: NodeResult is a closed success/failure/cancelled/unknown union", () => {
    const success = {
      kind: "success",
      output: {
        schemaId: "urn:orchestra:value:plan:v1",
        artifactRefs: [],
        evidenceRefs: [],
        classification: [],
        provenance: {
          nodeRunId: "node_run_1",
          attemptId: "attempt_1",
          eventId: "event_1",
        },
      },
    };
    assertValid(success, validateNodeResult);
    assertValid({ kind: "failure", code: "TOOL_FAILED", retryable: true }, validateNodeResult);
    assertValid({ kind: "cancelled", reason: "Requested by operator." }, validateNodeResult);
    assertValid({ kind: "unknown", reconciliationRef: "reconciliation_1" }, validateNodeResult);

    assertInvalid({ kind: "unknown" }, validateNodeResult);
    assertInvalid({ kind: "timeout" }, validateNodeResult);
    assertInvalid({ ...success, reconciliationRef: "not-allowed" }, validateNodeResult);
  });
}
