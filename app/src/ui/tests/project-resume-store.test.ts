/** Checks presentation-only persistence, project/authorization fences, and explicit resume acknowledgements across presentations. */

import { it, expect } from "vitest";
import { chatScrollKey } from "../chat-scroll-position.js";
import {
  ProjectResumeStore,
  type ProjectResumeStorage,
  type ResumeProject,
} from "../project-resume-store.js";
import { assertUICase } from "../../tests/scenario-case.js";

/** Creates isolated key/value storage whose contents remain inspectable for persistence and privacy assertions. */
function memoryStorage(): ProjectResumeStorage & {
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

const project: ResumeProject = {
  id: "project-1",
  revision: 3,
  team: {
    manager: {
      id: "agent-manager",
      name: "Maya",
      role: "Project Manager",
      color: "#f49a91",
    },
    consultants: [
      {
        id: "agent-engineer",
        name: "Eli",
        role: "Software Engineer",
        color: "#f1b45f",
      },
    ],
  },
};

it("UI-157/NFR-MNT-001: project-resume-store scenario", async () => {
  await assertUICase("UI-105/106: cached project titles follow only their own selection across restart or background saves", () => {
    const storage = memoryStorage();
    const store = new ProjectResumeStore(storage);
    store.selectProject(project.id, "Field Notes");
    store.selectProject(project.id);
    expect(new ProjectResumeStore(storage).projectName(project.id)).toBe("Field Notes");
    store.selectProject("project-2");
    expect(store.projectName(project.id)).toBeUndefined();
    expect(store.projectName("project-2")).toBeUndefined();
    store.selectProject("project-2", "New Project");
    store.savePresentation(project, "auth-1", { screen: "workspace", activeChannel: { kind: "team" } }, { preserveSelectedProject: true });
    expect(store.projectName("project-2")).toBe("New Project");
    store.savePresentation(project, "auth-1", { screen: "workspace", activeChannel: { kind: "team" } });
    expect(store.projectName(project.id)).toBeUndefined();
    store.selectProject(project.id, "x".repeat(257));
    expect(store.projectName(project.id)).toBeUndefined();
    store.forgetProject(project.id);
    expect([...storage.values.values()].join("")).not.toContain("Field Notes");
  }, { before: [], after: [] });
  await assertUICase("ADR-301/UI-105: selected identity precedes bounded cached recency and saved presentations", () => {
    const storage = memoryStorage(), store = new ProjectResumeStore(storage);
    store.savePresentation(project, "auth-1", { screen: "workspace", activeChannel: { kind: "team" } });
    storage.setItem("orchestra.rail.recentProjectIds", JSON.stringify(["project-2", null, "bad\nvalue", "project-1"]));
    expect(store.projectCandidates()).toEqual(["project-1", "project-2"]);
    store.clearSelectedProject();
    expect(store.projectCandidates()).toEqual(["project-2", "project-1"]);
    storage.setItem("orchestra.rail.recentProjectIds", "malformed");
    expect(store.projectCandidates()).toEqual(["project-1"]);
    storage.setItem("orchestra.rail.recentProjectIds", "x".repeat(32769));
    expect(store.projectCandidates()).toEqual(["project-1"]);
    store.forgetProject("project-1");
    expect(store.projectCandidates()).toEqual([]);
  }, { before: [], after: [] });
  await assertUICase("P10WS-01/UI-105/160: bounded sidebar coordinates restore only for the authorized project", () => {
    const storage = memoryStorage();
    const store = new ProjectResumeStore(storage);
    store.savePresentation(project, "auth-1", {
      screen: "workspace", activeChannel: { kind: "team" }, sidebarTab: "code",
      expandedProjectDirectories: ["src", "../private", "src", "docs"], selectedProjectFile: "src/App.tsx",
    });
    const restarted = new ProjectResumeStore(storage);
    expect(restarted.restorePresentation(project, "auth-1")).toMatchObject({
      sidebarTab: "code", expandedProjectDirectories: ["src", "docs"], selectedProjectFile: "src/App.tsx",
    });
    expect(restarted.restorePresentation(project, "auth-2")).toBeUndefined();
    expect(restarted.restorePresentation({ ...project, id: "other" }, "auth-1")).toBeUndefined();
    expect(restarted.requiresExplicitResume(project.id, "instance-1")).toBe(true);
    store.savePresentation(project, "auth-1", {
      screen: "workspace", activeChannel: { kind: "team" }, selectedProjectFile: "../private",
      expandedProjectDirectories: Array.from({ length: 100 }, (_, i) => `${i}/${"a".repeat(100)}`),
    });
    const bounded = restarted.restorePresentation(project, "auth-1")!;
    expect(bounded.selectedProjectFile).toBeUndefined();
    expect(bounded.expandedProjectDirectories?.join("").length).toBeLessThanOrEqual(1_024);
    expect([...storage.values.values()].join("")).not.toContain("../private");
  }, { before: [], after: [] });
  {
    await assertUICase("UI-164/167 ADR-154 redirects saved Studio selections to Project Chat without an archive", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.savePresentation(project, "auth-1", {
          screen: "workspace", workspaceLaunched: true, activeChannel: { kind: "team" },
        });
        const saved = JSON.parse(storage.getItem("orchestra.project-resume.v1")!);
        expect(saved.presentations).toHaveLength(1);
        saved.presentations[0].activeChannel = { kind: "planningStudio", studioId: "consultation:old" };
        storage.setItem("orchestra.project-resume.v1", JSON.stringify(saved));
        expect(new ProjectResumeStore(storage).restorePresentation(project, "auth-1")?.activeChannel)
          .toEqual({ kind: "team" });
      }, { before: [], after: [] });

    await assertUICase("P10UX-30/UI-105 a departing workspace flush cannot reselect the previous project", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.selectProject("project-2");
        const key = chatScrollKey(project.id, "auth-1", "project:channel-1", false);
        store.savePresentation(project, "auth-1", {
          screen: "workspace", activeChannel: { kind: "team" },
          chatScrollPositions: { [key]: { scrollTop: 420 } },
        }, { preserveSelectedProject: true });
        expect(store.selectedProjectId()).toBe("project-2");
        expect(store.restorePresentation(project, "auth-1")?.chatScrollPositions?.[key]?.scrollTop).toBe(420);
      }, { before: [], after: [] });

    await assertUICase("P10UX-30/UI-105/106 persists reading coordinates without message content or cross-project reuse", () => {
        const storage = memoryStorage();
        const first = new ProjectResumeStore(storage);
        const key = chatScrollKey(project.id, "auth-1", "project:channel-1", false);
        const point = { scrollTop: 420, anchorId: "event-42", anchorOffset: -15, body: "private message" };
        first.savePresentation(project, "auth-1", {
          screen: "workspace", activeChannel: { kind: "team" }, chatScrollPositions: { [key]: point },
        });
        const restarted = new ProjectResumeStore(storage);
        expect(restarted.restorePresentation(project, "auth-1")?.chatScrollPositions).toEqual({
          [key]: { scrollTop: 420, anchorId: "event-42", anchorOffset: -15 },
        });
        expect([...storage.values.values()].join("")).not.toContain("private message");
        expect(restarted.restorePresentation({ ...project, id: "project-2" }, "auth-1")).toBeUndefined();
        expect(restarted.restorePresentation(project, "auth-2")).toBeUndefined();
        restarted.forgetProject(project.id);
        expect(restarted.restorePresentation(project, "auth-1")).toBeUndefined();
      }, { before: [], after: [] });

    await assertUICase("restores only presentation coordinates", () => {
        const storage = memoryStorage();
        const first = new ProjectResumeStore(storage);
        first.savePresentation(project, "auth-1", {
          screen: "workspace",
          workspaceLaunched: true,
          activeChannel: {
            kind: "pair",
            consultantId: "agent-engineer",
          },
          activeViewFilter: "allActivity",
          minimizedConversations: {
            "agent:agent-manager": 4,
            "pair:agent-engineer": 8,
          },
          canvasWidth: 516,
          canvasCollapsed: true,
        });

        const restored = new ProjectResumeStore(storage).restorePresentation(
          project,
          "auth-1",
        );
        expect(restored).toEqual({
          screen: "workspace",
          workspaceLaunched: true,
          activeChannel: {
            kind: "pair",
            consultantId: "agent-engineer",
          },
          activeViewFilter: "allActivity",
          minimizedConversations: {
            "agent:agent-manager": 4,
            "pair:agent-engineer": 8,
          },
          canvasWidth: 516,
          canvasCollapsed: true,
        });
      }, { before: [], after: [] });

    await assertUICase("remembers the selected project independently of server-owned content", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.selectProject("project-2");
        expect(new ProjectResumeStore(storage).selectedProjectId()).toBe(
          "project-2",
        );
      }, { before: [], after: [] });

    await assertUICase("clears only the selected-project coordinate when the human leaves a restored project paused", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.selectProject(project.id);
        store.markProjectResumed(project.id, "instance-1");
        store.savePresentation(project, "auth-1", {
          screen: "workspace",
          activeChannel: { kind: "team" },
        });

        store.clearSelectedProject();

        const restored = new ProjectResumeStore(storage);
        expect(restored.selectedProjectId()).toBeUndefined();
        expect(restored.restorePresentation(project, "auth-1")).toMatchObject({
          screen: "workspace",
          activeChannel: { kind: "team" },
        });
        restored.selectProject(project.id);
        expect(restored.requiresExplicitResume(project.id, "instance-1")).toBe(false);
      }, { before: [], after: [] });

    await assertUICase("ADR-168: each new presentation opens paused; navigation retains current Resume acknowledgements", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.selectProject("project-2");

        expect(store.requiresExplicitResume("project-2", "instance-1")).toBe(true);
        store.markProjectResumed("project-2", "instance-1");
        expect(new ProjectResumeStore(storage).requiresExplicitResume(
          "project-2",
          "instance-1",
        ))
          .toBe(false);
        expect(store.requiresExplicitResume("project-3", "instance-1")).toBe(true);
        store.markProjectResumed("project-3", "instance-1");
        expect(store.requiresExplicitResume("project-2", "instance-1")).toBe(false);
        expect(store.requiresExplicitResume("project-3", "instance-1")).toBe(false);
        expect(store.requiresExplicitResume("project-2", "instance-2")).toBe(true);
        const nextPresentation = new ProjectResumeStore(storage);
        nextPresentation.beginPresentation();
        expect(nextPresentation.requiresExplicitResume("project-2", "instance-1")).toBe(true);
        expect(nextPresentation.requiresExplicitResume("project-3", "instance-1")).toBe(true);
      }, { before: [], after: [] });

    await assertUICase("never accepts malformed service identity as a resume acknowledgement", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.selectProject("project-2");
        store.markProjectResumed("project-2", "bad\ninstance");

        expect(store.requiresExplicitResume("project-2", "instance-1")).toBe(true);
        expect(store.requiresExplicitResume("project-2", "bad\ninstance")).toBe(true);
      }, { before: [], after: [] });

    await assertUICase("ignores persisted legacy acknowledgements when opening a new presentation", () => {
        const storage = memoryStorage();
        storage.setItem("orchestra.project-resume.v1", JSON.stringify({
          schemaVersion: 1,
          selectedProjectId: "project-2",
          resumedServiceInstanceId: "instance-1",
          presentations: [],
        }));

        const store = new ProjectResumeStore(storage);
        expect(store.requiresExplicitResume("project-2", "instance-1")).toBe(true);
        expect(store.requiresExplicitResume("project-3", "instance-1")).toBe(true);
      }, { before: [], after: [] });

    await assertUICase("forgets a deleted project's local acknowledgement", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.markProjectResumed("project-2", "instance-1");

        store.forgetProject("project-2");

        expect(store.requiresExplicitResume("project-2", "instance-1")).toBe(true);
      }, { before: [], after: [] });

    await assertUICase("invalidates a presentation when authorization or canonical team revision changes", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.savePresentation(project, "auth-1", {
          screen: "workspace",
          activeChannel: { kind: "agent", agentId: "agent-manager" },
        });

        expect(store.restorePresentation(project, "auth-2")).toBeUndefined();
        expect(
          store.restorePresentation({ ...project, revision: 4 }, "auth-1"),
        ).toBeUndefined();
      }, { before: [], after: [] });

    await assertUICase("falls back to the authorized manager when a saved agent coordinate disappears", () => {
        const storage = memoryStorage();
        const store = new ProjectResumeStore(storage);
        store.savePresentation(project, "auth-1", {
          screen: "workspace",
          activeChannel: { kind: "agent", agentId: "agent-engineer" },
          minimizedConversations: { "agent:agent-engineer": 2 },
        });

        const changed: ResumeProject = {
          ...project,
          team: { ...project.team, consultants: [] },
        };
        // Model a same-revision authorization-filter change to exercise coordinate
        // revalidation independently of the stronger revision fence.
        expect(store.restorePresentation(changed, "auth-1")).toMatchObject({
          activeChannel: { kind: "agent", agentId: "agent-manager" },
          minimizedConversations: {},
        });
      }, { before: [], after: [] });

    await assertUICase("treats malformed or oversized storage as an empty ergonomic cache", () => {
        const storage = memoryStorage();
        storage.setItem("orchestra.project-resume.v1", "{not-json");
        expect(new ProjectResumeStore(storage).selectedProjectId()).toBeUndefined();

        storage.setItem("orchestra.project-resume.v1", "x".repeat(33 * 1024));
        expect(new ProjectResumeStore(storage).selectedProjectId()).toBeUndefined();
      }, { before: [], after: [] });
  }
}, 120_000);
