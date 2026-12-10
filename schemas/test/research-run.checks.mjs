/** Checks that the research run schemas and the production journal, card and page views agree (ADR-354). */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { parseResearchJournalPage, parseResearchRunCard, parseResearchRunControlReceipt } from "@orchestra/schemas/wire/research-run";
import { researchJournalPageView, researchRunCard } from "../../service/dist/application/index.js";
import {
  parseResearchSpecification,
  parseResearchStep,
  pauseResearchRun,
  recordResearchStep,
  requestResearchFinish,
  researchJournalEntry,
  researchRunAggregateId,
  researchRunPayload,
  resumeResearchRun,
  startResearchRun,
  stopResearchRun,
} from "../../service/dist/domain/index.js";
import { FakeResearchRunFactory } from "../../testkit/src/index.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

const START = Date.parse("2026-10-05T09:00:00.000Z");
const at = (minutes) => new Date(START + minutes * 60_000).toISOString();
const owner = { kind: "agent", id: "researcher.sub-1a2b" };
const human = { kind: "human", id: "local-user" };

/** Every transition of a run through both methods' fixture steps and each control. */
function transitions(fixtures, method, steps) {
  const all = [startResearchRun({ aggregateId: researchRunAggregateId("project-1", "task:1"), tenantId: "tenant-1", projectId: "project-1", taskId: "task:1",
    specification: parseResearchSpecification(fixtures.specification({ method })), actor: owner, at: at(0) })];
  steps.forEach((step, index) => all.push(recordResearchStep(all.at(-1).state, { step: parseResearchStep(step), actor: owner, at: at(index + 1) })));
  const minute = steps.length + 1;
  all.push(pauseResearchRun(all.at(-1).state, { reason: "human", actor: human, at: at(minute) }));
  all.push(resumeResearchRun(all.at(-1).state, { maxMinutes: 120, actor: human, at: at(minute + 1) }));
  all.push(requestResearchFinish(all.at(-1).state, { actor: human, at: at(minute + 2) }));
  all.push(stopResearchRun(all.at(-1).state, { actor: human, at: at(minute + 3) }));
  return all;
}

/** Validates committed journal payloads, submitted steps and the app's views at their boundaries. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(new URL("../research-run/research-run.v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, strictTypes: false });
  const validatePayload = ajv.compile(schema);
  const validateStep = ajv.getSchema(`${schema.$id}#/$defs/Step`);
  const fixtures = new FakeResearchRunFactory();
  const sources = transitions(fixtures, "sources", fixtures.sourcesSteps());
  const experiments = transitions(fixtures, "both", [...fixtures.experimentSteps(), ...fixtures.sourcesSteps().slice(1, 4)]);

  await assertContractCase("PM-133/NFR-COMP-001: every committed research payload and submitted step matches the research-run v1 schema", () => {
    for (const transition of [...sources, ...experiments]) {
      assert.equal(validatePayload(researchRunPayload(transition)), true, `${transition.action}: ${JSON.stringify(validatePayload.errors)}`);
    }
    for (const step of [...fixtures.sourcesSteps(), ...fixtures.experimentSteps()]) {
      assert.equal(validateStep(parseResearchStep(step)), true, JSON.stringify(validateStep.errors));
    }
    // The schema stays closed: an unknown field or an unread source statement's missing inspection is refused.
    assert.equal(validateStep({ ...fixtures.sourcesSteps()[0], assignee: "peer" }), false);
    assert.equal(validateStep({ kind: "finding", claim: "x", standing: "source", sources: [{ title: "t", ref: "r" }] }), false);
  });

  await assertContractCase("UI-168/NFR-COMP-001: the card, a journal page and a control receipt pass the shared wire parsers", () => {
    const run = experiments[11].state;
    const task = { id: "task:1", version: 3, title: "Parser speed", state: "IN_PROGRESS", research: parseResearchSpecification(fixtures.specification({ method: "both" })),
      sourceMessageId: "message:1", owner: { id: "researcher.sub-1a2b", label: "Researcher #1a2b" } };
    for (const [state, card] of [["IN_PROGRESS", researchRunCard(task, run, at(20))], ["IN_PROGRESS", researchRunCard(task, undefined, at(0))],
      ["IN_PROGRESS", researchRunCard(task, sources.at(-4).state, at(20))], ["VERIFYING", researchRunCard({ ...task, state: "VERIFYING" }, run, at(30), at(25))],
      ["CLOSED", researchRunCard({ ...task, state: "CLOSED" }, run, at(30))]]) {
      assert.deepEqual(parseResearchRunCard(JSON.parse(JSON.stringify(card))), card, state);
    }
    const entries = experiments.slice(0, 6).map(({ entry }) => entry);
    const page = researchJournalPageView("task:1", { state: experiments[5].state, entries, nextAfter: 6 });
    assert.deepEqual(parseResearchJournalPage(JSON.parse(JSON.stringify(page)), "task:1"), page);
    const last = researchJournalPageView("task:1", { state: sources.at(-1).state, entries: sources.map(({ entry }) => entry) });
    assert.deepEqual(parseResearchJournalPage(JSON.parse(JSON.stringify(last)), "task:1").entries.at(-1), { step: sources.length, at: sources.at(-1).entry.at,
      kind: "control", action: "stopped", by: "human" });
    assert.throws(() => parseResearchJournalPage({ ...page, entries: [...page.entries].reverse() }), /RESEARCH_JOURNAL_PAGE_INVALID/u);
    assert.throws(() => parseResearchJournalPage(page, "task:2"), /RESEARCH_JOURNAL_PAGE_INVALID/u);
    assert.throws(() => parseResearchJournalPage({ ...page, entries: [{ ...page.entries[0], by: "researcher.sub-1a2b" }] }), /RESEARCH_JOURNAL_PAGE_INVALID/u);
    const receipt = { workItemId: "task:1", action: "resume", runVersion: 7, status: "running", finishRequested: false, resume: "resumed" };
    assert.deepEqual(parseResearchRunControlReceipt(receipt, "task:1", "resume"), receipt);
    assert.throws(() => parseResearchRunControlReceipt(receipt, "task:1", "pause"), /RESEARCH_RUN_CONTROL_RECEIPT_INVALID/u);
    // A card's controls match its status.
    const card = researchRunCard(task, run, at(20));
    assert.throws(() => parseResearchRunCard({ ...card, status: "done" }), /RESEARCH_RUN_CARD_INVALID/u);
    assert.throws(() => parseResearchRunCard({ ...card, pauseReason: "human" }), /RESEARCH_RUN_CARD_INVALID/u);
    assert.equal(researchJournalEntry({ schema: "orchestra.research-run.transitioned.v1", payload: researchRunPayload(experiments[3]) }).step, 4);
  });
}
