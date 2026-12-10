/**
 * ADR-311 step 4: built-in playbooks. Each is a list of phases, starting with Phase 0
 * Planning, with done-when criteria and planned tasks, sized to the plan's limits. Copying
 * one into a plan only plans work: it files nothing, orders no Task and names no profile or
 * model (PM-125). The Agent adapts the copy to the goal with the human. ADR-405: a new product's mind map and designs come
 * before its plan, so the Game, App and Research report playbooks plan from them and build the designed screens.
 */
import type { ProjectPlanEditOp, ProjectPlanOwner } from "./project-plan.js";

export interface ProjectPlaybookTask {
  readonly id: string;
  readonly title: string;
  readonly owner: ProjectPlanOwner;
  readonly doneWhen: string;
  readonly after?: readonly string[];
}

export interface ProjectPlaybookPhase {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly doneWhen: readonly string[];
  readonly tasks: readonly ProjectPlaybookTask[];
}

export interface ProjectPlaybook {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  /** The first phase fills Phase 0 Planning; the others follow it. */
  readonly phases: readonly ProjectPlaybookPhase[];
}

const GAME: ProjectPlaybook = {
  id: "game", title: "Game",
  summary: "Plan a game from its mind map and designs, then prototype, build and polish it, with a playable Preview at each step.",
  phases: [
    // ADR-405: the style is chosen in the designs, before the plan.
    { id: "phase-0", title: "Planning",
      goal: "Agree the game on one page from the mind map and the designs: the player fantasy, the core loop, the cast and the style, and which assumptions to prototype first.",
      doneWhen: ["You approve the plan: the design, the cast, the style and the phases."],
      tasks: [
        { id: "game-design", title: "One-page design", owner: "team", doneWhen: "Fantasy, three pillars, core loop, win and lose, scope, from the mind map" },
        { id: "character-sheets", title: "Character sheets", owner: "team", doneWhen: "One sheet per character: look, role and a short story" },
        { id: "risky-assumptions", title: "Riskiest assumptions", owner: "agent", doneWhen: "The assumptions the Phase 1 prototypes will test" },
      ] },
    { id: "play-mechanics", title: "Play mechanics",
      goal: "Test the riskiest assumptions with two or three small greybox prototypes in Preview, then refine the one you pick.",
      doneWhen: ["You have played the prototypes and picked a direction.", "The core loop is playable in Preview for a few minutes.",
        "Its tuning values are recorded."],
      tasks: [
        { id: "greybox-prototypes", title: "Greybox prototypes", owner: "team", doneWhen: "Two or three prototypes in Preview, each with a playtest note" },
        { id: "pick-prototype", title: "Play them and pick one", owner: "you", doneWhen: "Play each prototype in Preview and pick the direction",
          after: ["greybox-prototypes"] },
        { id: "refine-core-loop", title: "Refine the core loop", owner: "team", doneWhen: "The picked prototype plays for a few minutes; tuning saved",
          after: ["pick-prototype"] },
      ] },
    { id: "app-features", title: "App features",
      goal: "Decide what the full game includes around the core loop: features, progression, screens and style, and define a vertical slice.",
      doneWhen: ["You approve the feature scope and the vertical slice."],
      tasks: [
        { id: "feature-list", title: "Prioritized feature list", owner: "team", doneWhen: "Must, should and could features with progression and content" },
        { id: "feature-screens", title: "Designs for menus and HUD", owner: "team", doneWhen: "Menus, HUD, settings and saves as screens of the game's design" },
        { id: "style-guide", title: "Art and audio style guide", owner: "team", doneWhen: "Sprite rules, sound and music direction, matching the designs" },
        { id: "technical-plan", title: "Technical plan", owner: "agent", doneWhen: "Architecture, tools and risks for the slice" },
        { id: "vertical-slice-scope", title: "Vertical slice definition", owner: "agent", doneWhen: "What the slice includes and how it is judged done" },
      ] },
    { id: "game-build", title: "Game implementation",
      goal: "Build the vertical slice first, then the content in later rounds, with tests for the game rules. Every round ends with a Preview build.",
      doneWhen: ["Every must-have feature is playable in Preview.", "No blocking defect remains.",
        "The game rules have tests, and known issues are listed."],
      tasks: [
        { id: "vertical-slice", title: "Vertical slice", owner: "team", doneWhen: "The slice is playable end to end in Preview" },
        { id: "content", title: "Content", owner: "team", doneWhen: "The must-have levels, characters and items are in the build", after: ["vertical-slice"] },
        { id: "rules-tests", title: "Tests for the game rules", owner: "team", doneWhen: "Scoring, win and lose, and progression rules have tests" },
        { id: "playtest", title: "Playtest the build", owner: "you", doneWhen: "Play the Preview build and note what feels wrong", after: ["vertical-slice"] },
        { id: "known-issues", title: "Known-issues list", owner: "agent", doneWhen: "Open defects, each with its severity", after: ["content"] },
      ] },
    { id: "polish", title: "Polish",
      goal: "Optional: feedback effects and sound, balance, performance, accessibility, a tutorial and packaging.",
      doneWhen: ["You sign off."],
      tasks: [
        { id: "effects-and-sound", title: "Effects and sound", owner: "team", doneWhen: "Hit, pickup and menu feedback with sound" },
        { id: "balance", title: "Balance and performance", owner: "team", doneWhen: "Tuned difficulty and a steady frame rate on the target device" },
        { id: "accessibility", title: "Accessibility and tutorial", owner: "team", doneWhen: "Remappable input, readable text and a first-play tutorial" },
        { id: "packaging", title: "Packaging", owner: "team", doneWhen: "An installable build with its icon and store text" },
      ] },
  ],
};

const APP: ProjectPlaybook = {
  id: "app", title: "App",
  summary: "Plan and build a software app from its mind map and designs, then release it, with a Preview at each step.",
  phases: [
    // ADR-405: the mind map holds the brief and the flows, and the designs are the clickable screens, so the plan builds them.
    { id: "phase-0", title: "Planning",
      goal: "Plan the first release from the mind map and the designs: the screens it includes, the technical approach and the phases.",
      doneWhen: ["You approve the plan: the release's screens, the approach and the phases."],
      tasks: [
        { id: "screens-to-build", title: "Screens to build", owner: "agent", doneWhen: "Each designed screen with the phase and task that build it" },
        { id: "technical-approach", title: "Technical approach", owner: "agent", doneWhen: "Stack, data model, integrations and main risks" },
        { id: "first-release", title: "Confirm the first release", owner: "you", doneWhen: "Confirm which designed screens the first release includes",
          after: ["screens-to-build"] },
      ] },
    { id: "core-build", title: "Core build",
      goal: "Build the designed screens and their flows end to end, with real data, validation and tests. Every round ends with a Preview build.",
      doneWhen: ["Each designed screen works end to end in Preview.", "Tests cover the core logic and flows.", "No blocking defect remains."],
      tasks: [
        { id: "data-model", title: "Data model and storage", owner: "team", doneWhen: "Schema, storage and migrations for the core flows" },
        { id: "designed-screens", title: "Designed screens end to end", owner: "team", doneWhen: "Screen built from its design with real data. Builder tests main flow in Preview.",
          after: ["data-model"] },
        { id: "automated-tests", title: "Automated tests", owner: "team", doneWhen: "Unit tests for the logic and a test per core flow", after: ["data-model"] },
        { id: "try-build", title: "Try the build", owner: "you", doneWhen: "Use each screen in Preview and note what to change", after: ["designed-screens"] },
      ] },
    { id: "release", title: "Release",
      goal: "Make it ready to ship: error and empty states, accessibility, performance, a security review, docs and packaging.",
      doneWhen: ["You sign off on the release.", "Setup docs and release notes exist."],
      tasks: [
        { id: "error-states", title: "Error and empty states", owner: "team", doneWhen: "Every screen handles errors, loading and no data" },
        { id: "accessibility-performance", title: "Accessibility and performance", owner: "team",
          doneWhen: "Keyboard, screen reader and contrast checks; a fast first load" },
        { id: "security-review", title: "Security review", owner: "team", doneWhen: "Inputs, secrets, permissions and dependencies reviewed" },
        { id: "docs-and-notes", title: "Docs and release notes", owner: "team", doneWhen: "A setup guide, user help and release notes" },
        { id: "packaging", title: "Packaging", owner: "team", doneWhen: "An installable or deployable build" },
      ] },
  ],
};

const RESEARCH_REPORT: ProjectPlaybook = {
  id: "research-report", title: "Research report",
  summary: "Answer a question with cited evidence: map the question, gather sources, analyze them and write the report.",
  phases: [
    // ADR-405: a report has no screens, so it plans from the question's mind map alone.
    { id: "phase-0", title: "Planning",
      goal: "Agree the question from its mind map: who will read the report and what they will decide with it, the scope and the sources to use.",
      doneWhen: ["You approve the plan: the questions, the scope and the phases."],
      tasks: [
        { id: "research-questions", title: "Research questions", owner: "agent", doneWhen: "The main question and three to five sub-questions, from the mind map" },
        { id: "audience-and-scope", title: "Audience and scope", owner: "agent", doneWhen: "Who reads it, what it informs and what is out of scope" },
        { id: "source-plan", title: "Source plan", owner: "team", doneWhen: "Where the evidence comes from and how sources are judged" },
        { id: "confirm-questions", title: "Confirm the questions", owner: "you", doneWhen: "Confirm or change the questions and the scope",
          after: ["research-questions"] },
      ] },
    { id: "evidence", title: "Gather evidence",
      goal: "Collect sources for each sub-question and summarize what they say, with citations.",
      doneWhen: ["Each sub-question has cited evidence.", "Gaps and conflicting sources are listed."],
      tasks: [
        { id: "source-list", title: "Annotated source list", owner: "team", doneWhen: "Each source with its citation, summary and reliability" },
        { id: "evidence-notes", title: "Evidence notes", owner: "team", doneWhen: "Cited notes per sub-question, with quotes and data", after: ["source-list"] },
        { id: "gaps-and-conflicts", title: "Gaps and conflicts", owner: "agent", doneWhen: "What the evidence leaves open and where sources disagree",
          after: ["evidence-notes"] },
      ] },
    { id: "findings", title: "Findings",
      goal: "Turn the evidence into findings, each with its support and confidence, and an outline of the report.",
      doneWhen: ["You approve the findings and the report outline."],
      tasks: [
        { id: "key-findings", title: "Key findings", owner: "team", doneWhen: "Each finding with its evidence and a confidence level" },
        { id: "report-outline", title: "Report outline", owner: "agent", doneWhen: "The sections, the argument and where each finding goes", after: ["key-findings"] },
        { id: "review-findings", title: "Review the findings", owner: "you", doneWhen: "Challenge or accept each finding", after: ["key-findings"] },
      ] },
    { id: "report", title: "Write the report",
      goal: "Write the report, check every claim against its source and revise it with you.",
      doneWhen: ["Every claim is cited and checked against its source.", "You sign off on the final report."],
      tasks: [
        { id: "first-draft", title: "First draft", owner: "team", doneWhen: "The full report, following the approved outline" },
        { id: "fact-check", title: "Fact check", owner: "team", doneWhen: "Every claim traced to a cited source", after: ["first-draft"] },
        { id: "read-draft", title: "Read the draft", owner: "you", doneWhen: "Note what to change, cut or explain better", after: ["first-draft"] },
        { id: "executive-summary", title: "Executive summary", owner: "team", doneWhen: "One page with the answer, key findings and limits", after: ["first-draft"] },
        { id: "final-report", title: "Final report", owner: "team", doneWhen: "The revised report with its summary and sources", after: ["fact-check", "read-draft"] },
      ] },
  ],
};

/**
 * ADR-355: code the human already has, from a folder opened as the project. Phase 0 maps it before
 * anything changes: subagents survey the code and its build and tests in place, the Agent draws the
 * architecture and key flows with the diagram tools, and the human chooses the first change.
 */
const EXISTING_CODE: ProjectPlaybook = {
  id: "existing-code", title: "Existing code",
  summary: "Map code you already have into architecture and flow diagrams, check how it builds and tests, then plan and make its first change.",
  phases: [
    { id: "phase-0", title: "Planning",
      goal: "Map the code as it is: its parts and how they connect, the flows that matter, how it builds, runs and tests, and its risks. Then choose the first change together.",
      doneWhen: ["You approve the map: the architecture, the key flows and the first change."],
      tasks: [
        { id: "code-survey", title: "Code survey", owner: "team", doneWhen: "Languages, entry points, modules and dependencies, read from the code" },
        { id: "build-and-test-health", title: "Build and test health", owner: "team", doneWhen: "How it builds, runs and tests today, and what passes and what fails" },
        { id: "architecture-diagram", title: "Architecture diagram", owner: "agent",
          doneWhen: "The parts and how they connect, drawn with the diagram tools from the survey", after: ["code-survey"] },
        { id: "key-flows", title: "Key flows", owner: "agent", doneWhen: "Sequence diagrams of the two or three flows that matter most", after: ["code-survey"] },
        { id: "risks-and-gaps", title: "Risks and gaps", owner: "team", doneWhen: "Fragile areas, missing tests and outdated dependencies, and where they are",
          after: ["code-survey"] },
        { id: "choose-first-change", title: "Choose the first change", owner: "you", doneWhen: "Pick what to change first, from the map and the risks",
          after: ["architecture-diagram", "risks-and-gaps"] },
      ] },
    { id: "first-change", title: "First change",
      goal: "Make the change you chose, with tests, keeping what works today working.",
      doneWhen: ["The change works and its tests pass.", "The existing tests still pass.", "You accept the change."],
      tasks: [
        { id: "change-plan", title: "Change plan", owner: "agent", doneWhen: "The change split into Tasks, each with its checks" },
        { id: "build-change", title: "Build the change", owner: "team", doneWhen: "The change made with tests; the existing tests still pass", after: ["change-plan"] },
        { id: "try-change", title: "Try the change", owner: "you", doneWhen: "Try it in Preview or with the given steps; note what to adjust", after: ["build-change"] },
      ] },
    { id: "next-steps", title: "Next steps",
      goal: "Keep the map current and agree what comes next.",
      doneWhen: ["The diagrams match the code after the change.", "You agree the next goals."],
      tasks: [
        { id: "update-map", title: "Update the map", owner: "agent", doneWhen: "The diagrams match the code after the change" },
        { id: "roadmap", title: "Roadmap", owner: "agent", doneWhen: "The next goals in order, each with the phase it needs", after: ["update-map"] },
        { id: "agree-roadmap", title: "Agree the roadmap", owner: "you", doneWhen: "Accept, reorder or change the next goals", after: ["roadmap"] },
      ] },
  ],
};

/** The built-in playbooks, in the order they are offered. */
export const PROJECT_PLAYBOOKS: readonly ProjectPlaybook[] = Object.freeze([GAME, APP, RESEARCH_REPORT, EXISTING_CODE]);

/** A built-in playbook by id, or undefined. */
export function projectPlaybook(id: string): ProjectPlaybook | undefined {
  return PROJECT_PLAYBOOKS.find(playbook => playbook.id === id);
}

/** What each playbook offers, for choosing one: its phases by title and id, Phase 0 first; a plan may start at any of them. */
export function projectPlaybookCatalog(): readonly { readonly id: string; readonly title: string; readonly summary: string; readonly phases: readonly string[];
  readonly phaseIds: readonly string[] }[] {
  return PROJECT_PLAYBOOKS.map(({ id, title, summary, phases }) => ({ id, title, summary, phases: phases.map(phase => phase.title),
    phaseIds: phases.map(phase => phase.id) }));
}

/** The plan edits that copy a playbook into a plan holding only Phase 0: its criteria and tasks, then each later phase with its tasks. */
export function projectPlaybookOps(playbook: ProjectPlaybook): readonly ProjectPlanEditOp[] {
  const [planning, ...later] = playbook.phases;
  const tasks = (stageId: string, phase: ProjectPlaybookPhase): ProjectPlanEditOp[] => phase.tasks.map(task => ({
    op: "addTask", stageId, id: task.id, title: task.title, owner: task.owner, doneWhen: task.doneWhen,
    ...(task.after === undefined ? {} : { after: [...task.after] }) }));
  return [
    ...(planning === undefined ? [] : [{ op: "updateStage" as const, stageId: planning.id, goal: planning.goal, doneWhen: [...planning.doneWhen] },
      ...tasks(planning.id, planning)]),
    ...later.flatMap((phase): ProjectPlanEditOp[] => [
      { op: "addStage", id: phase.id, title: phase.title, goal: phase.goal, doneWhen: [...phase.doneWhen] }, ...tasks(phase.id, phase)]),
  ];
}
