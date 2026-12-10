/** Deterministic shared-plan fixtures (ADR-311/312): a small game plan, a You task with choices, board edits, a phase review and a delegation filed under a phase. */

const CAST = [
  ["ash", "Ash, the ember knight"],
  ["moss", "Moss, the merchant"],
  ["slime", "Cinder slime"],
  ["bishop", "The Hollow Bishop"],
  ["wyrm", "Queen Emberwyrm"],
];

/** Plan edits, submissions and delegations for domain, service, tool and view tests. */
export class FakeProjectPlanFactory {
  /** The Agent's Phase 0 draft for a small game: a goal, three later phases and a one-page design task. */
  gamePlanOps(overrides = []) {
    return [
      { op: "setGoal", goal: "A cozy pixel dungeon crawler for short evening sessions.",
        guardrails: ["Windows first", "Pixel art at 32x32"] },
      { op: "addTask", stageId: "phase-0", id: "design", title: "One-page game design", owner: "team",
        doneWhen: "Fantasy, three pillars, core loop, win and lose conditions" },
      { op: "addStage", id: "mechanics", title: "Play mechanics", goal: "Find the fun with greybox prototypes.",
        doneWhen: ["You have played the prototypes and chosen one"] },
      { op: "addStage", id: "features", title: "App features", doneWhen: ["You approve the feature scope and the slice"] },
      { op: "addStage", id: "build", title: "Game implementation", doneWhen: ["Every must-have feature is playable in Preview"] },
      { op: "addTask", stageId: "mechanics", id: "prototypes", title: "Build three greybox prototypes", owner: "team" },
      { op: "addTask", stageId: "mechanics", id: "pick", title: "Play them and pick one", owner: "you", after: ["prototypes"] },
      ...structuredClone(overrides),
    ];
  }

  /**
   * ADR-359: a plan whose Art and Backend phases both come after Phase 0 alone, so they run side by
   * side once it is approved, and whose Release comes after both.
   */
  parallelPlanOps() {
    return [
      { op: "setGoal", goal: "A cozy pixel dungeon crawler for short evening sessions." },
      { op: "addStage", id: "art", title: "Art", after: [], doneWhen: ["Every sprite is drawn"] },
      { op: "addStage", id: "backend", title: "Backend", after: [], doneWhen: ["Saves and scores work"] },
      { op: "addStage", id: "release", title: "Release", after: ["art", "backend"], doneWhen: ["An installable build"] },
      { op: "addTask", stageId: "art", id: "sprites", title: "Draw the sprites", owner: "team" },
      { op: "addTask", stageId: "backend", id: "saves", title: "Save games", owner: "team" },
      { op: "addTask", stageId: "backend", id: "pick-store", title: "Pick the save store", owner: "you", choices: ["Local file", "Cloud"] },
    ];
  }

  /** One planned character sheet per cast member, each after the one-page design. */
  characterTaskOps(stageId = "phase-0") {
    return CAST.map(([id, title]) => ({ op: "addTask", stageId, id: `${id}-sheet`, title, owner: "team", after: ["design"] }));
  }

  /** A You task that offers the human three art styles to pick from. */
  choiceTaskOps(stageId = "phase-0") {
    return [{ op: "addTask", stageId, id: "art-style", title: "Pick the art style", owner: "you",
      doneWhen: "One style for every sprite", choices: ["Cozy pastel", "Dark fantasy", "Retro 8-bit"] }];
  }

  /** The human's board edits: rename the prototypes and hand them to the Agent, then list the pick first. */
  boardEditOps() {
    return [
      { op: "updateTask", taskId: "prototypes", title: "Greybox prototypes", owner: "agent" },
      { op: "moveTask", taskId: "pick", stageId: "mechanics", before: "prototypes" },
    ];
  }

  /** ADR-311 step 4: the edit that starts a plan from a built-in playbook. */
  playbookOps(playbookId = "game") {
    return [{ op: "applyPlaybook", playbookId }];
  }

  /** The Agent's honest review of a phase, with one criterion check and its artifacts. */
  stageSubmission(overrides = {}) {
    return {
      stageId: "phase-0",
      summary: "The cast, the style and the later phases are ready for your review.",
      criteria: [{ criterion: "You approve the plan: the goal, the phases and their tasks.", met: true, note: "" }],
      artifacts: ["docs/design.md", "characters/"],
      ...structuredClone(overrides),
    };
  }

  /** The delegate_work arguments that file one character sheet per cast member under a phase. */
  characterDelegation(stageId = "phase-0", profileId = "artist", overrides = {}) {
    return {
      title: "Character sheets",
      objective: "One character sheet for each character in the agreed cast.",
      stageId,
      assignments: CAST.map(([ref, title]) => ({
        ref, profileId, kind: "design", artifactPolicy: "workspaceChanges", title,
        planTaskId: `${ref}-sheet`, paths: [`characters/${ref}.md`],
        instructions: `Write characters/${ref}.md with the look and a short story, and three sprite poses.`,
        acceptanceCriteria: ["Matches the one-page design's tone", "Three poses at 32x32"],
        evidenceRequirements: ["The committed files"],
      })),
      ...structuredClone(overrides),
    };
  }
}
