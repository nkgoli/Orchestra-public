/**
 * Project-specific checkpoints and requests for Design artifacts. The suggested type
 * is just a starting point for the human. It grants no tools or permissions.
 */
export type JourneyKind = "game" | "app" | "website" | "video" | "model" | "research";
export type JourneyMode = "guided" | "oneShot";

interface JourneyProfile {
  readonly label: string;
  /** Mind map, initial concept, optional detail, plan, execution and verification. */
  readonly stages: readonly [string, string, string, string, string];
  readonly design: string;
  readonly details: string;
  readonly verify: string;
}

const profiles: Readonly<Record<JourneyKind, JourneyProfile>> = {
  game: {
    label: "Game", stages: ["Mind map", "Art direction", "Game assets", "Build plan", "Playtest"],
    design: "Save an original game concept as a project Design. Show one representative gameplay scene, player goal, controls, visual style and scale. Avoid web layouts and website templates.",
    details: "Extend the same Design with the player, environment and level details the game needs. Show how movement, obstacles and feedback work in a playable scene.",
    verify: "Play through the core loop in a local preview and check controls, progression, failure and restart. Report any untested paths.",
  },
  app: {
    label: "App", stages: ["Mind map", "Look", "Screens", "Feature tree", "Build"],
    design: "Save the primary screen as a project Design for the intended device and user workflow.",
    details: "Extend the Design with the rest of the essential screens, navigation and empty or error states.",
    verify: "Run the app locally and check the main user flow, error handling and accessibility.",
  },
  website: {
    label: "Website", stages: ["Mind map", "Visual style", "Pages", "Site plan", "Preview"],
    design: "Save the site's home page as a project Design with navigation, brand direction, hierarchy and primary action.",
    details: "Extend the Design with the key pages in the sitemap, including navigation and responsive layouts.",
    verify: "Preview the website locally on desktop and phone, testing navigation, forms, keyboard access and links.",
  },
  video: {
    label: "Video", stages: ["Mind map", "Storyboard", "Shot list", "Production plan", "Final cut"],
    design: "Save a storyboard as a project Design. Show the key frames, story beats, target length and audience in sequence.",
    details: "Add a timed shot list to the storyboard Design with framing, narration, captions, audio cues and transitions as relevant.",
    verify: "Render and review the private video from start to finish. Check timing, captions, audio and transitions. Distinguish measured checks from human review.",
  },
  model: {
    label: "3D model", stages: ["Mind map", "Concept", "Materials", "Modeling plan", "3D preview"],
    design: "Save a 3D concept sheet as a project Design with reference views, proportions, scale and intended use.",
    details: "Extend the same Design with material samples, lighting, mesh details and the views needed for inspection.",
    verify: "Open the exported model in a local viewer. Inspect its scale, geometry and materials from several angles and flag any missing assets.",
  },
  research: {
    label: "Research", stages: ["Mind map", "Scope", "Sources", "Research plan", "Report"],
    design: "Save a research outline as a project Design. Show the central question, scope, exclusions and the intended reader's decision.",
    details: "Add an evidence matrix to the Design with candidate sources, methods, potential bias and gaps. Label assumptions and unverified claims.",
    verify: "Check the report's material claims against the cited sources, resolve conflicts where possible and call out remaining uncertainty.",
  },
};

/** Reject corrupt saved values and inherited object keys. */
export function isJourneyKind(value: unknown): value is JourneyKind {
  return typeof value === "string" && Object.hasOwn(profiles, value);
}

/** The guide and the Manager use the same names and outcomes for a project. */
export function journeyProfile(kind: JourneyKind): JourneyProfile {
  return profiles[kind];
}

/** Only conventional app and website designs use the shared screen template catalog. */
export function isScreenProject(kind: JourneyKind): kind is "app" | "website" {
  return kind === "app" || kind === "website";
}

// Prefer the first named deliverable, e.g. a website about games or a video about research.
// Match specific compound names before single words so a video game still gets a playtest.
const hints: readonly [JourneyKind, RegExp][] = [
  ["game", /\b(?:video[ -]?games?|games?|platformer|puzzle|roguelike|racing sim|rpg|endless runner)\b/i],
  ["website", /\b(?:web[ -]?(?:sites?|pages?)|landing page|home ?page|blog|portfolio site|online shop|storefront)\b/i],
  ["app", /\b(?:apps?|applications?|dashboard|tool|widget|software)\b/i],
  ["video", /\b(?:videos?|animation|animate|movie|short film|explainer|documentary|screencast)\b/i],
  ["model", /\b(?:3[ -]?d (?:model|object|asset|scene|sculpture|render|globe|character)|model in 3[ -]?d|mesh|glb|gltf|blender model)\b/i],
  ["research", /\b(?:research|investigate|literature review|study|analysis|report|white paper|compare)\b/i],
];

/** Suggest a route locally while typing. An unrecognized brief keeps the familiar app flow. */
export function inferJourneyKind(brief: string): JourneyKind {
  let first = Infinity;
  // A tool can describe one part of a game, site or video. Suggest a standalone
  // model for "make a turtle in Blender" only when no deliverable takes priority.
  let kind: JourneyKind = /\b(?:3[ -]?d|(?:in|with|using|use) blender|blender (?:artifacts?|assets?|models?|scenes?|renders?|files?))\b|\.blend\b/i.test(brief)
    ? "model" : "app";
  for (const [candidate, pattern] of hints) {
    const index = brief.search(pattern);
    if (index >= 0 && index < first) {
      first = index;
      kind = candidate;
    }
  }
  return kind;
}
