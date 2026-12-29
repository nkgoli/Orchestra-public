/** Preserve explicit human tool directions as scoped data for related creative assignments.
 * A direction cannot grant a tool, approve an asset, or authorize installation or spending.
 */
import { creativeKinds } from "./creative-guidance.js";
import type { ReviewedAssetBinding } from "./reviewed-asset.js";

export type CreativeRequirement = {
  readonly tool: string;
  readonly scope: string;
  readonly mode: "require" | "avoid";
  /** Human-named subjects in the current room, recomputed on edit, rename and removal. */
  readonly aliases?: readonly string[];
};

/** Subjects come from an assignment's immutable asset pins. They identify work, never grant approval. */
export type CreativeSubject = {
  readonly assetId: string;
  readonly revision: number;
  readonly medium: string;
  readonly words: readonly string[];
};

// A specific subject inherits a broader tool choice, never the reverse. Project names come
// from human naming statements or exact asset bindings, never a global name dictionary.
const families = new Map<string, string>();
for (const [family, members] of Object.entries({
  fish: ["koi", "minnow", "carp", "goldfish", "trout", "salmon", "guppy", "angelfish", "catfish", "clownfish"],
  turtle: ["terrapin", "tortoise"], dog: ["puppy", "retriever", "labrador", "beagle", "poodle"],
  cat: ["kitten", "tabby"], bird: ["sparrow", "finch", "parrot", "robin", "owl", "eagle"],
  boat: ["yacht", "canoe", "kayak", "sailboat", "speedboat"], car: ["sedan", "coupe", "convertible", "hatchback"],
  tree: ["oak", "willow", "maple", "pine"], flower: ["rose", "tulip", "lotus", "daisy"],
})) {
  families.set(family, family);
  for (const member of members) families.set(member, family);
}

/** Keep only explicit, one-word names from the latest human statements. A correction can
 * move a name to a different subject or remove it. Unresolved references stay unresolved. */
function rememberName(clause: string, names: Map<string, string>) {
  const rename = clause.match(/^(?:please )?rename ([a-z]{2,24}) to ([a-z]{2,24})$/u);
  if (rename) {
    const subject = names.get(rename[1]!) ?? rename[1]!;
    names.delete(rename[1]!);
    names.set(rename[2]!, subject);
    return;
  }
  const removed = clause.match(/^([a-z]{2,24}) is (?:not|no longer) (?:a |an |the |our )?([a-z]{2,24})$/u);
  if (removed) {
    const prior = names.get(removed[1]!);
    if (prior && (prior === removed[2] || families.get(prior) === removed[2])) names.delete(removed[1]!);
    return;
  }
  const named = clause.match(/\b([a-z]{2,24}) (?:called|named) ([a-z]{2,24})\b/u) ??
    clause.match(/^(?:please )?(?:name|call) (?:the )?([a-z]{2,24}) ([a-z]{2,24})$/u);
  const stated = clause.match(/^([a-z]{2,24}) is (?:now )?(?:a |an |the |our )?([a-z]{2,24})$/u);
  const name = named?.[2] ?? stated?.[1];
  const subject = named?.[1] ?? stated?.[2];
  if (!name || !subject || filler.has(name) || catalog.has(name) || name === subject) return;
  if (named || families.has(subject) || (names.has(name) && / is (?:now )?(?:a|an|the|our) /u.test(clause))) {
    names.set(name, singular(subject));
  }
}

/** Resolve only pinned bytes. Treat filenames and labels as matching terms, never as new
 * directions. An unambiguous origin title helps with opaque filenames such as Kaede.glb. */
export function linkedCreativeSubjects(
  pins: readonly ReviewedAssetBinding[],
  assets: readonly { readonly id: string; readonly name: string; readonly revisions: readonly {
    readonly revision: number; readonly sha256: string; readonly path: string; readonly workItemId: string;
  }[] }[],
  titles: ReadonlyMap<string, string>,
): readonly CreativeSubject[] {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  return pins.flatMap(pin => {
    const asset = byId.get(pin.assetId);
    const source = asset?.revisions.find(v => v.revision === pin.revision && v.sha256 === pin.sha256);
    if (!asset || !source || !titles.has(source.workItemId) || pin.format === "studio") return [];
    const medium = !pin.format ? "3d" : pin.format === "mp4" ? "video" :
      pin.format === "wav" || pin.format === "ogg" ? "audio" : "art";
    const label = asset.name + " " + source.path.split("/").at(-1)!.replace(/\.[^.]+$/u, "");
    const words = new Set((label.toLowerCase().match(/[a-z]+/gu) ?? []).map(singular));
    if (![...words].some(word => families.has(word))) {
      const title = titles.get(source.workItemId)?.toLowerCase() ?? "";
      const familyWords = new Set((title.match(/[a-z]+/gu) ?? []).map(singular).filter(word => families.has(word)));
      if (familyWords.size === 1) words.add([...familyWords][0]!);
    }
    return [{ assetId: pin.assetId, revision: pin.revision, medium, words: [...words] }];
  });
}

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
  const aliases = new Map<string, string>();
  for (const message of messages) {
    if (!hasTool.test(message) && !/\b(?:named|called|name|call|rename|is)\b/iu.test(message)) continue;
    const text = normalize(message.replace(/```[\s\S]*?```|https?:\/\/\S+|^[ \t]*>.*/gmu, " "))
      .replace(replacement, "use $2 instead of $1");
    for (const raw of text.split(/[;\n!]|[.](?!js\b)|(?<=\?)|\bbut\b/u)) {
      const clause = raw.trim();
      if (!clause || clause.endsWith("?") || /^(?:how|what|why|did|does|should|do we|do you)\b/u.test(clause) || qualified.test(clause)) continue;
      rememberName(clause, aliases);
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
        // In "a room with a chair modeled in Blender" the authoring direction
        // belongs to the chair, even if the room and its contents are separate Tasks.
        const authored = /\b(?:made|built|modelled|modeled|sculpted|drawn|painted|created|authored|animated|rendered) (?:in|with|using)$/u.test(before)
          ? before.split(/\bwith\s+(?=.+\s+(?:in|with|using)$)/u).at(-1) : undefined;
        const target = subject ?? authored ?? (/\S\s+(?:in|with|without|using|via)$/u.test(left) && (creation.test(left) || direction.test(before))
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
  return [...saved.values()].map(rule => {
    const applicable = [...aliases].filter(([, subject]) => subject === rule.scope || families.get(subject) === rule.scope)
      .map(([alias]) => alias);
    return applicable.length ? { ...rule, aliases: applicable } : rule;
  });
}

/** Select only directions relevant to this assignment. Named exceptions take precedence
 * over a general preference, even if a later Task no longer repeats the original tool name.
 */
export function applicableCreativeRequirements(requirements: readonly CreativeRequirement[], taskText: string,
  subjects: readonly CreativeSubject[] = []): readonly CreativeRequirement[] {
  if (!requirements.length) return [];
  const text = normalize(taskText);
  const media = new Set<string>(creativeKinds(text));
  if ([...media].some(kind => !(kind in tools))) media.add("studio");
  if (!media.size && /\b(?:api|database|schema|server|tests?|readme|data models?|component|parser|loader|upload|download|error|buttons?|settings|login|migration|records?)\b/u.test(text)) return [];
  const words = new Set(text.match(/[a-z]+/gu)?.map(singular));
  // Keep each pinned revision separate. An exception for one asset must not cancel
  // another asset's family rule when both are part of a single assignment.
  const groups = subjects.filter(item => !media.size || media.has(item.medium));
  if (!media.size) for (const item of groups) media.add(item.medium);
  for (const item of groups) for (const word of item.words) words.delete(word);
  const selected = new Set<CreativeRequirement>();
  for (const group of [...groups, { words: [...words], medium: undefined }]) {
    const matches = requirements.flatMap(rule => {
      const { tool, scope } = rule;
      const medium = catalog.get(tool.toLowerCase())?.medium;
      if (!medium || (group.medium && group.medium !== medium)) return [];
      const audio = tool === "FFmpeg" && media.has("audio") && !media.has("video");
      if (!audio && media.size && !media.has(medium)) return [];
      const global = scope === medium && media.has(medium) || audio && scope === "audio";
      const named = group.words.includes(scope) || rule.aliases?.some(alias => group.words.includes(alias));
      const family = group.words.some(word => families.get(word) === scope);
      return named || family || global ? [{ rule, global }] : [];
    });
    for (const { rule, global } of matches) {
      if (matches.some(other => other.rule.tool === rule.tool && other.rule !== rule &&
          (global || families.get(other.rule.scope) === rule.scope || rule.aliases?.includes(other.rule.scope)))) continue;
      if (global && !group.medium && groups.length) continue;
      selected.add(rule);
    }
  }
  return requirements.filter(rule => selected.has(rule));
}
