/** Checks output promotion agrees between JSON Schema and the production parser. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { parseProjectOutputPromotion } from "../../service/dist/domain/project-output.js";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates exact output/submission/version coordinates and rejects the same malformed commands at both boundaries. */
export async function verifyContract() {
  await assertContractCase("PM-134/UI-169/NFR-COMP-001: output selection schema and production parser agree", () => {
    const schema = JSON.parse(readFileSync(new URL("../project-output/project-output-selection.v1.schema.json", import.meta.url), "utf8"));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    const command = { action: "promoteOutput", clientRef: "choose:one", workItemId: "task:one", submissionId: "submission:one",
      outputRevision: "a".repeat(64), expectedTaskVersion: 4, expectedOutputVersion: 0, expectedOutputRevision: null, reason: "Selected by the human" };
    assert.equal(validate(command), true, JSON.stringify(validate.errors)); assert.deepEqual(parseProjectOutputPromotion(command), command);
    assert.equal(validate({ result: { workItemId: command.workItemId, submissionId: command.submissionId, outputRevision: command.outputRevision }, command }), true);
    for (const update of [{ outputRevision: "a".repeat(32) }, { expectedTaskVersion: 0 }, { expectedOutputVersion: -1 },
      { expectedOutputRevision: "bad" }, { reason: " " }, { reason: "bad\0" }, { root: "private" }, { workItemId: "../other" }]) {
      assert.equal(validate({ ...command, ...update }), false); assert.throws(() => parseProjectOutputPromotion({ ...command, ...update }));
    }
  });
}
