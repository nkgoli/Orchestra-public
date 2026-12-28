/** Preserve explicit human tool directions as scoped data for related creative assignments.
 * A direction cannot grant a tool, approve an asset, or authorize installation or spending.
 */
import { creativeKinds } from "./creative-guidance.js";

export type CreativeRequirement = {
  readonly tool: string;
  readonly scope: string;
  readonly mode: "require" | "avoid";
};

const tools = {
  "3d": ["Blender", "Three.js", "Godot", "Babylon.js", "Unity", "Unreal Engine", "TripoSR", "3D Creation MCP"],
  video: ["FFmpeg", "HyperFrames", "Manim", "Video Creation MCP"],
  audio: ["Kokoro", "Audacity", "Audio Creation MCP"],
  art: ["Krita", "Inkscape", "Aseprite", "GIMP", "2D Art Creation MCP"],
  studio: ["Studio Creation MCP"],
};
const catalog = new Map(Object.entries(tools).flatMap(([medium, names]) =>
  names.map(tool => [tool.toLowerCase(), { tool, medium }] as const)));
const names = [...catalog.keys()].map(name => name.replace(".", "\\.")).join("|");
const toolPattern = new RegExp("\\b(?:" + names + ")\\b", "gu");
const hasTool = new RegExp(names + "|\\.blend\\b|(?:three|babylon)[ -]?js|art creation mcp|creative studio mcp", "iu");
const replacement = new RegExp("\\b(?:replace|switch from) (" + names + ") (?:with|to) (" + names + ")\\b", "gu");
const direction = /\b(?:use|using|must|should|require|want|needs?|requires?|via|asked for|switch to|stick to|keep|only)\b/u;
const creation = /\b(?:create|make|made|build|built|model|modelled|modeled|sculpt|draw|paint|render|generate|author|animate|edit|produce|deliver|provide|include|export)\b/u;
const exclusion = /\b(?:no|not|never|don['’]t|avoid|without|stop|skip|instead of|rather than|exclude|forbid|mustn['’]t)\b/u;
const release = /\b(?:optional|no longer required|not (?:required|needed|mandatory)|no longer (?:need|require)|(?:no|don['’]t|do not) need (?:for|to use)|(?:drop|remove|lift|cancel) (?:the )?(?:\w+ )?requirement)\b/u;
const qualified = /\b(?:maybe|might|can|perhaps|consider|could|possibly|prefer|if|wonder|example|may|would you|should we|versus|vs|or)\b/u;
const filler = new Set(("use using create make made build built model modeled modelled sculpt draw paint generate author animate edit produce deliver provide include export " +
  "also all any assets asset game games have into its keep local need new only our please project source needs must require requires made them these this those via want with work your required " +
  "files file format editable final standalone the must models mesh meshes object objects audio sounds sound video videos short music art images image illustration " +
  "visuals clip clips output everything every always instead everywhere geometry scenes scene should not dont never avoid stop without specifically require").split(" "));

const subjectEnd = /\b(?:except|instead|using|with|from|without|not|in|via|rather than)\b|(?:,|\band\b)\s*(?:please )?(?:do |don['’]t |never |use |avoid |keep |make |build |create )/u;

function singular(word: string): string {
  return word.replace(/ies$/u, "y").replace(/([^s])s$/u, "$1");
}

/** A scope is a subject token, never a copied sentence, path, quoted block or link. */
function subjects(text: string): string[] {
  const result: string[] = [];
  for (const item of text.split(/\band\b|,|&/u)) {
    if (!/^[a-z0-9\s'’-]+$/u.test(item)) continue;
    const word = item.match(/[a-z]+/gu)?.filter(part => part.length >= 3 && !filler.has(part)).at(-1);
    if (word && word.length <= 24) result.push(singular(word));
  }
  return result;
}

function normalize(text: string): string {
  return text.toLowerCase()
    .replace(/\b(three|babylon)[. -]?js\b/gu, "$1.js")
    .replace(/\b(?:2d )?art creation mcp\b/gu, "2d art creation mcp")
    .replace(/\bcreative studio mcp\b/gu, "studio creation mcp")
    .replace(/\.blend\b/gu, " in blender");
}

/** Recompute from the current room in chronological order. Newer directives override the
 * same scope. A general correction supersedes that tool's earlier per-asset directions.
 */
export function creativeRequirements(messages: readonly string[]): readonly CreativeRequirement[] {
  const saved = new Map<string, CreativeRequirement>();
  for (const message of messages) {
    if (!hasTool.test(message)) continue;
    const text = normalize(message.replace(/```[\s\S]*?```|https?:\/\/\S+|^[ \t]*>.*/gmu, " "))
      .replace(replacement, "use $2 instead of $1");
    for (const raw of text.split(/[;\n!]|[.](?!js\b)|(?<=\?)|\bbut\b/u)) {
      const clause = raw.trim();
      if (!clause || clause.endsWith("?") || /^(?:how|what|why|did|does|should|do we|do you)\b/u.test(clause) || qualified.test(clause)) continue;
      const matches = [...clause.matchAll(toolPattern)];
      const firstDirection = clause.search(direction);
      for (const [i, match] of matches.entries()) {
        const { tool, medium } = catalog.get(match[0])!;
        const prior = matches[i - 1];
        const left = clause.slice(prior ? prior.index + prior[0].length : 0, match.index).trim();
        const right = clause.slice(match.index + match[0].length, matches[i + 1]?.index).trim();
        const before = left.split(/,|\band\b/u).at(-1)!.trim();
        const clear = release.test(before + " " + match[0] + " " + right);
        const avoid = exclusion.test(before) || /^(?:is )?(?:forbidden|prohibited|not allowed|must not be used)\b/u.test(right);
        const namedAsset = creation.test(left) && (/\b(?:in|with)$/u.test(left) ||
          /^(?:assets?|models?|game|scene|sources?|files?|mcp|animation)\b/u.test(right));
        const joined = prior && /^(?:,|and)$/u.test(left) && firstDirection >= 0 && firstDirection < prior.index;
        if (!clear && !avoid && !direction.test(before) && !namedAsset && !joined &&
          !/^(?:is |must be )?(?:required|mandatory|only)\b/u.test(right) && !(before === "" && /^(?:for|to)\b/u.test(right))) continue;

        // Bind "make X in Blender" to X before considering downstream uses ("for the game").
        const next = matches[i + 1];
        const after = next && /^(?:and|instead of|rather than)$/u.test(right)
          ? clause.slice(next.index + next[0].length, matches[i + 2]?.index) : right;
        const subject = before.match(/^(.+?)\s+(?:needs?|requires?|must use|should use|must be (?:made|built) in)$/u)?.[1];
        const target = subject ?? (/\S\s+(?:in|with|without|using|via)$/u.test(left) && (creation.test(left) || direction.test(before))
          ? left.replace(/^(?:,|and\b)\s*/u, "").replace(/\b(?:must|should|need to|has to)\b.*$/u, "")
          : after.match(/\b(?:for|to|of)\s+(.+)/u)?.[1] ?? "");
        const focus = subjects(target.split(subjectEnd)[0]!);
        if (tool === "FFmpeg" && !focus.length && /\baudio\b/u.test(target)) focus.push("audio");
        const replaces = !avoid && /\binstead\b/u.test(right) && !/\binstead of\b/u.test(right);
        if (replaces && !focus.length) {
          const latest = [...saved.values()].reverse().find(item => catalog.get(item.tool.toLowerCase())!.medium === medium);
          if (latest) focus.push(latest.scope);
        }
        for (const scope of focus.length ? focus : [medium]) {
          const key = tool + ":" + scope;
          saved.delete(key);
          if (scope === medium || /\bonly (?:the )?\w+ (?:needs?|requires?|must use|should use)\b/u.test(before)) {
            for (const [id, previous] of saved) if (previous.tool === tool) saved.delete(id);
          }
          if (replaces) {
            for (const [id, previous] of saved) {
              if (previous.scope === scope && previous.mode === "require" && catalog.get(previous.tool.toLowerCase())!.medium === medium) saved.delete(id);
            }
          }
          if (!clear) saved.set(key, { tool, scope, mode: avoid ? "avoid" : "require" });
        }
      }
    }
  }
  return [...saved.values()];
}

/** Select only directions relevant to this assignment. Named exceptions take precedence
 * over a general preference, even if a later Task no longer repeats the original tool name.
 */
export function applicableCreativeRequirements(requirements: readonly CreativeRequirement[], taskText: string): readonly CreativeRequirement[] {
  if (!requirements.length) return [];
  const text = normalize(taskText);
  const words = new Set(text.match(/[a-z]+/gu)?.map(singular));
  const media = new Set<string>(creativeKinds(text));
  if ([...media].some(kind => !(kind in tools))) media.add("studio");
  if (!media.size && /\b(?:api|database|schema|server|tests?|readme|data models?|component|parser|loader|upload|download|error)\b/u.test(text)) return [];
  const applicable = requirements.filter(({ tool, scope }) => {
    const medium = catalog.get(tool.toLowerCase())?.medium;
    if (!medium) return false;
    if (tool === "FFmpeg" && media.has("audio") && !media.has("video")) return scope === "audio" || words.has(scope);
    if (media.size > 0 && !media.has(medium)) return false;
    return scope === medium ? media.has(medium) : words.has(scope);
  });
  return applicable.filter(({ tool, scope }) => scope !== catalog.get(tool.toLowerCase())?.medium ||
    !applicable.some(other => other.tool === tool && other.scope !== scope));
}
