/** Minimal valid loopback cockpit response for client contract tests. */
export function cockpitProjectionFixture() {
  return {
    scope: {
      organization: "Acme",
      environment: "Development",
      projectId: "project-1",
      projectName: "Orchestra",
      dataClassification: "internal",
      authorizationGeneration: "auth-1",
    },
    projects: [{ id: "project-1", name: "Orchestra", attentionCount: 0 }],
    registryVersion: 1,
    projectRevision: 1,
    loadedProjectId: "project-1",
    channels: [
      {
        id: "channel-1",
        name: "Project room",
        kind: "projectRoom",
        unreadCount: 0,
        needsDecisionCount: 0,
      },
    ],
    selectedChannelId: "channel-1",
    selectedChannelVersion: 3,
    crossProjectAttentionCount: 0,
    committed: [],
    provisional: [],
    phases: [],
    now: "2026-07-24T12:00:00.000Z",
    brief: {
      projectId: "project-1",
      asOf: "2026-07-24T12:00:00.000Z",
      segments: [],
      dropped: [],
      stale: false,
    },
    intervention: { outcome: { status: "idle" } },
    availableInterventions: [],
    dashboard: { cards: [], queue: [], totalAttentionCount: 0 },
  };
}
