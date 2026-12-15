import { expect } from "vitest";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { parseLibraryView } from "@orchestra/schemas/wire/project-library";
import { gitChangeFixture } from "../../../../testkit/ui/fake-project-git-changes.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { createHumanChatDraft } from "../human-chat-draft.js";
import { insertWorkflow } from "../WorkflowLibrary.js";
import { projectHealth, releaseStages } from "../project-overview-model.js";

export async function verifyOverview() {
  await assertUICase("UI-157: workflows preserve typed instructions and mentions and do not take over an active delivery", async () => {
    const draft = createHumanChatDraft();
    const mentions = [{ agentId: "agent:a", label: "Sam", start: 0, end: 4 }];
    draft.change("@Sam check this", mentions);
    draft.patchDelivery({ sending: true });
    expect(insertWorkflow(draft, "Check tests")).toBe(false);
    draft.patchDelivery({ sending: false });
    expect(insertWorkflow(draft, "Check tests")).toBe(true);
    expect(draft.getSnapshot()).toEqual({ draft: "@Sam check this\n\nCheck tests", draftMentions: mentions });
    expect(draft.getDelivery().sending).toBe(false);
    const view = { projectId: "p", collection: "workflows", version: 1, items: [] };
    expect(() => parseLibraryView("workflows", "other", view)).toThrow();
    expect(() => parseLibraryView("releases", "p", view)).toThrow();
  }, { before: [], after: [] });

  await assertUICase("FR-GIT-001: a local merge, external release evidence and old failures stay separate", async () => {
    const old = { ...gitChangeFixture(), status: "blocked" as const };
    const current = { ...gitChangeFixture(), status: "integrated" as const, candidateId: "new", sealedAt: "2026-12-10T00:00:00Z" };
    const record = { candidateId: current.candidateId, commitSha: current.commitSha, releaseSha: "c".repeat(40),
      pushed: "branch receipt", deployed: "", productionVerified: "" };
    const states = releaseStages(current, record).map(entry => entry[2]);
    expect(states).toEqual(["done", "pending", "done", "recorded", "pending", "pending"]);
    expect(releaseStages(current, { ...record, commitSha: "d".repeat(40) })[3]?.[2]).toBe("pending");
    expect(releaseStages({ ...current, revertedBy: "e".repeat(40) })[2][1]).toBe("Reverted");
    const project = { gitChanges: [old, current] } as unknown as ProjectCockpitProjection;
    expect(projectHealth(project).failures).toHaveLength(0);
    expect(projectHealth({ ...project, gitChanges: [old] }).failures[0]).toEqual(old);
  }, { before: [], after: [] });

  await assertUICase("PM-125: no running worker is inferred from an in-progress Task or an older blocked attempt", async () => {
    const item = { id: "t", level: "task", state: "IN_PROGRESS", attention: "BLOCKED", waitKind: "NONE" };
    const projection = { workHierarchy: { items: [item] } } as unknown as ProjectCockpitProjection;
    expect(projectHealth(projection).running).toBe(0);
    expect(projectHealth(projection).attention).toHaveLength(1);
    const recovering = { ...projection, agentActivity: { agents: [{ tasks: [{ ...item, executionPhase: "recovering" }] }] } } as unknown as ProjectCockpitProjection;
    expect(projectHealth(recovering).attention).toHaveLength(0);
    expect(projectHealth(recovering).running).toBe(0);

    const limited = { ...item, executionPhase: "recovering", attention: "STALE", providerResetAt: "2026-12-15T04:00:00Z" };
    const active = { ...item, id: "other", execution: "running" };
    const mixed = projectHealth({ workHierarchy: { items: [item, active] }, agentActivity: { agents: [
      { agent: { runtimeKind: "claude-code-cli" }, tasks: [limited] },
      { agent: { runtimeKind: "codex-cli" }, tasks: [active] },
    ] } } as unknown as ProjectCockpitProjection);
    expect(mixed.running).toBe(1);
    expect(mixed.attention).toHaveLength(0);
    expect(mixed.tasks[0]).toMatchObject({ state: "waiting", task: { providerLabel: "Claude Code" } });
  }, { before: [], after: [] });
}
