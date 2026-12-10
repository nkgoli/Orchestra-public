/** Define presentation-only character assets and deterministic avatar selection without influencing agent authority or runtime choice. */

import type { WorkspaceAgentBinding } from "../core/project-registry.js";

export interface AgentCharacter {
  readonly id: string;
  readonly name: string;
  readonly defaultRole: string;
  readonly color: string;
  readonly personality: string;
  readonly imageUrl: string;
}

/**
 * A playful, low-noise cast. Character choice is presentation only: it never affects
 * runtime selection, assignment, authority, attention, or project facts (UI-155).
 */
export const AGENT_CHARACTERS: readonly AgentCharacter[] = [
  character(
    "mischief-manager",
    "Mischief Manager",
    "Project Manager",
    "#f49a91",
    "Schedules the chaos",
  ),
  character(
    "noodle-ninja",
    "Noodle Ninja",
    "Software Engineer",
    "#f1b45f",
    "Ships between snacks",
  ),
  character(
    "plot-twist",
    "Plot Twist",
    "Product Designer",
    "#d4cf64",
    "Overthinks usefully",
  ),
  character(
    "cookie-analyst",
    "Cookie Analyst",
    "Research Analyst",
    "#69d4a0",
    "Follows every crumb",
  ),
  character(
    "box-inspector",
    "Box Inspector",
    "Quality Engineer",
    "#62cad4",
    "Checks every corner",
  ),
  character(
    "shadow-toast",
    "ShadowToast",
    "Security Engineer",
    "#7ea8ee",
    "Finds the sneaky bits",
  ),
  character(
    "beep-boopster",
    "BeepBoopster",
    "Automation Engineer",
    "#a892ef",
    "Automates the boring stuff",
  ),
  character(
    "quack-professor",
    "Quack Professor",
    "Technical Writer",
    "#e28cb8",
    "Explains with authority",
  ),
  character(
    "noodle-ninja-compact",
    "NoodleNinja",
    "Frontend Engineer",
    "#ef8f79",
    "Sneaks past the bugs",
  ),
  character(
    "pudding-pop",
    "PuddingPop",
    "UX Researcher",
    "#eaa85d",
    "Adds a little sparkle",
  ),
  character(
    "bleep-bop",
    "BleepBop",
    "DevOps Engineer",
    "#c9bd4f",
    "Thumbs-up deploys",
  ),
  character(
    "pickle-scientist",
    "PickleScientist",
    "Research Scientist",
    "#85c85e",
    "Experiments boldly",
  ),
  character(
    "giggle-pixels",
    "GigglePixels",
    "UI Engineer",
    "#52c58a",
    "Makes pixels happy",
  ),
  character(
    "hmmm-guy",
    "HmmmGuy",
    "Systems Analyst",
    "#55c4b7",
    "Questions everything",
  ),
  character(
    "cocoa-nom-nom",
    "CocoaNomNom",
    "Customer Researcher",
    "#5ab8d6",
    "Powered by cocoa",
  ),
  character(
    "boosted-banana",
    "BoostedBanana",
    "Performance Engineer",
    "#6aa6e8",
    "Always at full speed",
  ),
  character(
    "sassy-socks",
    "SassySocks",
    "Communications Specialist",
    "#8b93ea",
    "Says the useful thing",
  ),
  character(
    "wobbly-wizard",
    "WobblyWizard",
    "Solutions Architect",
    "#a27fdf",
    "Conjures a workaround",
  ),
  character(
    "lazy-lizard",
    "LazyLizard",
    "Efficiency Engineer",
    "#bd76d5",
    "Optimizes for naps",
  ),
  character(
    "chill-pill",
    "ChillPill",
    "Release Engineer",
    "#d77bb8",
    "Keeps releases calm",
  ),
  character(
    "sir-borkington",
    "SirBorkington",
    "Developer Advocate",
    "#e27e98",
    "Fetches good ideas",
  ),
  character(
    "waddle-wink",
    "WaddleWink",
    "Support Engineer",
    "#ec9470",
    "Slides through blockers",
  ),
  character(
    "deal-with-it-tech",
    "DealWithItTech",
    "Incident Commander",
    "#daa652",
    "Handles the incident",
  ),
  character(
    "drama-llama",
    "DramaLlama",
    "Risk Analyst",
    "#b7b94f",
    "Spots brewing drama",
  ),
  character(
    "meow-mix",
    "MeowMix",
    "Community Manager",
    "#90c257",
    "Mixes charm with chaos",
  ),
  character(
    "nap-champ",
    "NapChamp",
    "Capacity Planner",
    "#63c278",
    "Schedules deep thought",
  ),
  character(
    "ctrl-alt-yolo",
    "Ctrl+Alt+Yolo",
    "Prototype Engineer",
    "#4fbd9a",
    "Prototypes fearlessly",
  ),
  character(
    "sir-barksalot",
    "Sir Barksalot",
    "Team Facilitator",
    "#4eb7b4",
    "Has thoughts, loudly",
  ),
  character(
    "boba-bandit",
    "Boba Bandit",
    "Product Analyst",
    "#58aed0",
    "Steals the last tapioca",
  ),
  character(
    "tiny-arms-club",
    "Tiny Arms Club",
    "Backend Engineer",
    "#6e9bdc",
    "Big plans, tiny arms",
  ),
  character(
    "sleepy-pixel",
    "Sleepy Pixel",
    "Accessibility Specialist",
    "#8788dd",
    "Not a morning agent",
  ),
  character(
    "ice-king",
    "Ice King",
    "Operations Lead",
    "#a076d3",
    "Keeps a cool backlog",
  ),
  character(
    "floaty-potato",
    "Floaty Potato",
    "Cloud Engineer",
    "#cb6eb0",
    "Keeps work afloat",
  ),
  character(
    "bubble-intelligence",
    "Bubble Intelligence",
    "Data Scientist",
    "#d97694",
    "Thinks outside the bubble",
  ),
  character(
    "pizza-astronaut",
    "Pizza Astronaut",
    "Integration Engineer",
    "#e48b77",
    "Delivers across space",
  ),
  character(
    "juice-hacker",
    "Juice Hacker",
    "Growth Engineer",
    "#d89d62",
    "100% chaos powered",
  ),
  character(
    "almost-genius",
    "Almost Genius",
    "Generalist Engineer",
    "#c0ad5a",
    "Perpetually at 99%",
  ),
  character(
    "whisker-ceo",
    "Whisker CEO",
    "Strategy Consultant",
    "#a5b75d",
    "Runs a tight catship",
  ),
  character(
    "good-boy-inc",
    "Good Boy Inc.",
    "Delivery Lead",
    "#83bb6b",
    "Delivers tail-waggingly",
  ),
  character(
    "404-motivation",
    "404 Motivation",
    "Support Specialist",
    "#63b886",
    "Motivation not found",
  ),
  character(
    "overcaffeinated",
    "Overcaffeinated",
    "Technical Lead",
    "#55b1a4",
    "Compiles before sunrise",
  ),
  character(
    "snack-thief",
    "Snack Thief",
    "Security Analyst",
    "#5aa9bf",
    "Audits every chip",
  ),
];

/** Prefer a recognized palette color, otherwise deterministically select an avatar from the agent ID. */
export function agentCharacterFor(
  agent: Pick<WorkspaceAgentBinding, "id" | "color">,
): AgentCharacter {
  return characterForColor(agent.color) ??
    AGENT_CHARACTERS[stableIndex(agent.id, AGENT_CHARACTERS.length)]!;
}

/** Find an exact catalog color after trimming and case normalization. */
export function characterForColor(color: string): AgentCharacter | undefined {
  const normalized = color.trim().toLowerCase();
  return AGENT_CHARACTERS.find(
    (candidate) => candidate.color.toLowerCase() === normalized,
  );
}

/** Suggest the Manager avatar or rotate consultant defaults by current consultant count. */
export function suggestedCharacter(
  responsibility: "manager" | "consultant",
  consultantCount: number,
): AgentCharacter {
  if (responsibility === "manager") return AGENT_CHARACTERS[0]!;
  return AGENT_CHARACTERS[(consultantCount % (AGENT_CHARACTERS.length - 1)) + 1]!;
}

/** Combine fixed character metadata with its bundled asset URL. */
function character(
  id: AgentCharacter["id"],
  name: string,
  defaultRole: string,
  color: string,
  personality: string,
): AgentCharacter {
  return {
    id,
    name,
    defaultRole,
    color,
    personality,
    imageUrl: new URL(`../assets/agent-characters/${id}.png`, import.meta.url).href,
  };
}

/** Fold Unicode code points into an unsigned rolling hash for stable catalog selection. */
function stableIndex(value: string, modulo: number): number {
  let hash = 0;
  for (const codePoint of value) hash = (hash * 31 + codePoint.codePointAt(0)!) >>> 0;
  return hash % modulo;
}
