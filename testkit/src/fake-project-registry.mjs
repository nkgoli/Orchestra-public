/** Project and roster builders supply stable identities without starting agents. */

/** Build overridable project definitions and team layouts for registry tests. */
export class FakeProjectRegistryFactory {
  /** Build one Manager and a variable number of Consultants; invalid sizes remain available for negative tests. */
  teamOfSize(size) {
    const members = Array.from({ length: size }, (_, index) => ({
      id: `agent-${index + 1}`,
      name: index === 0 ? "Manager" : `Agent ${index + 1}`,
      role: index === 0 ? "Manager" : "Consultant",
      color: "#7ea8ee",
    }));
    return {
      ...(members[0] === undefined ? {} : { manager: members[0] }),
      consultants: members.slice(1),
    };
  }

  /** Return a fixed local project and default team with shallow overrides. */
  project(overrides = {}) {
    return {
      id: "project-1",
      name: "Project One",
      organization: "Local",
      environment: "Development",
      dataClassification: "local",
      definitionSchemaVersion: 1,
      team: this.team(),
      ...overrides,
    };
  }

  /** Return a fixed manager/consultant pair with shallow overrides. */
  team(overrides = {}) {
    return {
      manager: {
        id: "agent:maya",
        name: "Maya",
        role: "Project Manager",
        color: "#7ea8ee",
        runtimeKind: "codex-cli",
      },
      consultants: [
        {
          id: "agent:eli",
          name: "Eli",
          role: "Software Engineer",
          color: "#69d4a0",
        },
      ],
      ...overrides,
    };
  }
}
