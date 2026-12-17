/** ADR-360: how a design reads outside the service: in the app's Design mode, and in the Agent's and subagents' tools. */
import type { ProjectDesignSummary, ProjectDesignView } from "@orchestra/schemas/wire";
import { DEFAULT_ADJUSTABLE_LIMITS, PROJECT_DESIGN_CATALOG, PROJECT_DESIGN_COLORS, PROJECT_DESIGN_TEMPLATES, limitAmount, projectDesignEditCount, projectDesignHtmlScreen,
  projectDesignPictureSlots, projectDesignWarnings, resolveTaskDesignSkill, type AdjustableLimitsPort, type ProjectDesignPictureSlot, type ProjectDesignScreenEdit,
  type ProjectDesignBlock, type ProjectDesignBlockType, type ProjectDesignFocus, type ProjectPointedElement, type ProjectPreviewFocus, pointedElementNote, type ProjectDesignItemLink, type ProjectDesignListItem,
  type ProjectDesignSettings, type ProjectDesignState } from "../domain/index.js";
import type { ManagedWorkTaskContext } from "../ports/index.js";

type DesignWithDocument = ProjectDesignState & { readonly document: NonNullable<ProjectDesignState["document"]> };

// Read only the saved document. A theme, a screen name and empty layout wrappers
// are often saved together before the artist starts. They have no screen to show.
function pendingScreens(document: DesignWithDocument["document"]): string[] {
  const drawsBlock = ({ type, props }: ProjectDesignBlock): boolean => {
    if (type === "Spacer") return false;
    if (type === "Component") return document.components?.find(item => item.id === props["use"])?.content.some(drawsBlock) ?? false;
    if (type === "Stack" || type === "Card" || type === "Grid") {
      return !!props["image"] || (!!props["gradient"] && props["gradient"] !== "none") || !!props.content?.some(drawsBlock);
    }
    return true;
  };
  const pending: string[] = [];
  for (const screen of document.screens) {
    const ready = document.format === "html" ? drawsHtml(screen.html ?? "", document.css ?? "")
      : screen.content.some(drawsBlock) || screen.top?.some(drawsBlock) || screen.bottom?.some(drawsBlock);
    if (!ready) pending.push(screen.id);
  }
  return pending;
}

// The service has already canonicalized the markup. Count text, controls and
// artwork (including wordless SVG and CSS illustrations), never attribute text.
function drawsHtml(html: string, css: string): boolean {
  if (/<(?:img|input|button|select|textarea|meter|progress|path|circle|ellipse|rect|line|polygon|polyline)\b|<svg\b[^>]*\bdata-icon=/u.test(html)) return true;
  if (html.replace(/<[^>]*>|&(?:nbsp|#0*160|#x0*a0);|[\s\u200b\ufeff]/giu, "")) return true;
  const paint = /(?:background(?:-image)?|box-shadow|clip-path|content)\s*:/iu;
  if (/\bstyle="[^"]*(?:background(?:-image)?|box-shadow|clip-path|content)\s*:/iu.test(html)) return true;
  if (!css || !paint.test(css)) return false;
  // A shared stylesheet for a finished sibling must not fill an empty, labelled main.
  const classes = new Set([...html.matchAll(/\bclass="([^"]+)"/gu)].flatMap(match => match[1]!.split(/\s+/u)));
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!paint.test(rule[2]!)) continue;
    for (const name of rule[1]!.matchAll(/\.([\w-]+)/gu)) if (classes.has(name[1]!)) return true;
  }
  return false;
}

/** ADR-389: who saved a design, with the subagent's id when one did. */
function savedBy(state: ProjectDesignState): Pick<ProjectDesignView, "savedBy" | "savedByAgent"> {
  return { savedBy: state.savedBy.kind, ...(state.savedBy.kind === "subagent" ? { savedByAgent: state.savedBy.id } : {}) };
}

/** A design as the app draws it and agents read it: its document, revision, and who saved it when. ADR-404: an HTML design's format and stylesheet. */
export function projectDesignView(state: DesignWithDocument): ProjectDesignView {
  const { document } = state;
  const pending = pendingScreens(document);
  return JSON.parse(JSON.stringify({
    ...(pending.length ? { pendingScreens: pending } : {}),
    name: state.name, revision: state.version, title: document.title,
    ...(document.summary === undefined ? {} : { summary: document.summary }),
    ...(document.format === "html" ? { format: "html" } : {}),
    ...(document.wireframe === true ? { wireframe: true } : {}),
    tokens: document.tokens, ...(document.theme === undefined ? {} : { theme: document.theme }),
    ...(document.themeSuggestions === undefined ? {} : { themeSuggestions: document.themeSuggestions }),
    ...(document.css === undefined ? {} : { css: document.css }), screens: document.screens,
    ...(document.components === undefined ? {} : { components: document.components }),
    savedAt: state.savedAt, ...savedBy(state),
  })) as ProjectDesignView;
}

/** One entry of a project's design list: its title, how many screens, its revision, and who saved it when. */
export function projectDesignSummary(state: DesignWithDocument): ProjectDesignSummary {
  const pending = pendingScreens(state.document);
  return { name: state.name, title: state.document.title, screens: state.document.screens.length, revision: state.version,
    ...(pending.length ? { pendingScreens: pending } : {}),
    savedAt: state.savedAt, ...savedBy(state) };
}

/** ADR-389: who saved a design, in words. */
export function projectDesignSaver(view: Pick<ProjectDesignView, "savedBy" | "savedByAgent">): string {
  if (view.savedBy === "subagent") return `subagent ${view.savedByAgent ?? "unknown"}`;
  return view.savedBy === "agent" ? "the Agent" : "the human";
}

/** The property that names each block in words, quoted first in the outline. */
const PRIMARY: Partial<Record<ProjectDesignBlockType, string>> = {
  Heading: "text", Text: "text", Image: "alt", Badge: "text", Stat: "label", Progress: "label", Button: "label", Input: "label", Select: "label",
  Toggle: "label", NavBar: "title", Modal: "title", Chart: "title", Avatar: "name", Icon: "name", Alert: "text", Form: "title", Radio: "label",
  Slider: "label", Link: "text", Map: "label", Rating: "value",
};

/** ADR-390: a screen's bars in words, each before its blocks. */
const BARS = { top: "Top bar, pinned to the screen's top edge:", bottom: "Bottom bar, pinned to the screen's bottom edge:" } as const;

/**
 * A design in words, for the Agent and subagents that build from it: its tokens, then each screen's
 * blocks from the top, indented by nesting, each with its type, id, words and the properties it
 * sets. Left-out properties have their defaults. It says only what the design says. ADR-389: it says
 * when the design is drawn as a wireframe, and where each link goes, marking a screen not yet designed.
 * Stage B: the design's components are listed once, after the screens, and each place that uses one
 * names it; an Image names the image it shows. ADR-390: a screen's bars come first and last, each named
 * and holding its blocks, and a placed component lists the settings it has in that place. ADR-403: the
 * tokens name the heading font and the type scale, and a Stack or Card names the picture behind its blocks.
 */
export function projectDesignOutline(view: ProjectDesignView): string {
  const { tokens } = view;
  const screens = new Set(view.screens.map(({ id }) => id));
  const lines = [
    `Designs/${view.name}, revision ${view.revision}: "${view.title}", saved by ${projectDesignSaver(view)}.${view.summary === undefined ? "" : ` ${view.summary}`}`,
    `Tokens: ${PROJECT_DESIGN_COLORS.map((name) => `${name} ${tokens.colors[name]}`).join(", ")}; font ${tokens.font}`
      + `${tokens.headingFont === undefined ? "" : `, headings in ${tokens.headingFont}`}; ${tokens.scale === undefined ? "" : `type scale ${tokens.scale}; `}`
      + `corner radius ${tokens.radius}px; spacing unit ${tokens.spacing}px. For code, as one token file: design_read with tokens: true.`,
    ...(view.wireframe === true ? ["Drawn as a wireframe: greys, outlined controls and crossed image boxes, without gradients, patterns or pictures. Build the structure "
      + "and words; the tokens and the blocks' look are the design once the wireframe is turned off."] : []),
  ];
  if (view.format === "html") return [...lines, ...htmlOutline(view, screens)].join("\n");
  const walk = (blocks: readonly ProjectDesignBlock[], depth: number): void => {
    for (const block of blocks) {
      lines.push(`${"  ".repeat(depth)}- ${describeBlock(block, screens)}`);
      walk(block.props.content ?? [], depth + 1);
    }
  };
  for (const screen of view.screens) {
    const empty = screen.content.length === 0 && screen.top === undefined && screen.bottom === undefined;
    lines.push(`Screen ${screen.id}: "${screen.title}" (${screen.device ?? "desktop"})${empty ? ", empty" : ""}`);
    const bar = (area: keyof typeof BARS): void => {
      const blocks = screen[area];
      if (blocks === undefined || blocks.length === 0) return;
      lines.push(`- ${BARS[area]}`);
      walk(blocks as readonly ProjectDesignBlock[], 1);
    };
    bar("top");
    walk(screen.content as readonly ProjectDesignBlock[], 0);
    bar("bottom");
  }
  for (const component of view.components ?? []) {
    lines.push(`Component ${component.id}: "${component.title}", placed by Component blocks; changing it changes every place it is used${component.content.length === 0 ? "; empty" : ""}`);
    walk(component.content as readonly ProjectDesignBlock[], 0);
  }
  lines.push("Left-out properties have their defaults; gaps, padding and sizes count the spacing unit, and colors name the tokens.");
  return lines.join("\n");
}

/**
 * ADR-404: an HTML design in words: that it is markup on one stylesheet with the tokens as custom properties, then each screen with its
 * device, size, first headings, the screens it links to (marking those not designed yet) and the pictures it shows. Builders read the markup.
 */
function htmlOutline(view: ProjectDesignView, screens: ReadonlySet<string>): string[] {
  const size = (text: string | undefined) => `${Math.max(1, Math.round(new TextEncoder().encode(text ?? "").length / 1024))} KiB`;
  const lines = [`Written in HTML and CSS: each screen's markup on one stylesheet${view.css === undefined ? " (empty)" : ` (${size(view.css)})`}, `
    + "with the tokens as custom properties such as var(--design-primary), var(--design-font) and var(--design-radius)."];
  for (const screen of view.screens) {
    const read = projectDesignHtmlScreen(screen);
    const head = `Screen ${screen.id}: "${screen.title}" (${screen.device ?? "desktop"})`;
    if ((screen.html ?? "") === "") {
      lines.push(`${head}, empty`);
      continue;
    }
    lines.push(`${head}, ${size(screen.html)} of markup.`
      + `${read === undefined || read.headings.length === 0 ? "" : ` Headings: ${read.headings.map((heading) => `"${heading}"`).join(", ")}.`}`
      + `${read === undefined || read.links.length === 0 ? "" : ` Links to: ${read.links.map((link) => target(link, screens)).join(", ")}.`}`
      + `${read === undefined || read.pictures.length === 0 ? "" : ` Pictures: ${read.pictures.join(", ")}.`}`
      + pictureSlotLine(screen.html ?? ""));
  }
  lines.push("Read a screen's markup with the stylesheet using design_read and that screen; build what they show: its layout, words, links and look.");
  return lines;
}

/** How many open picture slots one screen's outline line names. */
const OUTLINE_SLOTS = 12;

/**
 * ADR-488: a screen's open picture slots in words, each with what it shows and its shape, so a Task citing the design knows which
 * pictures to make; filled slots are counted.
 */
function pictureSlotLine(html: string): string {
  const slots = projectDesignPictureSlots(html);
  if (slots.length === 0) return "";
  const open = slots.filter(({ picture }) => picture === undefined);
  const filled = slots.length - open.length;
  const named = open.slice(0, OUTLINE_SLOTS).map(({ slot, label, ratio }) =>
    `${slot}${label === undefined ? "" : ` "${label.slice(0, 80)}"`}${ratio === undefined ? "" : ` ${ratio}`}`);
  return `${open.length === 0 ? "" : ` Picture slots to fill: ${named.join(", ")}${open.length > OUTLINE_SLOTS ? `, and ${open.length - OUTLINE_SLOTS} more` : ""}.`}`
    + `${filled === 0 ? "" : ` ${filled} picture slot${filled === 1 ? "" : "s"} filled.`}`;
}

/** ADR-404: how much of an HTML design one design_read returns whole; a larger design returns its outline, stylesheet and screen list. */
const HTML_DESIGN_READ_BYTES = 65_536;

/**
 * ADR-404: a design as design_read returns it. A block design is returned whole. An HTML design returns one screen's markup with the
 * stylesheet when a screen is named, by id or title, and otherwise every screen's markup while it is small; a larger one leaves the
 * markup out and says how to read each screen. The screen list always stays.
 */
export function projectDesignReadView(view: ProjectDesignView, screen?: string): { readonly design: ProjectDesignView; readonly note?: string } {
  if (view.format !== "html") return { design: view };
  const wanted = screen?.trim();
  const named = wanted === undefined ? undefined
    : view.screens.find(({ id }) => id === wanted) ?? view.screens.find(({ title }) => title.toLowerCase() === wanted.toLowerCase());
  if (wanted !== undefined && named === undefined) {
    return { design: withoutMarkup(view), note: `This design has no screen ${wanted.slice(0, 80)}; its screens are listed. Name one by id or title.` };
  }
  if (named !== undefined) return { design: withoutMarkup(view, named.id), note: `The markup of screen ${named.id} with the stylesheet; read another screen by naming it.` };
  if (new TextEncoder().encode(JSON.stringify(view)).length <= HTML_DESIGN_READ_BYTES) return { design: view };
  return { design: withoutMarkup(view), note: "This design is large, so its screens' markup is left out: read a screen's markup with design_read and that screen." };
}

/** An HTML design view with every screen's markup left out but one. */
function withoutMarkup(view: ProjectDesignView, keep?: string): ProjectDesignView {
  return { ...view, screens: view.screens.map((screen) => {
    if (screen.id === keep) return screen;
    const { html: _left, ...rest } = screen;
    return rest;
  }) };
}

/**
 * One block in words: its type and id, its quoted words (ADR-390: a rating's stars), then the other properties it sets. ADR-403: a
 * Stack's or Card's picture is behind its blocks.
 */
function describeBlock(block: ProjectDesignBlock, screens: ReadonlySet<string>): string {
  const primaryKey = PRIMARY[block.type];
  const primary = primaryKey === undefined ? undefined : block.props[primaryKey];
  const known = Object.keys(PROJECT_DESIGN_CATALOG[block.type].props);
  const details = known.filter((key) => key !== primaryKey && block.props[key] !== undefined).map((key) =>
    key === "image" && block.type !== "Image" ? `picture ${String(block.props[key])} behind its blocks` : detail(key, block.props[key], screens));
  const words = typeof primary !== "string" ? "" : block.type === "Rating" ? `: ${primary} of 5 stars` : `: "${primary.replace(/\n/gu, " / ")}"`;
  return `${block.type} ${block.props.id}${words}${details.length === 0 ? "" : ` (${details.join(", ")})`}`;
}

/** ADR-389: a screen a link goes to, marked when the design does not have it yet. */
function target(screen: string, screens: ReadonlySet<string>): string {
  return screens.has(screen) ? screen : `${screen}, not designed yet`;
}

/**
 * One property in words: a switch by its name, a list joined, a link by where it goes, anything else as name and value. ADR-390: an
 * overlay, a sheet, a row that scrolls and a map's route say what they draw, and a placed component's settings name each block they change.
 */
function detail(key: string, value: unknown, screens: ReadonlySet<string>): string {
  if (key === "overlay" && value === true) return "drawn over the screen, the rest dimmed";
  if (key === "placement" && value === "bottom") return "a sheet along the screen's bottom edge";
  if (key === "scroll" && value === true) return "scrolls sideways";
  if (key === "route" && value === true) return "a route to the pin";
  if (key === "set") {
    return `here ${Object.entries(value as ProjectDesignSettings).map(([id, changes]) =>
      `${id} ${Object.entries(changes).map(([name, changed]) => detail(name, changed, screens)).join(", ")}`).join("; ")}`;
  }
  if (value === true) return key;
  if (value === false) return `no ${key}`;
  if (key === "goesTo") return `goes to screen ${target(String(value), screens)}`;
  if (key === "use") return `uses component ${String(value)}`;
  if (key === "image") return `shows image ${String(value)}`;
  if (key === "gradient") return `background blends into ${String(value)}`;
  if (key === "links") return `links: ${(value as readonly ProjectDesignItemLink[]).map((link) => `${link.item} → ${target(link.goesTo, screens)}`).join(" | ")}`;
  if (key === "rows" && Array.isArray(value)) return `rows: ${(value as readonly (readonly string[])[]).map((row) => `[${row.join(" | ")}]`).join(" ")}`;
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (typeof item === "string" || typeof item === "number") return String(item);
      const row = item as ProjectDesignListItem;
      return `${row.title}${row.detail === undefined ? "" : ` — ${row.detail}`}${row.goesTo === undefined ? "" : ` → ${target(row.goesTo, screens)}`}`;
    });
    return `${key}: ${items.join(key === "values" ? ", " : " | ")}`;
  }
  return `${key} ${String(value)}`;
}

/** Parse complete design names, retaining malformed references so they cannot select a different design by default. */
function designReferences(texts: readonly string[]) {
  const names = new Set<string>();
  let malformed = false;
  for (const text of texts) {
    for (const [citation] of text.matchAll(/(?<![A-Za-z0-9_])Designs\/[A-Za-z0-9_/-]*(?:\.[A-Za-z0-9_/-]+)*/giu)) {
      const name = /^Designs\/([a-z0-9][a-z0-9-]{0,39})(?:\.json)?$/u.exec(citation)?.[1];
      if (name === undefined) malformed = true;
      else names.add(name);
    }
  }
  return { names: [...names], malformed };
}

/** ADR-360: every design some words cite as Designs/<name>, in the order they first appear; a cited file name counts too. */
export function projectDesignCitations(texts: readonly string[]): string[] {
  return designReferences(texts).names;
}

/** ADR-360 step 3: the designs a Task's words cite, as many as one Task carries. */
export function citedDesignNames(texts: readonly string[], limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): string[] {
  return projectDesignCitations(texts).slice(0, limits.value("taskDesignCount"));
}

/** Resolve only this assignment's design references against the current project snapshot on every activation. */
export function taskProjectDesignContext(task: ManagedWorkTaskContext, states: readonly ProjectDesignState[], texts: readonly string[],
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): Pick<ManagedWorkTaskContext, "designs" | "visualDirection"> {
  const { names, malformed } = designReferences(texts);
  const contract = task.executionContract ?? task.managerTask;
  const isDesignTask = task.scope.workKind === "design" || task.managerTask?.kind === "design";
  if (resolveTaskDesignSkill(contract?.designSkill, isDesignTask, names.length > 0) === undefined) return {};
  const available = states.filter(hasProjectDesignDocument)
    .filter(state => state.tenantId === task.scope.tenantId && state.projectId === task.scope.projectId);
  const cited = names.slice(0, limits.value("taskDesignCount")).flatMap(name => available.filter(state => state.name === name));
  const designs = taskDesignOutlines(cited.map(projectDesignView), texts, limits);
  // When several designs apply, their explicit outlines retain each one's direction. Never choose the newest one.
  const candidates = names.length === 0 ? available : cited;
  const direction = !malformed && names.length <= 1 && candidates.length === 1 ? candidates[0] : undefined;
  return {
    ...(designs.length === 0 ? {} : { designs }),
    ...(direction === undefined ? {} : { visualDirection: {
      cite: `Designs/${direction.name}`, revision: direction.version, tokens: direction.document.tokens,
      ...(direction.document.summary === undefined ? {} : { summary: direction.document.summary }),
    } }),
  };
}

/** ADR-360 steps 3 and 4: the screens some words name, by id or by title, in the design's order. */
export function projectDesignScreensNamed<Screen extends { readonly id: string; readonly title: string }>(screens: readonly Screen[],
  texts: readonly string[]): Screen[] {
  const words = texts.join("\n").toLowerCase();
  return screens.filter((screen) => new RegExp(`(?<![a-z0-9-])${screen.id}(?![a-z0-9-])`, "u").test(words) || words.includes(screen.title.toLowerCase()));
}

/**
 * ADR-360 step 3: the outlines a Task carries of the designs it cites. Tasks are filed by screen, so
 * the screens the Task's words name (by id or title) come first and survive a cut. Each design gets an
 * equal share of the budget, cut at a line, and a cut outline ends by saying how many lines remain and
 * where to read them.
 */
export function taskDesignOutlines(views: readonly ProjectDesignView[], texts: readonly string[],
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): { readonly cite: string; readonly revision: number; readonly outline: string }[] {
  const count = limits.value("taskDesignCount");
  const share = Math.floor(limitAmount(limits, "taskDesignKib") / Math.max(1, Math.min(views.length, count)));
  const size = (line: string) => new TextEncoder().encode(line).length + 1;
  return views.slice(0, count).map((view) => {
    const cite = `Designs/${view.name}`;
    const first = projectDesignScreensNamed(view.screens, texts);
    const screens = [...first, ...view.screens.filter((screen) => !first.includes(screen))];
    const reordered = screens.some((screen, index) => screen !== view.screens[index]);
    const lines = projectDesignOutline({ ...view, screens }).split("\n");
    if (reordered) lines.splice(2, 0, `This Task's screens come first: ${first.map(({ id }) => id).join(", ")}. design_read shows the design's own order.`);
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      if (kept.length > 0 && used + size(line) > share - 96) break;
      kept.push(line);
      used += size(line);
    }
    const rest = lines.length - kept.length;
    return { cite, revision: view.revision, outline: [...kept, ...(rest === 0 ? [] : [`… ${rest} more lines: read ${cite} with design_read.`])].join("\n") };
  });
}

/** ADR-360 design refusals that are conflicts: a stale revision or screen (ADR-404: or stylesheet), a reused request, or a full project. */
const DESIGN_CONFLICTS = new Set(["DESIGN_REVISION_CONFLICT", "DESIGN_IDEMPOTENCY_CONFLICT", "DESIGN_LIMIT_REACHED", "DESIGN_SCREEN_CONFLICT", "DESIGN_CSS_CONFLICT",
  // ADR-487: an edit's text is not in the design as it now stands.
  "DESIGN_EDIT_NOT_FOUND"]);

/**
 * How to fix a refused design, told to the agent that wrote it with the code and its HTTP meaning. A refused
 * document's detail names where it went wrong and what that place takes; the other refusals say what to do next.
 * ADR-389: subagents read the same instructions as the Agent.
 */
export function projectDesignRefusal(code: string, detail: string | undefined): { readonly statusCode: number; readonly instruction?: string } {
  const statusCode = code === "DESIGN_NOT_FOUND" ? 404 : DESIGN_CONFLICTS.has(code) ? 409 : 400;
  const instruction = ((): string | undefined => {
    switch (code) {
      case "DESIGN_REVISION_CONFLICT":
        return "The design changed since you read it: the human may have edited it in Design mode. Read it again with design_read, keep their changes, and write it with the revision you read. "
          + "To change one screen while others work on the design, write just that screen with design_screen_write.";
      case "DESIGN_NOT_FOUND":
        return "No design of that name: design_list names the project's designs, and design_write with expectedRevision 0 makes a new one.";
      case "DESIGN_LIMIT_REACHED":
        return "A project holds at most 50 designs. Add screens to an existing design, or remove one that is no longer wanted.";
      case "DESIGN_NAME_INVALID":
        return "A design's name is lowercase letters, digits and dashes, such as checkout.";
      case "DESIGN_REVISION_INVALID":
        return "expectedRevision is 0 for a new design, otherwise the revision you read; baseRevision is the revision you read; a read's revision is a whole number from 1.";
      // ADR-484: a theme the catalog does not list.
      case "DESIGN_THEME_UNKNOWN":
        return `${detail === undefined ? "" : `${detail}. `}Name a theme by the id design_themes lists, such as nord or modern-minimal-dark.`;
      // ADR-485: a template the catalog does not hold.
      case "DESIGN_TEMPLATE_UNKNOWN":
        return `Name a template by the id design_templates lists: ${PROJECT_DESIGN_TEMPLATES.map(({ id }) => id).join(", ")}.`;
      // ADR-487: an edit's old_str is not where it was, or is in more than one place; nothing was saved.
      case "DESIGN_EDIT_NOT_FOUND":
        return `${detail ?? "old_str is not in the design"}. Nothing was saved: read that screen again with design_read, naming it, and copy old_str `
          + "exactly as it is there, or the stylesheet for cssEdits.";
      case "DESIGN_EDIT_AMBIGUOUS":
        return `${detail ?? "old_str occurs more than once"}. Nothing was saved: include more of the text around it so old_str occurs once.`;
      case "DESIGN_EDIT_HTML_ONLY":
        return "design_screen_edit changes an HTML design's markup and stylesheet; this design is written in blocks, so write its screen whole with "
          + "design_screen_write.";
      case "DESIGN_SCREEN_UNKNOWN":
        return `${detail ?? "No screen of that id"}. Nothing was saved.`;
      // ADR-488: a picture slot the screen does not have, holds twice, or cannot fill.
      case "DESIGN_PICTURE_SLOT_NOT_FOUND":
      case "DESIGN_PICTURE_SLOT_AMBIGUOUS":
      case "DESIGN_PICTURE_SLOT_INVALID":
        return `${detail ?? "That picture slot cannot be filled"}. Nothing was saved. A picture slot is an element with data-picture="<id>"; `
          + "read the screen with design_read to see them.";
      default:
        return detail;
    }
  })();
  return { statusCode, ...(instruction === undefined ? {} : { instruction }) };
}

/**
 * ADR-487: what a recorded edit tells the agent that made it: the design, what changed, links to screens not designed yet, words
 * that will not read (ADR-490) and (ADR-488) the edited screen's slots still open when it filled pictures. The Agent and subagents
 * read the same reply.
 */
export function projectDesignEditReply(name: string, state: DesignWithDocument, edit: ProjectDesignScreenEdit): object {
  const warnings = projectDesignWarnings(state.document);
  const screen = edit.screen === undefined ? undefined : state.document.screens.find(({ id }) => id === edit.screen);
  const open = edit.pictures === undefined || screen === undefined ? undefined
    : projectDesignPictureSlots(screen.html ?? "").filter(({ picture }) => picture === undefined).map(({ slot }) => slot);
  return { status: "recorded", design: projectDesignSummary(state), cite: `Designs/${name}`, edited: projectDesignEditCount(edit),
    ...(warnings.length === 0 ? {} : { warnings }), ...(open === undefined ? {} : { openSlots: open }),
    // ADR-494: a screenshot only when the edit moved the layout; the save's warnings cover words that will not read.
    next: `If its layout changed, check it with design_screenshot. To change it again, edit the text as it now stands with design_screen_edit${edit.pictures === undefined ? ""
      : "; a picture named deliverable:<task>/<path> shows once that Task delivers it"}.` };
}

/** ADR-488: a design's open picture slots, by screen, for the agent planning its pictures; screens without open slots are left out. */
export function projectDesignOpenSlots(document: Pick<NonNullable<ProjectDesignState["document"]>, "screens">):
  { readonly screen: string; readonly slots: readonly Omit<ProjectDesignPictureSlot, "picture">[] }[] {
  return document.screens.flatMap(({ id, html }) => {
    const slots = projectDesignPictureSlots(html ?? "").filter(({ picture }) => picture === undefined).map(({ picture: _filled, ...slot }) => slot);
    return slots.length === 0 ? [] : [{ screen: id, slots }];
  });
}

/** Narrows a listed or read design to one that exists, with its document. */
export function hasProjectDesignDocument(state: ProjectDesignState | undefined): state is DesignWithDocument {
  return state?.document !== undefined;
}

/** ADR-360 step 2: the design in view, as the Agent reads it on the human's message in its conversation. ADR-498: and the element pointed at. */
export interface ProjectDesignFocusForAgent {
  readonly cite: string;
  readonly revision: number;
  readonly screen: string;
  readonly block?: string;
  readonly element?: ProjectPointedElement;
}

/** The design in view as the Agent reads it: the design's citation, the revision, the screen and the selected block or pointed element. */
export function projectDesignFocusForAgent(focus: ProjectDesignFocus): ProjectDesignFocusForAgent {
  return { cite: `Designs/${focus.name}`, revision: focus.revision, screen: focus.screenId, ...(focus.blockId === undefined ? {} : { block: focus.blockId }),
    ...(focus.element === undefined ? {} : { element: focus.element }) };
}

/** The same in one line, after a message the human steers into the Agent's running turn. */
export function projectDesignFocusNote(focus: ProjectDesignFocus): string {
  return `In Design mode the human has Designs/${focus.name} open at revision ${focus.revision}, on screen ${focus.screenId}` +
    `${focus.blockId === undefined ? "" : `, with block ${focus.blockId} selected`}` +
    `${focus.element === undefined ? "" : `, pointing at ${pointedElementNote(focus.element)}`}.`;
}

/** ADR-498: the running app's page and pointed element, as the Agent reads them on the human's message in its conversation. */
export interface ProjectPreviewFocusForAgent {
  readonly page: string;
  readonly element: ProjectPointedElement;
}

/** The Preview page and the element pointed at in it, as the Agent reads them. */
export function projectPreviewFocusForAgent(focus: ProjectPreviewFocus): ProjectPreviewFocusForAgent {
  return { page: focus.path, element: focus.element };
}

/** The same in one line, after a message the human steers into the Agent's running turn. */
export function projectPreviewFocusNote(focus: ProjectPreviewFocus): string {
  return `In the Preview the human has the running app's page ${focus.path} open, pointing at ${pointedElementNote(focus.element)}.`;
}
