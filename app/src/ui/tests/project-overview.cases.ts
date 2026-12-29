import { expect } from "vitest";
import { deviceSkills, setDeviceSkill, verificationEvidence } from "../verification-skills.js";
import type { ProjectCockpitProjection, WorkHierarchyItem } from "@orchestra/schemas/wire";
import { parseLibraryView } from "@orchestra/schemas/wire/project-library";
import { gitChangeFixture } from "../../../../testkit/ui/fake-project-git-changes.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { createHumanChatDraft } from "../human-chat-draft.js";
import { insertWorkflow } from "../WorkflowLibrary.js";
import { projectHealth, releaseStages } from "../project-overview-model.js";

export async function verifyOverview() {
  await assertUICase("UI-157: verification skills require passing evidence and never share raw project data", async () => {
    const key = "orchestra.verification-skills.v1";
    const item = { state: "CLOSED", latestResolution: { code: "COMPLETED" }, id: "task-1",
      submissions: [{ id: "report", artifactRefs: [], evidenceRefs: ["proof"], workReport: {
        taskId: "task-1", attemptId: "attempt1", files: [{ path: "private.png" }],
        checks: [{ name: "Private screenshot", kind: "browser", outcome: "passed", files: ["private.png"] }] } }],
      checks: [{ state: "PASSED", key: "private-key", version: 2, verifierKind: "deterministic", evidenceIds: ["proof"] }],
      evidence: [{ id: "proof", outcome: "passed", checkKey: "private-key", checkVersion: 2, quarantined: false }],
    } as unknown as WorkHierarchyItem;
    const current = verificationEvidence(item, []).skill!;
    expect(current.id).toBe("v1/browser+deterministic");
    const delivery = item.submissions[0]!;
    const original = delivery.workReport!;
    const scene = { ...item, submissions: [{ ...delivery, workReport: { ...original,
      checks: [{ ...original.checks[0]!, name: "creative-3d" }, { ...original.checks[0]!, name: "creative-reference" }] } }] };
    const skill = verificationEvidence(scene, []).skill!;
    expect(skill.instructions).toContain("Inspect the model");
    expect(skill.instructions).toContain("supplied reference");
    expect(skill.instructions).not.toContain("private.png");
    expect(verificationEvidence({ ...item, state: "IN_PROGRESS" }, []).skill).toBeUndefined();
    expect(verificationEvidence({ ...item, evidence: [] }, []).skill).toBeUndefined();
    for (const evidence of [{ checkVersion: 3 }, { quarantined: true }, { outcome: "failed" as const }]) {
      expect(verificationEvidence({ ...item, evidence: [{ ...item.evidence[0]!, ...evidence }] }, []).skill).toBeUndefined();
    }
    const change = { ...gitChangeFixture(), workItemId: item.id, attemptId: "attempt1", status: "integrated" as const,
      checks: { status: "passed" as const, results: [{ name: "private", status: "passed" as const }], recordedAt: "2026-01-01" } };
    const gitTask = { ...item, submissions: [{ ...item.submissions[0]!, artifactRefs: ["artifact:git-candidate:" + change.candidateId] }] };
    expect(verificationEvidence(gitTask, [change]).skill?.id).toContain("integration");
    expect(verificationEvidence(gitTask, [{ ...change, revertedBy: "next" }]).skill).toBeUndefined();
    expect(verificationEvidence(gitTask, [{ ...change, attemptId: "different" }]).skill).toBeUndefined();
    expect(verificationEvidence(gitTask, [{ ...change, checks: { ...change.checks, status: "failed" } }]).skill).toBeUndefined();
    try {
      window.localStorage.setItem(key, JSON.stringify(["v2/browser", "v1/untrusted", "v1/browser+extra text"]));
      expect(deviceSkills()).toEqual([]);
      expect(setDeviceSkill(current.id, true)).toBe(true);
      expect(setDeviceSkill(current.id, true)).toBe(true);
      expect(deviceSkills()).toEqual([current]);
      expect(JSON.stringify(deviceSkills())).not.toMatch(/private-key|private\.png|Private screenshot/u);
      expect(window.localStorage.getItem(key)).toEqual(JSON.stringify([current.id]));
      expect(setDeviceSkill(current.id, false)).toBe(true);
      expect(deviceSkills()).toEqual([]);
    } finally { window.localStorage.removeItem(key); }
  }, { before: [], after: [] });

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
