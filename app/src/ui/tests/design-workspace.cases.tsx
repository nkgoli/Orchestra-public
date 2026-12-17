/**
 * Checks Design mode (ADR-360/UI-175): the block catalog matches the design wire contract, Puck's data converts back to the design,
 * and the workspace opens, edits, saves, reads history, starts and removes designs; step 2: it offers the design in view to the
 * message box and opens a design the chat cites. ADR-389: the grown catalog converts both ways, a subagent's save and the wireframe
 * look say so, and Click through follows links between screens. Stage B: components open as tabs and save with the design, Make
 * component turns a block into one, and the open design's pictures are read once and offered to the canvas. ADR-390: a screen's bars
 * travel with its edits and its save, a block deleted from a component takes its settings with it, and a design holds forty screens.
 * ADR-402: a design opens in Click through with the editing tools out of view until the human turns it off, and Device previews
 * the screens as Web, Desktop, Tablet or Phone without changing the design. ADR-404: an HTML design never draws in this window; it
 * shows in the isolated native view clear of the floating chat wherever it is (ADR-406), follows that view's screen reports, renews an expired link and opens a
 * new revision in place, and falls back to the screen's picture where there is no native view. Its client admits only the
 * listener's loopback capability and bounded PNGs. ADR-484: Themes shows the themes the Agent suggested with why and the catalog the
 * service filters, in Click through too, and applies one as the next revision once the human's edits are saved.
 * Run by the work hierarchy scenario beside Plan mode's diagram tabs (P10TEST-01).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { parseProjectDesignView } from "@orchestra/schemas/wire/design";
import { designImages, type DesignInView, type ProjectDesignBlock, type ProjectDesignComponent, type ProjectDesignScreen } from "../../core/project-designs.js";
import DesignWorkspace, { designName, newDesignDocument, type DesignWorkspaceProps } from "../DesignWorkspace.js";
import type { DesignCanvasBlocks } from "../DesignCanvas.js";
import { WorkspaceViewTabs, type WorkspaceViewTabsProps } from "../WorkspaceViewTabs.js";
import { DESIGN_BLOCKS, DESIGN_BLOCK_TYPES, DESIGN_WIREFRAME_COLORS, designProblems, designPuckDefaults, designTokenStyle, fromPuckBlocks, sameDesignBlocks,
  toPuckBlocks, type DesignPictures, type DesignPreviewDevice } from "../design-catalog.js";
import { DESIGN_ICON_NAMES } from "../design-icons.js";
import { DESIGN_LOOK } from "../DesignLookPanel.js";
import { DESIGN_SCREEN_LIMITS } from "../DesignScreenBar.js";
import { CHAT_MOVED_EVENT } from "../CanvasChat.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { BAKERY_MARKUP_MARK, FakeDesignViewWebview, FakeProjectDesigns, LANDING_HERO, LANDING_PHOTO, STOREFRONT_LOGO, STOREFRONT_PHOTO, bakeryHtmlView, courierView,
  designSummary, designTemplateEntry, designThemesView, emberfallView, landingView, shopView, signInView, storefrontView } from "../../../../testkit/ui/fake-project-designs.js";
import wireSchemaText from "../../../../schemas/wire/project-design.v1.schema.json?raw";

/** ADR-389: the screens a screen's blocks link to, in order, as the real canvas follows them. */
function linkTargets(blocks: readonly ProjectDesignBlock[]): string[] {
  return blocks.flatMap((block) => {
    const props = block.props as Record<string, unknown>;
    const own = [props["goesTo"], ...(Array.isArray(props["links"]) ? (props["links"] as { goesTo: string }[]).map(({ goesTo }) => goesTo) : []),
      ...(block.type === "List" ? (props["items"] as { goesTo?: string }[]).map(({ goesTo }) => goesTo) : [])].filter((id): id is string => typeof id === "string");
    return [...own, ...linkTargets((props["content"] as ProjectDesignBlock[] | undefined) ?? [])];
  });
}

/**
 * Stands in for Puck: it says which screen it draws, lists the screen's blocks, makes one scripted edit and chooses a block.
 * ADR-389: it says whether it draws a wireframe and which screens a link may go to, and while Click through is on it offers to
 * follow each link on the screen. Stage B: it says whether it draws a screen or a component and which components the design has,
 * shows each picture the part names with the URL the workspace gives it, and lists the pictures the Picture field offers. ADR-390:
 * it lists the screen's bars, reports them with each edit as the real canvas does, and pins the first block to the bottom bar. The
 * scenario that runs Design mode's cases mocks `../DesignCanvas.js` with it; the canvas cases draw with the real one.
 */
export function DesignCanvasStandIn({ screen, tokens, wireframe, screens, readOnly, onChange: report, onSelect, onNavigate, components, part, pictures, device, fit }: {
  screen: ProjectDesignScreen; tokens: { readonly font: string; readonly radius: number }; wireframe?: boolean | undefined;
  screens?: readonly { readonly id: string }[] | undefined; readOnly?: boolean; onChange?: (blocks: DesignCanvasBlocks) => void;
  onSelect?: (blockId: string | undefined) => void; onNavigate?: ((screenId: string) => void) | undefined;
  components?: readonly ProjectDesignComponent[] | undefined; part?: "screen" | "component"; pictures?: DesignPictures | undefined;
  device?: DesignPreviewDevice | undefined; fit?: boolean | undefined }) {
  const named = designImages({ screens: [screen], components: part === "component" ? [] : components });
  const top = [...(screen.top ?? [])], bottom = [...(screen.bottom ?? [])];
  // Drawn to read, it edits nothing, as the real canvas draws with Puck's Render.
  const edits = readOnly === true ? undefined : report;
  // Each edit reports the bars with the content, as the real canvas does.
  const onChange = (content: ProjectDesignBlock[]) => edits?.({ top: structuredClone(top), content, bottom: structuredClone(bottom) });
  return (
    <div data-testid="canvas" data-screen={screen.id} data-read-only={readOnly === true ? "true" : "false"} data-device={device ?? screen.device ?? "desktop"}
      data-fit={fit === true ? "true" : "false"}
      data-font={tokens.font} data-radius={tokens.radius} data-wireframe={wireframe === true ? "true" : "false"}
      data-screens={(screens ?? []).map(({ id }) => id).join(" ")} data-part={part ?? "screen"} data-components={(components ?? []).map(({ id }) => id).join(" ")}>
      <span data-testid="blocks">{JSON.stringify(screen.content)}</span>
      <span data-testid="bars">{JSON.stringify({ top, bottom })}</span>
      <span data-testid="pictures">{JSON.stringify(named.map((image) => [image, pictures?.src(image) ?? null]))}</span>
      <span data-testid="choices">{JSON.stringify(pictures?.choices ?? null)}</span>
      {pictures?.loadChoices !== undefined && <button type="button" onClick={() => pictures.loadChoices?.()}>List pictures</button>}
      <button type="button" onClick={() => onSelect?.("play")}>Select play</button>
      <button type="button" onClick={() => onSelect?.(screen.content[0]?.props.id)}>Select the first block</button>
      <button type="button" onClick={() => onSelect?.(screen.top?.[0]?.props.id)}>Select the top bar's first block</button>
      <button type="button" onClick={() => onChange?.(screen.content.slice(1) as ProjectDesignBlock[])}>Drop the first block</button>
      <button type="button" onClick={() => onSelect?.(undefined)}>Select nothing</button>
      <button type="button" onClick={() => onChange?.(structuredClone(screen.content) as ProjectDesignBlock[])}>Touch nothing</button>
      <button type="button" onClick={() => onChange?.(relabel(screen.content, "play", "Play now"))}>Rename play</button>
      <button type="button" onClick={() => onChange?.(clearText(screen.content, "game-name"))}>Clear the heading</button>
      <button type="button" onClick={() => edits?.({ top: structuredClone(top), content: screen.content.slice(1) as ProjectDesignBlock[],
        bottom: [...structuredClone(bottom), ...screen.content.slice(0, 1)] as ProjectDesignBlock[] })}>Pin the first block to the bottom</button>
      <button type="button" onClick={() => edits?.({ top: [], content: structuredClone(screen.content) as ProjectDesignBlock[], bottom: [] })}>Clear the bars</button>
      {onNavigate !== undefined && [...new Set(linkTargets(screen.content))].map((id) => (
        <button key={id} type="button" onClick={() => onNavigate(id)}>Follow {id}</button>
      ))}
    </div>
  );
}

/** The blocks with one Button's label changed. */
function relabel(blocks: readonly ProjectDesignBlock[], id: string, label: string): ProjectDesignBlock[] {
  return blocks.map((block) => ({ ...block, props: { ...block.props, ...(block.props.id === id ? { label } : {}),
    ...("content" in block.props && block.props.content !== undefined ? { content: relabel(block.props.content, id, label) } : {}) } }) as ProjectDesignBlock);
}

/** The blocks with one Heading's text left out, as an emptied field leaves it. */
function clearText(blocks: readonly ProjectDesignBlock[], id: string): ProjectDesignBlock[] {
  return blocks.map((block) => {
    const { text: _text, ...rest } = block.props as Record<string, unknown>;
    const props = block.props.id === id ? rest : { ...block.props };
    if ("content" in block.props && block.props.content !== undefined) (props as Record<string, unknown>)["content"] = clearText(block.props.content, id);
    return { ...block, props } as ProjectDesignBlock;
  });
}

let container: HTMLDivElement;
let root: Root;

const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }],
};

/** Renders Design mode over the fake port with the given design list, and settles its reads. */
async function render(client: FakeProjectDesigns, designs: DesignWorkspaceProps["cockpit"]["workHierarchy"] extends infer H ? H extends { designs?: infer D } ? D : never : never,
  dock = { hidden: false, onHiddenChange: vi.fn() }, extra: Partial<DesignWorkspaceProps> = {}) {
  const props: DesignWorkspaceProps = { cockpit: { loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false, items: [],
    ...(designs === undefined ? {} : { designs }) } }, commands: {}, designs: client, dock, onClose: vi.fn(), ...extra };
  await act(async () => { root.render(<DesignWorkspace {...props} />); });
  await settle();
  return props;
}

/** Lets the lazy canvas and the fake port's reads settle. */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => { await vi.dynamicImportSettled(); await Promise.resolve(); });
}

/** jsdom has no layout. Let each scenario bring exactly the covers it wants into view. */
function observeTemplateCovers() {
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal("IntersectionObserver", class {
    target?: Element;
    constructor(readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(target: Element) { this.target = target; callbacks.set(target, () => this.report([{ isIntersecting: true }])); }
    disconnect() { if (this.target !== undefined) callbacks.delete(this.target); }
  });
  return async (targets = [...callbacks.keys()]) => {
    await act(async () => { for (const target of targets) callbacks.get(target)?.(); });
    await settle();
  };
}

/** Finds a rendered button by its accessible label or text. */
function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
    entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name);
  if (found === undefined) throw new Error(`Missing button: ${name}`);
  return found;
}

/** Clicks and lets the awaited steps settle. */
async function press(target: HTMLElement) {
  await act(async () => { target.click(); });
  await settle();
}

/** Changes a select as the human does, and lets the awaited steps settle. */
async function change(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

/** Chooses an option of a labelled select. */
async function choose(label: string, value: string) {
  const select = [...container.querySelectorAll("label")].find((entry) => entry.textContent?.startsWith(label))?.querySelector("select");
  if (select === null || select === undefined) throw new Error(`Missing select: ${label}`);
  await change(select, value);
}

/** ADR-402: a design opens in Click through; the human turns it off to edit, which brings the editing tools. */
async function startEditing() {
  const toggle = button("Click through");
  if (toggle.getAttribute("aria-pressed") === "true") await press(toggle);
}

const picker = () => container.querySelector<HTMLSelectElement>('select[aria-label="Open a design"]')!;
const picked = () => [...picker().options].map(({ value, textContent }) => [value, textContent]);
const meta = () => container.querySelector(".design-workspace__meta")?.textContent;
const tabs = () => [...container.querySelectorAll('[role="tablist"][aria-label="Screens"] [role="tab"]')].map((tab) => tab.textContent);
const selectedTab = () => container.querySelector('[role="tablist"][aria-label="Screens"] [aria-selected="true"]')?.textContent;
const notice = () => container.querySelector(".design-workspace__notice")?.textContent;

/** Types into a field as the human does: an input, a textarea or a number. */
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Presses a key in a field. */
async function key(field: HTMLElement, name: string) {
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
}

/** Opens an element's context menu at its place, as a right-click does. */
async function rightClick(target: HTMLElement) {
  await act(async () => { target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
}

/** The labels of the menu open on the page; the menu sits above the page, outside Design mode's own markup. */
const menuItems = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].map(({ textContent }) => textContent);
const menuItem = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].find(({ textContent }) => textContent === label)!;
const tab = (title: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Screens"] [role="tab"]')].find(({ textContent }) => textContent === title)!;

/** Runs Design mode's cases in order; the scenario that calls it mocks the canvas with DesignCanvasStandIn. */
export async function verifyDesignWorkspaceContract(): Promise<void> {
  await assertUICase("UI-175/NFR-COMP-001: Design mode's catalog edits exactly the design wire contract's blocks and properties", () => {
    const wire = JSON.parse(wireSchemaText) as { definitions: Record<string, { oneOf?: { $ref: string }[]; properties?: { props?: { properties?: Record<string, unknown> } } }> };
    const types = wire.definitions["ProjectDesignBlock"]!.oneOf!.map(({ $ref }) => $ref.replace("#/definitions/ProjectDesign", "").replace(/Block$/u, ""));
    expect([...DESIGN_BLOCK_TYPES]).toEqual(types);
    for (const type of DESIGN_BLOCK_TYPES) {
      const spec = DESIGN_BLOCKS[type];
      const props = Object.keys(wire.definitions[`ProjectDesign${type}Block`]!.properties!.props!.properties!);
      expect(["id", ...Object.keys(spec.fields), ...(spec.container ? ["content"] : [])]).toEqual(props);
    }
  }, { before: [], after: [] });

  await assertUICase("UI-175: Puck's blocks come back as the design's own: defaults shown in fields, lists as rows, only the catalog's properties", () => {
    const signIn = signInView().screens[0]!.content;
    const puck = toPuckBlocks(signIn);
    // Fields show defaults the design leaves out, and a list of texts is rows of one text each.
    expect(puck[1]!.props["background"]).toBe("surface");
    const select = (puck[1]!.props["content"] as { props: Record<string, unknown> }[])[1]!;
    expect(select.props["options"]).toEqual([{ value: "Owner" }, { value: "Viewer" }]);
    expect(puck[0]!.props["active"]).toBeUndefined();
    // Back again, the design says the same, for every fixture screen.
    for (const screen of [...signInView().screens, ...emberfallView().screens]) expect(sameDesignBlocks(fromPuckBlocks(toPuckBlocks(screen.content)), screen.content)).toBe(true);
    // Unknown blocks and properties are dropped, texts trimmed, an empty optional text left out, numbers whole, and a stale choice cleared.
    expect(fromPuckBlocks([
      { type: "Video", props: { id: "v" } },
      { type: "Input", props: { id: "email", label: "  Email ", placeholder: "", kind: "email", style: "color: red" } },
      { type: "Spacer", props: { id: "gap", size: 3.6 } },
      { type: "Tabs", props: { id: "tabs", items: [{ value: " One " }, { value: "" }, { value: "Two" }], active: "Three" } },
      { type: "List", props: { id: "rows", items: [{ title: " Row ", detail: " " }], dividers: false } },
      "not a block",
    ])).toEqual([
      { type: "Input", props: { id: "email", label: "Email", kind: "email" } },
      { type: "Spacer", props: { id: "gap", size: 4 } },
      { type: "Tabs", props: { id: "tabs", items: ["One", "Two"] } },
      { type: "List", props: { id: "rows", items: [{ title: "Row" }], dividers: false } },
    ]);
    // What a design still needs before it saves.
    const emptied = { ...newDesignDocument("Shop"), screens: [{ id: "home", title: "Home", content: [{ type: "Heading", props: { id: "title" } }] }] } as never;
    expect(designProblems(emptied)).toEqual(["Home: the heading title needs its text."]);
    expect(designProblems(newDesignDocument("Shop"))).toEqual([]);
    expect([designName("Checkout flow", []), designName("Checkout flow", ["checkout-flow"]), designName("!!!", []), designName("2048 Game", [])])
      .toEqual(["checkout-flow", "checkout-flow-2", "design", "2048-game"]);
  }, { before: [], after: [] });

  await assertUICase("ADR-389/UI-175: the grown catalog converts both ways: a table's cells by column, a chart's numbers, links from a block's own items, screens to go to", () => {
    const wire = JSON.parse(wireSchemaText) as { definitions: Record<string, { properties: { props: { properties: Record<string, { enum?: string[] }> } } }> };
    // The icons the app draws are the contract's, in its order; a Button may have none.
    expect([...DESIGN_ICON_NAMES]).toEqual(wire.definitions["ProjectDesignIconBlock"]!.properties.props.properties["name"]!.enum);
    expect(["none", ...DESIGN_ICON_NAMES]).toEqual(wire.definitions["ProjectDesignButtonBlock"]!.properties.props.properties["icon"]!.enum);
    // The fixture is a view the wire contract accepts, holding every new block, and each of its screens comes back saying the same.
    const shop = parseProjectDesignView(shopView());
    const types = new Set<string>();
    const visit = (blocks: readonly ProjectDesignBlock[]): void => {
      for (const block of blocks) { types.add(block.type); visit((block.props as { content?: ProjectDesignBlock[] }).content ?? []); }
    };
    for (const screen of shop.screens) visit(screen.content);
    expect(["Sidebar", "Modal", "Table", "Chart", "Avatar", "Icon", "Alert", "Form", "Radio", "Slider", "Link", "Breadcrumbs", "Pagination", "Steps",
      "Accordion"].filter((type) => !types.has(type))).toEqual([]);
    for (const screen of shop.screens) expect(sameDesignBlocks(fromPuckBlocks(toPuckBlocks(screen.content)), screen.content)).toBe(true);
    // A table's rows show one field per column, cells the design leaves out empty; a chart's values are rows of one number.
    const orders = toPuckBlocks(shop.screens[1]!.content);
    expect(orders[1]!.props["rows"]).toEqual([{ c0: "#1042", c1: "Grace Hopper", c2: "$120" }, { c0: "#1043", c1: "Alan Turing", c2: "" }, { c0: "#1044", c1: "", c2: "" }]);
    const main = (toPuckBlocks(shop.screens[0]!.content)[1]!.props["content"] as { props: Record<string, unknown> }[])[1]!;
    expect((main.props["content"] as { type: string; props: Record<string, unknown> }[]).find(({ type }) => type === "Chart")!.props["values"])
      .toEqual([30, 45, 40, 60, 75, 70, 90].map((value) => ({ value })));
    // Back from Puck: cells past the columns and trailing empty cells are left out, numbers are whole, links keep to the block's
    // own items once each, an emptied screen to go to is left out, and Accordion rows go nowhere.
    expect(fromPuckBlocks([
      { type: "Table", props: { id: "t", columns: [{ value: "A" }, { value: "B" }], rows: [{ c0: " x ", c1: "", c2: "past the columns" }, { c0: "", c1: "" }], striped: false } },
      { type: "Chart", props: { id: "c", kind: "bar", values: [{ value: 40.4 }, { value: "x" }, { value: 70 }], labels: [], color: "primary" } },
      { type: "NavBar", props: { id: "n", title: "App", items: [{ value: "Home" }, { value: "Shop" }],
        links: [{ item: "Shop", goesTo: " shop " }, { item: "Shop", goesTo: "other" }, { item: "Gone", goesTo: "x" }, { item: "Home", goesTo: "" }] } },
      { type: "Button", props: { id: "b", label: "Go", goesTo: "", icon: "none" } },
      { type: "Link", props: { id: "l", text: "Next", goesTo: " pay " } },
      { type: "List", props: { id: "rows", items: [{ title: "Row", goesTo: " pay " }, { title: "Two", goesTo: "" }] } },
      { type: "Accordion", props: { id: "a", items: [{ title: "Q", detail: "A", goesTo: "ignored" }], open: 1 } },
    ])).toEqual([
      { type: "Table", props: { id: "t", columns: ["A", "B"], rows: [["x"], [""]], striped: false } },
      { type: "Chart", props: { id: "c", kind: "bar", values: [40, 70], color: "primary" } },
      { type: "NavBar", props: { id: "n", title: "App", items: ["Home", "Shop"], links: [{ item: "Shop", goesTo: "shop" }] } },
      { type: "Button", props: { id: "b", label: "Go", icon: "none" } },
      { type: "Link", props: { id: "l", text: "Next", goesTo: "pay" } },
      { type: "List", props: { id: "rows", items: [{ title: "Row", goesTo: "pay" }, { title: "Two" }] } },
      { type: "Accordion", props: { id: "a", items: [{ title: "Q", detail: "A" }], open: 1 } },
    ]);
    // Every block dropped from the palette as it comes is a block the wire contract accepts.
    // Stage B: a Component block comes placing the design's first component, as the canvas's palette gives it.
    const palette = DESIGN_BLOCK_TYPES.flatMap((type, index) => fromPuckBlocks([{ type, props: { id: `block-${index}`, ...designPuckDefaults(type),
      ...(type === "Component" ? { use: "header" } : {}) } }]));
    expect(palette.map(({ type }) => type)).toEqual([...DESIGN_BLOCK_TYPES]);
    expect(() => parseProjectDesignView(shopView({ screens: [{ id: "palette", title: "Palette", content: palette }],
      components: [{ id: "header", title: "Header", content: [] }] }))).not.toThrow();
    expect(designPuckDefaults("Table")).toEqual({ columns: [{ value: "Name" }, { value: "Status" }], rows: [{ c0: "Item", c1: "Active" }], striped: false });
    // A wireframe draws the same tokens in greys.
    const style = designTokenStyle(shop.tokens, true) as Record<string, string>;
    expect([style["--design-primary"], style["--design-background"], style["--design-radius"]]).toEqual([DESIGN_WIREFRAME_COLORS.primary, "#ffffff", "8px"]);
    expect((designTokenStyle(shop.tokens) as Record<string, string>)["--design-primary"]).toBe("#2563eb");
    // Both authored inks miss 4.5:1 on this mid-tone fill. The palette preview and canvas use solid black.
    const midTone = designTokenStyle({ ...shop.tokens, colors: { ...shop.tokens.colors,
      background: "#f8f7fa", text: "#3d3c4f", primary: "#8a79ab" } }) as Record<string, string>;
    expect(midTone["--design-on-primary"]).toBe("#000000");
  }, { before: [], after: [] });

  await assertUICase("UI-175/P10DESIGN-08: a loaded block shows and saves only its own words; the palette's starter words are for a new block", () => {
    // Blocks that leave out every optional word, list and row the palette starts a new block with.
    const bare = [
      { type: "Input", props: { id: "q", kind: "search" } },
      { type: "Select", props: { id: "pay", options: ["Card", "Cash"] } },
      { type: "Radio", props: { id: "size", options: ["Regular", "Large"] } },
      { type: "Slider", props: { id: "radius" } },
      { type: "Form", props: { id: "form", content: [] } },
      { type: "NavBar", props: { id: "bar", title: "Forkful" } },
      { type: "Table", props: { id: "items", columns: ["Item", "Price"] } },
      { type: "Progress", props: { id: "eta", value: 70 } },
      { type: "Chart", props: { id: "orders", values: [20, 40] } },
      { type: "Stat", props: { id: "points", label: "Points", value: "1,240" } },
      { type: "Alert", props: { id: "upsell", text: "Add $3 more for a free drink." } },
      { type: "Image", props: { id: "map", alt: "Map" } },
    ] as unknown as ProjectDesignBlock[];
    const puck = toPuckBlocks(bare);
    const starters = puck.map(({ type, props }) => [type, props["label"] ?? props["placeholder"] ?? props["submit"] ?? props["title"] ?? props["detail"] ?? null]);
    expect(starters).toEqual([["Input", null], ["Select", null], ["Radio", null], ["Slider", null], ["Form", null], ["NavBar", "Forkful"], ["Table", null],
      ["Progress", null], ["Chart", null], ["Stat", "Points"], ["Alert", null], ["Image", null]]);
    expect([puck[5]!.props["items"], puck[6]!.props["rows"]]).toEqual([[], []]);
    // Choices, numbers and switches still show their defaults, as the service leaves them out.
    expect([puck[0]!.props["kind"], puck[3]!.props["value"], puck[6]!.props["striped"], puck[8]!.props["kind"]]).toEqual(["search", 50, false, "bar"]);
    // Loading and saving changes nothing: the blocks come back saying exactly what they said.
    expect(sameDesignBlocks(fromPuckBlocks(puck), bare)).toBe(true);
    expect(fromPuckBlocks(toPuckBlocks([bare[0]!, bare[4]!, bare[5]!]))).toEqual([bare[0], bare[4], bare[5]]);
    for (const view of [signInView(), emberfallView(), shopView(), storefrontView()]) {
      for (const part of [...view.screens, ...(view.components ?? [])]) expect(sameDesignBlocks(fromPuckBlocks(toPuckBlocks(part.content)), part.content)).toBe(true);
    }
    // A word the design does have is a word, even when it is a starter word; an emptied one is left out.
    expect(sameDesignBlocks([{ type: "Input", props: { id: "q", label: "Label" } }] as never, [{ type: "Input", props: { id: "q" } }] as never)).toBe(false);
    expect(fromPuckBlocks([{ type: "Input", props: { id: "q", label: "", placeholder: "", kind: "text" } }])).toEqual([{ type: "Input", props: { id: "q", kind: "text" } }]);
    // A new block still comes with the palette's starter words.
    expect([designPuckDefaults("Input")["label"], designPuckDefaults("Form")["submit"], designPuckDefaults("NavBar")["items"]])
      .toEqual(["Label", "Submit", [{ value: "Home" }, { value: "Settings" }]]);
  }, { before: [], after: [] });

  await assertUICase("UI-175: Design mode opens the newest design, picks another in the bar with who saved it, and shows its screens on their devices", async () => {
    const client = new FakeProjectDesigns(new Map([["sign-in", signInView()], ["emberfall", emberfallView()]]));
    await render(client, [designSummary(signInView()), designSummary(emberfallView())]);
    expect(client.reads).toEqual([{ projectId: "project-1", name: "sign-in" }]);
    expect(picked()).toEqual([["sign-in", "Sign in"], ["emberfall", "Emberfall screens"]]);
    expect([picker().value, picker().title, meta()]).toEqual(["sign-in", "Designs/sign-in", "Revision 1, saved by you"]);
    expect(tabs()).toEqual(["Sign in"]);
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-device")).toBe("phone");
    await change(picker(), "emberfall");
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall" });
    expect([picker().value, meta()]).toEqual(["emberfall", "Revision 3, saved by the Agent"]);
    expect(tabs()).toEqual(["Title screen", "In-game HUD"]);
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-device")).toBe("desktop");
    await press(button("In-game HUD"));
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-device")).toBe("tablet");
    // ADR-402: a design opens in Click through, drawn to read; turning it off edits.
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-read-only")).toBe("true");
    await startEditing();
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-read-only")).toBe("false");
    // With unsaved edits, another design waits for the human to leave them.
    await press(button("Title screen"));
    await press(button("Rename play"));
    const reads = client.reads.length;
    await change(picker(), "sign-in");
    expect([client.reads.length, picker().value]).toEqual([reads, "emberfall"]);
    expect(container.querySelector('[role="alertdialog"][aria-label="Leave unsaved edits"]')).not.toBeNull();
    await press(button("Leave them"));
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "sign-in" });
    expect([picker().value, tabs()]).toEqual(["sign-in", ["Sign in"]]);
    expect(client.saves).toEqual([]);
  }, fixtures);

  await assertUICase("UI-175/UI-157: an edit is a draft; Save records the next revision at the revision edited and reads it back", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    await render(client, [designSummary(emberfallView())]);
    await startEditing();
    expect(button("Saved").disabled).toBe(true);
    // Puck's first draw reports the same blocks: that is no edit.
    await press(button("Touch nothing"));
    expect(button("Saved").disabled).toBe(true);
    await press(button("Rename play"));
    await press(button("Save"));
    expect(client.saves).toHaveLength(1);
    expect(client.saves[0]!.expectedRevision).toBe(3);
    expect(client.saves[0]!.idempotencyKey).toMatch(/^design-save:/u);
    expect(JSON.stringify(client.saves[0]!.design.screens[0]!.content)).toContain('"label":"Play now"');
    expect(client.saves[0]!.design.screens[1]).toEqual(emberfallView().screens[1]);
    expect(container.querySelector('[role="status"].design-workspace__notice')?.textContent).toBe("Saved revision 4.");
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall" });
    expect(button("Saved").disabled).toBe(true);
    // ADR-402: the device previews the screen; it is no edit and nothing waits to be saved.
    await choose("Device", "phone");
    expect([container.querySelector('[data-testid="canvas"]')?.getAttribute("data-device"), button("Saved").disabled, client.saves.length]).toEqual(["phone", true, 1]);
  }, fixtures);

  await assertUICase("UI-175: a refused save says why, and what a design still needs is caught before it is sent", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    await render(client, [designSummary(emberfallView())]);
    await startEditing();
    await press(button("Rename play"));
    client.refusal = "DESIGN_REVISION_CONFLICT";
    await press(button("Save"));
    expect(container.querySelector('[role="alert"].design-workspace__notice')?.textContent).toMatch(/^A newer revision was saved while you edited\./u);
    client.refusal = "DESIGN_PROP_INVALID";
    await press(button("Save"));
    expect(container.querySelector('[role="alert"].design-workspace__notice')?.textContent).toMatch(/^The design was refused \(DESIGN_PROP_INVALID\)/u);
    // The edits stay unsaved after a refusal, and an emptied required text is caught before anything is sent.
    const sent = client.saves.length;
    await press(button("Clear the heading"));
    await press(button("Save"));
    expect(client.saves).toHaveLength(sent);
    expect(container.querySelector('[role="alert"].design-workspace__notice')?.textContent).toBe("Title screen: the heading game-name needs its text.");
  }, fixtures);

  await assertUICase("UI-175: History opens an earlier revision to read; leaving unsaved edits asks first", async () => {
    const earlier = emberfallView({ revision: 2, title: "Emberfall, the human's", savedBy: "human" });
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()], ["emberfall@2", earlier]]));
    await render(client, [designSummary(emberfallView())]);
    await choose("History", "2");
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall", revision: 2 });
    expect(container.querySelector(".design-workspace__banner")?.textContent).toContain("Revision 2, saved by you, to read.");
    expect(container.querySelector('[data-testid="canvas"]')?.getAttribute("data-read-only")).toBe("true");
    expect(container.querySelector(".design-workspace__save")).toBeNull();
    await press(button("Back to the latest"));
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall" });
    // With unsaved edits, another revision waits for the human to leave them.
    await startEditing();
    await press(button("Rename play"));
    const reads = client.reads.length;
    await choose("History", "2");
    expect(client.reads).toHaveLength(reads);
    expect(container.querySelector('[role="alertdialog"][aria-label="Leave unsaved edits"]')).not.toBeNull();
    await press(button("Keep editing"));
    expect(button("Save").disabled).toBe(false);
  }, fixtures);

  await assertUICase("UI-175: a newer revision from the Agent opens by itself, unless unsaved edits would be lost", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    const props = await render(client, [designSummary(emberfallView())]);
    const newer = emberfallView({ revision: 4, title: "Emberfall, v4" });
    client.views.set("emberfall", newer);
    await act(async () => { root.render(<DesignWorkspace {...props} cockpit={{ ...props.cockpit, workHierarchy: { ...props.cockpit.workHierarchy!, designs: [designSummary(newer)] } }} />); });
    await settle();
    expect([meta(), picked()]).toEqual(["Revision 4, saved by the Agent", [["emberfall", "Emberfall, v4"]]]);
    expect(notice()).toBe("The Agent saved revision 4.");
    await startEditing();
    await press(button("Rename play"));
    const reads = client.reads.length;
    const newest = emberfallView({ revision: 5, title: "Emberfall, v5" });
    client.views.set("emberfall", newest);
    await act(async () => { root.render(<DesignWorkspace {...props} cockpit={{ ...props.cockpit, workHierarchy: { ...props.cockpit.workHierarchy!, designs: [designSummary(newest)] } }} />); });
    await settle();
    expect(client.reads).toHaveLength(reads);
    expect(container.querySelector('[role="alert"].design-workspace__banner')?.textContent).toContain("The Agent saved revision 5.");
    await press(button("Reload"));
    expect(meta()).toBe("Revision 5, saved by the Agent");
    expect(container.querySelector(".design-workspace__banner")).toBeNull();
    // A revision the human saved elsewhere opens by itself too.
    const elsewhere = emberfallView({ revision: 6, title: "Emberfall, v6", savedBy: "human" });
    client.views.set("emberfall", elsewhere);
    await act(async () => { root.render(<DesignWorkspace {...props} cockpit={{ ...props.cockpit, workHierarchy: { ...props.cockpit.workHierarchy!, designs: [designSummary(elsewhere)] } }} />); });
    await settle();
    expect([meta(), notice()]).toEqual(["Revision 6, saved by you", "Revision 6 was saved."]);
  }, fixtures);

  await assertUICase("UI-175/UI-157: the human starts a design from a title, and removes one after confirming", async () => {
    const client = new FakeProjectDesigns();
    await render(client, []);
    expect(container.textContent).toContain("No designs yet");
    await press(button("New design"));
    const input = container.querySelector<HTMLInputElement>(".design-workspace__create input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Checkout flow");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(button("Start"));
    expect(client.saves.map(({ name, expectedRevision, design }) => [name, expectedRevision, design.title, design.screens[0]!.id])).toEqual([["checkout-flow", 0, "Checkout flow", "home"]]);
    expect(client.saves[0]!.idempotencyKey).toMatch(/^design-create:/u);
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "checkout-flow" });
    // The cockpit lists it with the next update; until then the picker names the open design.
    expect([picked(), picker().value, meta()]).toEqual([[["checkout-flow", "Checkout flow"]], "checkout-flow", "Revision 1, saved by you"]);
    await press(button("Remove"));
    expect(container.querySelector('[role="alertdialog"][aria-label="Remove Checkout flow"]')).not.toBeNull();
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await press([...dialog.querySelectorAll("button")].find((entry) => entry.textContent === "Remove")!);
    expect(client.removals.map(({ name, expectedRevision }) => [name, expectedRevision])).toEqual([["checkout-flow", 1]]);
    expect(container.textContent).toContain("Removed Designs/checkout-flow.");
    expect(container.textContent).toContain("No designs yet");
  }, fixtures);

  await assertUICase("UI-175: a removed design leaves the picker at once and the next one opens, until the Agent makes it again", async () => {
    const client = new FakeProjectDesigns(new Map([["sign-in", signInView()], ["emberfall", emberfallView()]]));
    const props = await render(client, [designSummary(signInView()), designSummary(emberfallView())]);
    await press(button("Remove"));
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await press([...dialog.querySelectorAll("button")].find((entry) => entry.textContent === "Remove")!);
    // The cockpit still lists the removed design at revision 1; the removal made revision 2.
    expect(client.removals.map(({ name, expectedRevision }) => [name, expectedRevision])).toEqual([["sign-in", 1]]);
    expect(picked()).toEqual([["emberfall", "Emberfall screens"]]);
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall" });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // Made again, its revision is past the removal's, and it is listed again.
    const again = signInView({ revision: 3 });
    await act(async () => { root.render(<DesignWorkspace {...props} cockpit={{ ...props.cockpit,
      workHierarchy: { ...props.cockpit.workHierarchy!, designs: [designSummary(again), designSummary(emberfallView())] } }} />); });
    await settle();
    expect(picked()).toEqual([["sign-in", "Sign in"], ["emberfall", "Emberfall screens"]]);
    expect(picker().value).toBe("emberfall");
  }, fixtures);

  await assertUICase("UI-175/ADR-409: the top bar's pills read Chat, then the flow's Mind map · Design · Plan · Code, and Design opens Design mode for a project with its Agent", async () => {
    const onOpenDesign = vi.fn();
    const props: WorkspaceViewTabsProps = { view: "chat", onViewChange: vi.fn(), onOpenMap: vi.fn(), onOpenPlan: vi.fn(), onOpenDesign, agentReady: true };
    await act(async () => { root.render(<WorkspaceViewTabs {...props} />); });
    const pills = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Project navigation"] [role="tab"]')];
    expect(pills().map(({ textContent }) => textContent)).toEqual(["Chat", "Mind map", "Design", "Plan", "Code"]);
    const design = pills()[2]!;
    expect(design.dataset.tip).toBe("Design: review the project’s visual direction and artifacts");
    await press(design);
    expect(onOpenDesign).toHaveBeenCalledTimes(1);
    // On Design's own pill, choosing it again keeps the view; without the Agent, Design waits for the team.
    await act(async () => { root.render(<WorkspaceViewTabs {...props} view="design" />); });
    await press(pills()[2]!);
    expect(onOpenDesign).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(<WorkspaceViewTabs {...props} agentReady={false} />); });
    expect(pills()[2]!.disabled).toBe(true);
    const onProgress = vi.fn();
    await act(async () => { root.render(<WorkspaceViewTabs {...props} onProgress={onProgress} />); });
    expect(pills().map(tab => tab.textContent)).toEqual(["Chat", "Progress", "Mind map", "Design", "Plan", "Code"]);
    await press(pills()[1]!);
    expect(onProgress).toHaveBeenCalledOnce();
    await act(async () => { root.render(<WorkspaceViewTabs {...props} view="progress" onProgress={onProgress} />); });
    expect(pills()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(pills()[2]?.getAttribute("aria-selected")).toBe("false");
    await press(pills()[2]!);
    expect(props.onOpenMap).toHaveBeenCalledOnce();
  }, fixtures);

  await assertUICase("ADR-360/UI-175: the message box is offered the design, screen and chosen block in view; a message saves unsaved edits first, or is kept back saying why", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    const offered: (DesignInView | undefined)[] = [];
    await render(client, [designSummary(emberfallView())], undefined, { onDesignInView: (design) => { offered.push(design); } });
    const inView = () => offered.at(-1);
    const prepare = async () => {
      let prepared: Awaited<ReturnType<DesignInView["prepare"]>> | undefined;
      await act(async () => { prepared = await inView()!.prepare(); });
      await settle();
      return prepared;
    };
    expect([inView()?.key, inView()?.label]).toEqual(["emberfall:title", "Emberfall screens › Title screen"]);
    // ADR-402: in Click through no block is chosen; the human chooses one while editing.
    await press(button("Select play"));
    expect(inView()?.label).toBe("Emberfall screens › Title screen");
    await startEditing();
    expect(inView()?.label).toBe("Emberfall screens › Title screen");
    await press(button("Select play"));
    expect([inView()?.key, inView()?.label]).toEqual(["emberfall:title", "Emberfall screens › Title screen › Button play"]);
    // Another screen is another design in view; a block it does not hold is not named.
    await press(button("In-game HUD"));
    expect([inView()?.key, inView()?.label]).toEqual(["emberfall:hud", "Emberfall screens › In-game HUD"]);
    await press(button("Title screen"));
    // Without edits it names what the human sees, and saves nothing.
    expect(await prepare()).toEqual({ focus: { name: "emberfall", revision: 3, screenId: "title", blockId: "play" } });
    expect(client.saves).toEqual([]);
    // With edits it saves them first; a refused save keeps the message back and says why.
    await press(button("Rename play"));
    client.refusal = "DESIGN_REVISION_CONFLICT";
    expect(await prepare()).toEqual({ refused: expect.stringMatching(/^Your design edits were not saved, so the Agent can't see them yet\. A newer revision was saved while you edited\./u) });
    delete client.refusal;
    expect(await prepare()).toEqual({ focus: { name: "emberfall", revision: 4, screenId: "title", blockId: "play" } });
    expect(client.saves.map(({ expectedRevision }) => expectedRevision)).toEqual([3, 3]);
    expect([meta(), notice()]).toEqual(["Revision 4, saved by you", "Saved revision 4."]);
    await press(button("Select nothing"));
    expect(await prepare()).toEqual({ focus: { name: "emberfall", revision: 4, screenId: "title" } });
    // An earlier revision, read only, is not offered; leaving Design mode withdraws the offer.
    await choose("History", "3");
    expect(inView()).toBeUndefined();
    await press(button("Back to the latest"));
    expect(inView()?.key).toBe("emberfall:title");
    await act(async () => { root.render(<div />); });
    expect(inView()).toBeUndefined();
  }, fixtures);

  await assertUICase("ADR-360/UI-175: a design the chat cites opens on its screen, and waits while edits are unsaved", async () => {
    const client = new FakeProjectDesigns(new Map([["sign-in", signInView()], ["emberfall", emberfallView()]]));
    const props = await render(client, [designSummary(signInView()), designSummary(emberfallView())]);
    const cite = async (focus: DesignWorkspaceProps["focus"]) => {
      await act(async () => { root.render(<DesignWorkspace {...props} focus={focus} />); });
      await settle();
    };
    expect(picker().value).toBe("sign-in");
    await cite({ name: "emberfall", screenId: "hud", visit: 1 });
    expect([client.reads.at(-1), picker().value, selectedTab()]).toEqual([{ projectId: "project-1", name: "emberfall" }, "emberfall", "In-game HUD"]);
    // Open already, it moves to the cited screen without reading again.
    const reads = client.reads.length;
    await cite({ name: "emberfall", screenId: "title", visit: 2 });
    expect([client.reads.length, selectedTab()]).toEqual([reads, "Title screen"]);
    // With unsaved edits, another design waits for the human to leave them.
    await startEditing();
    await press(button("Rename play"));
    await cite({ name: "sign-in", visit: 3 });
    expect([client.reads.length, picker().value]).toEqual([reads, "emberfall"]);
    expect(container.querySelector('[role="alertdialog"][aria-label="Leave unsaved edits"]')).not.toBeNull();
    await press(button("Leave them"));
    expect([client.reads.at(-1), picker().value, tabs()]).toEqual([{ projectId: "project-1", name: "sign-in" }, "sign-in", ["Sign in"]]);
    // Opened by a citation, Design mode starts on the cited design and screen instead of the newest.
    await act(async () => { root.render(<div />); });
    await render(client, [designSummary(signInView()), designSummary(emberfallView())], undefined, { focus: { name: "emberfall", screenId: "hud", visit: 1 } });
    expect([picker().value, selectedTab(), meta()]).toEqual(["emberfall", "In-game HUD", "Revision 3, saved by the Agent"]);
  }, fixtures);

  await assertUICase("ADR-360/UI-175: with no designs yet, one click puts the request for the Agent in the message box", async () => {
    const onAskAgent = vi.fn();
    const dock = { hidden: true, onHiddenChange: vi.fn() };
    await render(new FakeProjectDesigns(), [], dock, { onAskAgent });
    await press(button("Ask the Agent to design the screens"));
    // The request waits in the message box, so a hidden chat shows.
    expect([onAskAgent.mock.calls, dock.onHiddenChange.mock.calls]).toEqual([[["Design the main screens of this app."]], [[false]]]);
    await render(new FakeProjectDesigns(), []);
    expect(container.querySelector(".design-workspace__ask")).toBeNull();
  }, fixtures);

  await assertUICase("UI-175/NFR-COMP-001: the Look panel and the screen bar keep to the design wire contract's choices and limits", () => {
    const wire = JSON.parse(wireSchemaText) as { properties: { screens: { maxItems: number } }; definitions: Record<string, { maxLength?: number;
      properties?: Record<string, { enum?: string[]; minimum?: number; maximum?: number; required?: string[] }> }> };
    const tokens = wire.definitions["ProjectDesignTokens"]!.properties!;
    expect([...DESIGN_LOOK.fonts]).toEqual(tokens["font"]!.enum);
    // ADR-403: the heading font takes the same fonts, and the scale its three sizes; pictures behind Stacks and Cards are the design's pictures.
    expect([[...DESIGN_LOOK.fonts], [...DESIGN_LOOK.scales]]).toEqual([(wire.definitions["ProjectDesignFont"] as { enum?: string[] }).enum, tokens["scale"]!.enum]);
    expect(designImages(landingView())).toEqual([LANDING_HERO, LANDING_PHOTO]);
    expect([...DESIGN_LOOK.colors]).toEqual(tokens["colors"]!.required);
    expect([DESIGN_LOOK.radius.min, DESIGN_LOOK.radius.max, DESIGN_LOOK.spacing.min, DESIGN_LOOK.spacing.max])
      .toEqual([tokens["radius"]!.minimum, tokens["radius"]!.maximum, tokens["spacing"]!.minimum, tokens["spacing"]!.maximum]);
    expect([DESIGN_LOOK.title, DESIGN_LOOK.summary, DESIGN_SCREEN_LIMITS.title, DESIGN_SCREEN_LIMITS.screens])
      .toEqual([wire.definitions["title"]!.maxLength, wire.definitions["summary"]!.maxLength, wire.definitions["title"]!.maxLength, wire.properties.screens.maxItems]);
    // An emptied title is caught before the design is sent.
    expect(designProblems({ ...newDesignDocument("Shop"), title: "  " })).toEqual(["The design needs a title."]);
  }, { before: [], after: [] });

  await assertUICase("ADR-360/UI-175: the human renames, moves and deletes screens as unsaved edits Save records; a screen keeps its id", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    await render(client, [designSummary(emberfallView())]);
    await startEditing();
    // Double-click renames in place; Enter keeps the new title, Escape and an emptied title keep the old one.
    await act(async () => { tab("Title screen").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    let field = container.querySelector<HTMLInputElement>('input[aria-label="Rename Title screen"]')!;
    await type(field, "Start screen");
    await key(field, "Escape");
    expect([tabs(), button("Saved").disabled]).toEqual([["Title screen", "In-game HUD"], true]);
    await act(async () => { tab("Title screen").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    field = container.querySelector<HTMLInputElement>('input[aria-label="Rename Title screen"]')!;
    await type(field, "   ");
    await key(field, "Enter");
    expect(tabs()).toEqual(["Title screen", "In-game HUD"]);
    await act(async () => { tab("Title screen").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    field = container.querySelector<HTMLInputElement>('input[aria-label="Rename Title screen"]')!;
    await type(field, "  Start   screen ");
    await key(field, "Enter");
    expect([tabs(), selectedTab(), button("Save").disabled]).toEqual([["Start screen", "In-game HUD"], "Start screen", false]);
    // Right-click offers what fits the screen's place; the first screen cannot move left.
    await rightClick(tab("Start screen"));
    expect(menuItems()).toEqual(["Rename", "Move right", "Delete screen"]);
    await press(menuItem("Move right"));
    expect(tabs()).toEqual(["In-game HUD", "Start screen"]);
    // The actions button acts on the shown screen.
    await press(button("Screen actions"));
    expect(menuItems()).toEqual(["Rename", "Move left", "Delete screen"]);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(menuItems()).toEqual([]);
    await press(button("Save"));
    expect(client.saves[0]!.design.screens.map(({ id, title }) => [id, title])).toEqual([["hud", "In-game HUD"], ["title", "Start screen"]]);
    // Deleting asks first, shows the screen before it, and leaves the last screen undeletable.
    await press(button("Screen actions"));
    await press(menuItem("Delete screen"));
    expect(container.querySelector('[role="alertdialog"][aria-label="Delete Start screen"]')).not.toBeNull();
    await press(button("Cancel"));
    expect(tabs()).toEqual(["In-game HUD", "Start screen"]);
    await press(button("Screen actions"));
    await press(menuItem("Delete screen"));
    await press(button("Delete"));
    expect([tabs(), selectedTab()]).toEqual([["In-game HUD"], "In-game HUD"]);
    await press(button("Screen actions"));
    expect(menuItems()).toEqual(["Rename"]);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    await press(button("Save"));
    expect(client.saves[1]!.design.screens.map(({ id }) => id)).toEqual(["hud"]);
    expect(client.saves[1]!.expectedRevision).toBe(4);
  }, fixtures);

  await assertUICase("ADR-360/UI-175: the Look panel sets the design's title, summary, colors, font, corners and spacing; the canvas shows them at once and Save records them", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    await render(client, [designSummary(emberfallView())]);
    await startEditing();
    await press(button("Look"));
    const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Look and name"]')!;
    const field = (label: string) => [...panel.querySelectorAll("label")].find((entry) => entry.textContent?.startsWith(label))!
      .querySelector<HTMLInputElement>("input, select")!;
    expect([field("Title").value, field("Summary").value, field("Font").value, field("Corner radius").value, field("Spacing unit").value])
      .toEqual(["Emberfall screens", "The title screen and the in-game HUD.", "rounded", "12", "8"]);
    await type(field("Title"), "Emberfall: the remake");
    await type(field("Summary"), "");
    await type(field("Primary"), "#123456");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(field("Font"), "serif");
      field("Font").dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(field("Corner radius"), "4");
    // A number out of range does not change the design until it fits; leaving the field shows the design's value.
    await type(field("Spacing unit"), "1");
    expect(field("Spacing unit").value).toBe("1");
    await act(async () => { field("Spacing unit").dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(field("Spacing unit").value).toBe("8");
    await type(field("Spacing unit"), "12");
    const canvas = container.querySelector('[data-testid="canvas"]')!;
    expect([canvas.getAttribute("data-font"), canvas.getAttribute("data-radius")]).toEqual(["serif", "4"]);
    // Escape closes the panel; the edits wait for Save.
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(container.querySelector('[role="dialog"][aria-label="Look and name"]')).toBeNull();
    await press(button("Save"));
    const saved = client.saves[0]!.design;
    expect([saved.title, saved.summary, saved.tokens.colors.primary, saved.tokens.font, saved.tokens.radius, saved.tokens.spacing])
      .toEqual(["Emberfall: the remake", undefined, "#123456", "serif", 4, 12]);
    expect("summary" in saved).toBe(false);
    // An emptied title is caught before anything is sent.
    await press(button("Look"));
    await type(container.querySelector<HTMLInputElement>('[role="dialog"] input')!, "");
    await press(button("Done"));
    await press(button("Save"));
    expect(client.saves).toHaveLength(1);
    expect(container.querySelector('[role="alert"].design-workspace__notice')?.textContent).toBe("The design needs a title.");
  }, fixtures);

  await assertUICase("ADR-403/UI-175: the Look panel sets a heading font and a type scale; Same as the font and Regular leave them out", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()]]));
    await render(client, [designSummary(emberfallView())]);
    await startEditing();
    await press(button("Look"));
    // The panel is drawn anew each time it opens.
    const field = (label: string) => [...container.querySelectorAll('[role="dialog"][aria-label="Look and name"] label')]
      .find((entry) => entry.textContent?.startsWith(label))!.querySelector<HTMLSelectElement>("select")!;
    const choose = async (label: string, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(field(label), value);
        field(label).dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    // The font list offers the bundled fonts; the heading font starts as the font, and the scale as Regular.
    expect([...field("Font").options].map(({ textContent }) => textContent)).toEqual(["Sans", "Serif", "Mono", "Rounded (Nunito)", "Inter", "Outfit", "Space Grotesk",
      "Playfair Display", "Bebas Neue (headings)", "Caveat (headings)",
      // ADR-479: the ten families bundled after them.
      "Instrument Serif (headings)", "Instrument Sans", "Newsreader", "Bitter", "Bricolage Grotesque", "Manrope", "DM Sans", "Sora", "IBM Plex Sans", "JetBrains Mono"]);
    expect([field("Heading font").value, field("Type scale").value]).toEqual(["", "regular"]);
    await choose("Font", "inter");
    await choose("Heading font", "playfair-display");
    await choose("Type scale", "expressive");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    await press(button("Save"));
    const saved = client.saves[0]!.design.tokens;
    expect([saved.font, saved.headingFont, saved.scale]).toEqual(["inter", "playfair-display", "expressive"]);
    // Same as the font and Regular take them out again.
    await press(button("Look"));
    await choose("Heading font", "");
    await choose("Type scale", "regular");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    await press(button("Save"));
    const plain = client.saves[1]!.design.tokens;
    expect(["headingFont" in plain, "scale" in plain, plain.font]).toEqual([false, false, "inter"]);
  }, fixtures);

  await assertUICase("ADR-389/UI-175: a subagent's save says so; the Look panel turns the wireframe look on and off as an edit Save records", async () => {
    const client = new FakeProjectDesigns(new Map([["shop", shopView()], ["emberfall", emberfallView()]]));
    const props = await render(client, [designSummary(shopView()), designSummary(emberfallView())]);
    const bar = container.querySelector<HTMLElement>(".design-workspace__meta")!;
    expect([bar.textContent?.trim(), bar.title]).toEqual(["Revision 2, saved by a subagent", "designer.sub-1a2b3c"]);
    const canvas = () => container.querySelector('[data-testid="canvas"]')!;
    const wireframeNote = () => container.querySelector(".design-workspace__wireframe")?.textContent;
    expect([canvas().getAttribute("data-wireframe"), canvas().getAttribute("data-screens"), wireframeNote()]).toEqual(["true", "overview orders pay", "Wireframe"]);
    expect([...container.querySelectorAll<HTMLOptionElement>(".design-workspace__history option")].map(({ textContent }) => textContent))
      .toEqual(["Latest", "Revision 1, by the Agent"]);
    // Turning the wireframe off shows the colors again, as an edit; Save leaves the flag out.
    await startEditing();
    await press(button("Look"));
    const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Look and name"]')!;
    const wireframe = () => panel().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect([wireframe().checked, panel().querySelector("fieldset")!.disabled]).toEqual([true, true]);
    await press(wireframe());
    expect([canvas().getAttribute("data-wireframe"), panel().querySelector("fieldset")!.disabled, wireframeNote()]).toEqual(["false", false, undefined]);
    await press(button("Done"));
    await press(button("Save"));
    expect([client.saves[0]!.expectedRevision, "wireframe" in client.saves[0]!.design]).toEqual([2, false]);
    expect(meta()?.trim()).toBe("Revision 3, saved by you");
    // On again, it is saved as a wireframe.
    await press(button("Look"));
    await press(wireframe());
    await press(button("Done"));
    await press(button("Save"));
    expect(client.saves[1]!.design.wireframe).toBe(true);
    // A newer revision from a subagent opens by itself and says who saved it.
    const newer = shopView({ revision: 5, savedByAgent: "designer.sub-4d5e6f" });
    client.views.set("shop", newer);
    await act(async () => { root.render(<DesignWorkspace {...props} cockpit={{ ...props.cockpit, workHierarchy: { ...props.cockpit.workHierarchy!,
      designs: [designSummary(newer), designSummary(emberfallView())] } }} />); });
    await settle();
    expect([meta()?.trim(), notice(), container.querySelector<HTMLElement>(".design-workspace__meta")!.title])
      .toEqual(["Revision 5, saved by a subagent", "A subagent saved revision 5.", "designer.sub-4d5e6f"]);
  }, fixtures);

  await assertUICase("ADR-389/ADR-402/UI-175: Design mode opens in Click through: links go between screens read only and lead back, a screen not designed yet says so, and turning it off brings the editing tools", async () => {
    const client = new FakeProjectDesigns(new Map([["shop", shopView()]]));
    await render(client, [designSummary(shopView())]);
    const canvas = () => container.querySelector('[data-testid="canvas"]')!;
    const tools = () => [".design-workspace__new", ".design-workspace__look", ".design-workspace__save", 'button[aria-label="Add a screen"]',
      'button[aria-label="Screen actions"]'].map((selector) => container.querySelector(selector) !== null);
    // The design opens to read across the canvas: of the tools for changing it, only Remove shows.
    expect([button("Click through").getAttribute("aria-pressed"), canvas().getAttribute("data-read-only"), container.querySelector(".design-workspace__banner")])
      .toEqual(["true", "true", null]);
    expect([tools(), container.querySelector(".design-workspace__remove") !== null]).toEqual([[false, false, false, false, false], true]);
    await press(button("Follow pay"));
    expect([selectedTab(), canvas().getAttribute("data-screen")]).toEqual(["Pay", "pay"]);
    await press(button("Follow orders"));
    expect(selectedTab()).toBe("Orders");
    // Back retraces the links followed, one screen at a time.
    await press(button("Back"));
    expect(selectedTab()).toBe("Pay");
    // A screen not designed yet stays put and says so.
    await press(button("Follow receipt"));
    expect([selectedTab(), notice()]).toEqual(["Pay", "This goes to the screen receipt, which is not designed yet."]);
    await press(button("Back"));
    expect([selectedTab(), container.querySelector(".design-workspace__back")]).toEqual(["Overview", null]);
    // Choosing a screen yourself starts a new trail.
    await press(button("Follow orders"));
    await press(tab("Overview"));
    expect(container.querySelector(".design-workspace__back")).toBeNull();
    // Turned off, the screen is edited: links do not follow, and the tools for changing the design appear.
    await startEditing();
    expect([button("Click through").getAttribute("aria-pressed"), canvas().getAttribute("data-read-only")]).toEqual(["false", "false"]);
    expect([...canvas().querySelectorAll("button")].some(({ textContent }) => textContent?.startsWith("Follow"))).toBe(false);
    expect([tools(), button("Saved").disabled]).toEqual([[true, true, true, true, true], true]);
    // Back in Click through, edits not yet saved keep Save in view.
    await press(button("Drop the first block"));
    await press(button("Click through"));
    expect([button("Click through").getAttribute("aria-pressed"), button("Save").disabled, container.querySelector(".design-workspace__look")])
      .toEqual(["true", false, null]);
    expect(client.saves).toEqual([]);
  }, fixtures);

  await assertUICase("ADR-402/UI-175: Device previews the screens as Web, Desktop, Tablet or Phone; a choice holds across the design's screens, is no edit, and starts over with another design", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView()], ["sign-in", signInView()]]));
    await render(client, [designSummary(emberfallView()), designSummary(signInView())]);
    const canvas = () => container.querySelector('[data-testid="canvas"]')!;
    const device = () => container.querySelector<HTMLSelectElement>(".design-workspace__device select")!;
    expect([...device().options].map(({ value, textContent }) => [value, textContent]))
      .toEqual([["web", "Web"], ["desktop", "Desktop"], ["tablet", "Tablet"], ["phone", "Phone"]]);
    // Until the human chooses, each screen shows on its own device, at that device's width.
    expect([device().value, canvas().getAttribute("data-device"), canvas().getAttribute("data-fit")]).toEqual(["desktop", "desktop", "true"]);
    await press(tab("In-game HUD"));
    expect([device().value, canvas().getAttribute("data-device")]).toEqual(["tablet", "tablet"]);
    // A chosen device holds across the screens, in Click through and while editing, and leaves nothing to save.
    await choose("Device", "web");
    await press(tab("Title screen"));
    expect([device().value, canvas().getAttribute("data-device")]).toEqual(["web", "web"]);
    await startEditing();
    expect([canvas().getAttribute("data-device"), canvas().getAttribute("data-read-only"), button("Saved").disabled]).toEqual(["web", "false", true]);
    await choose("Device", "tablet");
    expect([canvas().getAttribute("data-device"), button("Saved").disabled]).toEqual(["tablet", true]);
    // Another design opens in Click through on its own screens' devices.
    await change(picker(), "sign-in");
    expect([device().value, canvas().getAttribute("data-device"), button("Click through").getAttribute("aria-pressed")]).toEqual(["phone", "phone", "true"]);
    expect(client.saves).toEqual([]);
  }, fixtures);

  await assertUICase("ADR-389 stage B/UI-175: components open as tabs after the screens, edit like screens and save with the design; one a screen places is not deleted", async () => {
    const client = new FakeProjectDesigns(new Map([["storefront", storefrontView()]]));
    await render(client, [designSummary(storefrontView())]);
    const canvas = () => container.querySelector('[data-testid="canvas"]')!;
    // ADR-402: components are for editing; Click through shows the screens alone.
    expect(tabs()).toEqual(["Shop", "Product", "Cart"]);
    await startEditing();
    expect(tabs()).toEqual(["Shop", "Product", "Cart", "Header", "Product card"]);
    expect([canvas().getAttribute("data-part"), canvas().getAttribute("data-components")]).toEqual(["screen", "header product-card"]);
    // A component opens in the canvas in place of the screen, without Click through or a device, and says what changing it does.
    await press(tab("Header"));
    expect([selectedTab(), canvas().getAttribute("data-part"), canvas().getAttribute("data-screen")]).toEqual(["Header", "component", "header"]);
    expect(container.querySelector(".design-workspace__banner")?.textContent).toBe("The component “Header”: every screen that places it changes with it.");
    expect([container.querySelector(".design-workspace__follow"), container.querySelector(".design-workspace__device")]).toEqual([null, null]);
    // Its edits are the design's: Save records them with the screens, and the component stays open.
    await press(button("Drop the first block"));
    await press(button("Save"));
    expect(client.saves[0]!.design.components!.map(({ id, content }) => [id, content.length])).toEqual([["header", 0], ["product-card", 1]]);
    expect(client.saves[0]!.design.screens.map(({ id }) => id)).toEqual(["shop", "product", "cart"]);
    expect([selectedTab(), canvas().getAttribute("data-screen")]).toEqual(["Header", "header"]);
    // Renamed in place, it keeps its id; its menu renames and deletes.
    await act(async () => { tab("Header").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Rename Header"]')!;
    await type(field, "Site header");
    await key(field, "Enter");
    expect(tabs()).toEqual(["Shop", "Product", "Cart", "Site header", "Product card"]);
    await press(button("Component actions"));
    expect(menuItems()).toEqual(["Rename", "Delete component"]);
    // One the screens place stays, and the bar says where it is placed.
    await press(menuItem("Delete component"));
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("“Site header” is placed 2 times on the screens. Remove those Component blocks first, then delete it.");
    await press(button("OK"));
    expect(tabs()).toContain("Site header");
    await press(button("Save"));
    expect(client.saves[1]!.design.components!.map(({ id, title }) => [id, title])).toEqual([["header", "Site header"], ["product-card", "Product card"]]);
    // Choosing a screen closes the component.
    await press(tab("Cart"));
    expect([selectedTab(), canvas().getAttribute("data-part"), container.querySelector(".design-workspace__banner")]).toEqual(["Cart", "screen", null]);
  }, fixtures);

  await assertUICase("ADR-389 stage B/UI-175: Make component turns the selected block into a component placed where it was; a component placed nowhere is deleted", async () => {
    const client = new FakeProjectDesigns(new Map([["storefront", storefrontView()]]));
    await render(client, [designSummary(storefrontView())]);
    await startEditing();
    const canvas = () => container.querySelector('[data-testid="canvas"]')!;
    const blocks = () => JSON.parse(container.querySelector('[data-testid="blocks"]')!.textContent!) as ProjectDesignBlock[];
    // Nothing selected, or a Component block selected, offers nothing to make.
    expect(container.querySelector(".design-workspace__make-component")).toBeNull();
    await press(button("Select the first block"));
    expect(container.querySelector(".design-workspace__make-component")).toBeNull();
    await press(tab("Cart"));
    await press(button("Select the first block"));
    await press(button("Make component"));
    expect(notice()).toBe("Made the component “List”. Place it on other screens from Blocks › Components; edit it in its own tab.");
    expect(blocks()).toEqual([{ type: "Component", props: { id: "lines", use: "list" } }]);
    expect([tabs(), canvas().getAttribute("data-components")]).toEqual([["Shop", "Product", "Cart", "Header", "Product card", "List"], "header product-card list"]);
    await press(button("Save"));
    const saved = client.saves[0]!.design;
    expect(saved.components!.at(-1)).toEqual({ id: "list", title: "List", content: [storefrontView().screens[2]!.content[0]] });
    expect(saved.screens[2]!.content).toEqual([{ type: "Component", props: { id: "lines", use: "list" } }]);
    // A component no screen places opens saying so, and is deleted after confirming.
    await press(tab("Product"));
    await press(button("Select the first block"));
    expect(container.querySelector(".design-workspace__make-component")).toBeNull();
    const placed = new FakeProjectDesigns(new Map([["storefront", storefrontView({ components: [...storefrontView().components!, { id: "footer", title: "Footer", content: [] }] })]]));
    act(() => root.unmount());
    root = createRoot(container);
    await render(placed, [designSummary(storefrontView())]);
    await startEditing();
    await press(tab("Footer"));
    expect(container.querySelector(".design-workspace__banner")?.textContent).toBe("The component “Footer”: no screen places it yet.");
    await press(button("Component actions"));
    await press(menuItem("Delete component"));
    await press(button("Delete"));
    expect([tabs(), selectedTab()]).toEqual([["Shop", "Product", "Cart", "Header", "Product card"], "Shop"]);
    await press(button("Save"));
    expect(placed.saves[0]!.design.components!.map(({ id }) => id)).toEqual(["header", "product-card"]);
  }, fixtures);

  await assertUICase("ADR-390/UI-175: a screen's bars travel with its edits and its save; a block chosen in a bar is in view and becomes a component there; a block deleted from a component takes its settings with it", async () => {
    const client = new FakeProjectDesigns(new Map([["courier", courierView()]]));
    const onDesignInView = vi.fn();
    await render(client, [designSummary(courierView())], undefined, { onDesignInView });
    await startEditing();
    const bars = () => JSON.parse(container.querySelector('[data-testid="bars"]')!.textContent!) as { top: ProjectDesignBlock[]; bottom: ProjectDesignBlock[] };
    const ids = (blocks: readonly ProjectDesignBlock[] | undefined) => blocks?.map(({ props }) => props.id);
    expect([ids(bars().top), ids(bars().bottom)]).toEqual([["app-bar"], ["tab-bar"]]);
    // An edit in the content keeps the bars, and a block pinned to the bottom bar saves there.
    await press(button("Touch nothing"));
    expect(button("Saved").disabled).toBe(true);
    await press(button("Pin the first block to the bottom"));
    expect(ids(bars().bottom)).toEqual(["tab-bar", "search"]);
    await press(button("Save"));
    const home = client.saves[0]!.design.screens[0]!;
    expect([ids(home.top), ids(home.content), ids(home.bottom)]).toEqual([["app-bar"], ["kitchens", "courier"], ["tab-bar", "search"]]);
    expect(client.saves[0]!.design.screens[1]).toEqual(courierView().screens[1]);
    // Emptied bars are left out, as the service stores them.
    await press(button("Clear the bars"));
    await press(button("Save"));
    expect(Object.keys(client.saves[1]!.design.screens[0]!)).toEqual(["id", "title", "device", "content"]);
    // A block chosen in a bar is the block in view, and Make component turns it into a component placed in that bar.
    await press(tab("Spicy beef noodles"));
    await press(button("Select the top bar's first block"));
    expect(onDesignInView.mock.calls.at(-1)![0].label).toBe("Courier › Spicy beef noodles › Stack back-bar");
    await press(button("Make component"));
    expect(ids(bars().top)).toEqual(["back-bar"]);
    expect(bars().top[0]).toEqual({ type: "Component", props: { id: "back-bar", use: "stack" } });
    // Deleting a component's blocks takes their settings with it on every screen that places it.
    await press(tab("Tab bar"));
    await press(button("Drop the first block"));
    await press(button("Save"));
    const saved = client.saves.at(-1)!.design;
    expect([saved.components!.map(({ id, content }) => [id, content.length]), saved.screens[1]!.bottom, saved.screens[1]!.top])
      .toEqual([[["tab-bar", 0], ["stack", 1]], [{ type: "Component", props: { id: "tab-bar", use: "tab-bar" } }], [{ type: "Component", props: { id: "back-bar", use: "stack" } }]]);
  }, fixtures);

  await assertUICase("ADR-390/UI-175: a design holds forty screens; the screen bar adds one until the fortieth", async () => {
    const many = (count: number) => courierView({ screens: Array.from({ length: count }, (_, index) => ({ id: `s${index}`, title: `Screen ${index}`, content: [] })),
      components: undefined });
    const client = new FakeProjectDesigns(new Map([["courier", many(39)]]));
    await render(client, [designSummary(many(39))]);
    await startEditing();
    expect([DESIGN_SCREEN_LIMITS.screens, tabs().length]).toEqual([40, 39]);
    await press(button("Add a screen"));
    expect([tabs().length, selectedTab(), container.querySelector('button[aria-label="Add a screen"]')]).toEqual([40, "Screen 40", null]);
    await press(button("Save"));
    expect(client.saves[0]!.design.screens).toHaveLength(40);
  }, fixtures);

  await assertUICase("ADR-389 stage B/UI-175: the open design's pictures are read once through the service and given to the canvas; the Picture field lists the project's pictures on request", async () => {
    const made: string[] = [];
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: (blob: Blob) => { made.push(blob.type); return `blob:picture-${made.length}`; },
      revokeObjectURL: vi.fn() }));
    const client = new FakeProjectDesigns(new Map([["storefront", storefrontView()]]));
    client.pictures.set(STOREFRONT_LOGO, new Blob([new Uint8Array([0x47, 0x49, 0x46])], { type: "image/gif" }));
    client.choices = [{ image: STOREFRONT_PHOTO, title: "beans.png", from: "input" }, { image: STOREFRONT_LOGO, title: "logo.png", from: "deliverable" }];
    await render(client, [designSummary(storefrontView())]);
    const pictures = () => JSON.parse(container.querySelector('[data-testid="pictures"]')!.textContent!) as [string, string | null][];
    // The shop places the header and the product card: the logo shows, and the photo the project cannot show stays a placeholder.
    expect(pictures()).toEqual([[STOREFRONT_LOGO, "blob:picture-1"], [STOREFRONT_PHOTO, null]]);
    expect([...client.pictureReads].sort()).toEqual([STOREFRONT_LOGO, STOREFRONT_PHOTO].sort());
    expect(made).toEqual(["image/gif"]);
    // Another screen and the component, opened while editing, reuse what was read.
    await startEditing();
    await press(tab("Header"));
    expect(pictures()).toEqual([[STOREFRONT_LOGO, "blob:picture-1"]]);
    expect(client.pictureReads).toHaveLength(2);
    // The Picture field's choices are listed only when asked for.
    expect([client.choiceReads, JSON.parse(container.querySelector('[data-testid="choices"]')!.textContent!)]).toEqual([0, null]);
    await press(button("List pictures"));
    expect(JSON.parse(container.querySelector('[data-testid="choices"]')!.textContent!)).toEqual(client.choices);
    expect(client.choiceReads).toBe(1);
    // A failed listing says so, and asking again tries again.
    client.choices = "failed";
    await press(button("List pictures"));
    expect(JSON.parse(container.querySelector('[data-testid="choices"]')!.textContent!)).toBe("failed");
    // An earlier revision is read only: its pictures show, but nothing is offered to choose.
    client.views.set("storefront@1", storefrontView());
    client.views.set("storefront", storefrontView({ revision: 2, history: [{ revision: 2, title: "Storefront", savedAt: "2026-10-11T13:00:00.000Z", savedBy: "human" },
      ...storefrontView().history!] }));
    act(() => root.unmount());
    root = createRoot(container);
    await render(client, [designSummary(storefrontView({ revision: 2 }))]);
    await choose("History", "1");
    expect([container.querySelector('[data-testid="canvas"]')!.getAttribute("data-read-only"), container.querySelector('button[aria-label="List pictures"], button')
      && [...container.querySelectorAll("button")].some(({ textContent }) => textContent === "List pictures")]).toEqual(["true", false]);
  }, fixtures);

  await assertUICase("ADR-366/UI-175: the render page draws every screen read-only with its title, device and width, or one screen alone, and says once that it is drawn", async () => {
    const { DesignRenderPage, DESIGN_DEVICE_WIDTHS } = await import("../../design-render/DesignRenderPage.js");
    expect(DESIGN_DEVICE_WIDTHS).toEqual({ desktop: 1280, tablet: 768, phone: 390 });
    const drawn = vi.fn();
    const mixed = emberfallView({ screens: [...emberfallView().screens, { ...signInView().screens[0]!, id: "sign-in" }] });
    await act(async () => { root.render(<DesignRenderPage view={mixed} screens={mixed.screens} single={false} onDrawn={drawn} />); });
    expect(container.querySelector("main")?.getAttribute("aria-label")).toBe("Emberfall screens, revision 3");
    expect([container.querySelector("h1")?.textContent, container.querySelector("header p")?.textContent]).toEqual(["Emberfall screens", "Designs/emberfall · revision 3"]);
    expect([...container.querySelectorAll("h2")].map(({ textContent }) => textContent))
      .toEqual(["Title screendesktop · 1280 px", "In-game HUDtablet · 768 px", "Sign inphone · 390 px"]);
    const canvases = [...container.querySelectorAll('[data-testid="canvas"]')];
    expect(canvases.map((canvas) => [canvas.getAttribute("data-screen"), canvas.getAttribute("data-read-only"), canvas.getAttribute("data-device")]))
      .toEqual([["title", "true", "desktop"], ["hud", "true", "tablet"], ["sign-in", "true", "phone"]]);
    expect(drawn).toHaveBeenCalledTimes(1);
    // ADR-389 stage B: the page draws components and loads each picture from its own grant, beside the page.
    const storefront = storefrontView();
    await act(async () => { root.render(<DesignRenderPage view={storefront} screens={[storefront.screens[0]!]} single onDrawn={vi.fn()} />); });
    expect(container.querySelector('[data-testid="canvas"]')!.getAttribute("data-components")).toBe("header product-card");
    expect(JSON.parse(container.querySelector('[data-testid="pictures"]')!.textContent!)).toEqual([
      [STOREFRONT_LOGO, `./image?ref=${encodeURIComponent(STOREFRONT_LOGO)}`], [STOREFRONT_PHOTO, `./image?ref=${encodeURIComponent(STOREFRONT_PHOTO)}`]]);
    // One screen, as the renderer captures it, fills the page with nothing around it.
    const one = vi.fn();
    await act(async () => { root.render(<DesignRenderPage view={mixed} screens={[mixed.screens[2]!]} single onDrawn={one} />); });
    expect(container.querySelector("main")?.className).toBe("design-render design-render--single");
    expect([container.querySelector("header"), container.querySelector("h2")]).toEqual([null, null]);
    expect([...container.querySelectorAll("section")].map((section) => [section.getAttribute("data-screen-id"), section.getAttribute("data-device")]))
      .toEqual([["sign-in", "phone"]]);
    expect(one).toHaveBeenCalledTimes(1);
  }, fixtures);

  await assertUICase("ADR-404/UI-175/NFR-SEC-001: an HTML design shows in the isolated design view and never in this window: one link per revision, screens by address, the device's width by zoom, clear of the floating chat wherever it is (ADR-406)", async () => {
    const chat: StageChat = { window: [700, 380, 380, 380] };
    const restore = htmlStage(chat);
    const client = new FakeProjectDesigns(new Map([["bakery", bakeryHtmlView()]]));
    const webview = new FakeDesignViewWebview();
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    const token = `001${"t".repeat(40)}`;
    // One link for the revision, on the screen shown; the view docks beside the chat at the phone's width, drawn full size.
    expect(client.viewLinks).toEqual([{ projectId: "project-1", name: "bakery", revision: 2, screen: "home" }]);
    expect(webview.opens).toEqual([{ projectId: "project-1", sessionGeneration: webview.session, url: `http://127.0.0.1:43210/d/${token}/?screen=home`,
      bounds: { x: 201, y: 80, width: 390, height: 700 }, zoom: 1 }]);
    expect(webview.layouts.at(-1)).toEqual({ projectId: "project-1", sessionGeneration: webview.session, bounds: { x: 201, y: 80, width: 390, height: 700 }, zoom: 1, visible: true });
    // The design's markup never reaches this window: no canvas, no frame, none of its words; and no tools edit it here.
    expect([container.querySelector('[data-testid="canvas"]'), container.querySelector("iframe"), document.body.innerHTML.includes(BAKERY_MARKUP_MARK)]).toEqual([null, null, false]);
    expect([...container.querySelectorAll("button")].map(({ textContent }) => textContent)).not.toContain("Click through");
    expect([container.querySelector(".design-workspace__html")?.textContent, container.querySelector(".design-workspace__look")]).toEqual(["HTML", null]);
    // Another screen opens in the same view with the same link.
    await press(tab("Cart"));
    expect([client.viewLinks.length, webview.opens.at(-1)?.url]).toEqual([1, `http://127.0.0.1:43210/d/${token}/?screen=cart`]);
    // A link followed in the view moves the screen bar there, with the way back, and loads nothing again.
    await act(async () => { webview.report({ projectId: "project-1", sessionGeneration: webview.session!, screen: "home" }); });
    await settle();
    expect([selectedTab(), webview.opens.length]).toEqual(["Home", 2]);
    // Another session's page, or another project's, moves nothing.
    await act(async () => { webview.report({ projectId: "project-1", sessionGeneration: webview.session! + 1, screen: "cart" }); });
    await act(async () => { webview.report({ projectId: "project-2", sessionGeneration: webview.session!, screen: "cart" }); });
    await settle();
    expect(selectedTab()).toBe("Home");
    await press(button("Back"));
    expect([selectedTab(), webview.opens.at(-1)?.url]).toEqual(["Cart", `http://127.0.0.1:43210/d/${token}/?screen=cart`]);
    // ADR-406: dragged to the upper left, the chat leaves the view the right side; at the top middle, the side below; minimized,
    // only its bubble at the lower right. Each move lays the view out again and loads nothing.
    const moved = async (place: StageChat) => {
      Object.assign(chat, { window: undefined, bubble: undefined }, place);
      await act(async () => { window.dispatchEvent(new Event(CHAT_MOVED_EVENT)); });
      await settle();
      return webview.layouts.at(-1);
    };
    expect(await moved({ window: [116, 96, 380, 380] })).toMatchObject({ bounds: { x: 607, y: 80, width: 390, height: 700 }, zoom: 1, visible: true });
    expect(await moved({ window: [440, 96, 320, 380] })).toMatchObject({ bounds: { x: 405, y: 484, width: 390, height: 296 }, zoom: 1, visible: true });
    expect(await moved({ bubble: [1028, 708, 52, 52] })).toMatchObject({ bounds: { x: 365, y: 80, width: 390, height: 700 }, zoom: 1, visible: true });
    expect(await moved({ window: [700, 380, 380, 380] })).toMatchObject({ bounds: { x: 201, y: 80, width: 390, height: 700 } });
    expect(webview.opens.length).toBe(3);
    // Desktop lays out at 1280 px drawn smaller to fit; the device only lays the view out again.
    await choose("Device", "desktop");
    await settle();
    expect([webview.opens.length, webview.layouts.at(-1)]).toEqual([3, { projectId: "project-1", sessionGeneration: webview.session,
      bounds: { x: 108, y: 80, width: 576, height: 700 }, zoom: 0.45, visible: true }]);
    // A shell dialog hides the view; leaving Design mode closes it. Nothing was saved.
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview, obscured: true });
    expect(webview.layouts.at(-1)?.visible).toBe(false);
    await act(async () => { root.render(<></>); });
    expect([webview.closes, client.saves]).toEqual([["project-1"], []]);
    restore();
  }, fixtures);

  await assertUICase("ADR-404/UI-175: a link running out is renewed without reloading the page on show, a page the listener refused opens again with a fresh link, a failed renewal says so, and a newer revision moves the same view to its own link", async () => {
    const restore = htmlStage();
    const client = new FakeProjectDesigns(new Map([["bakery", bakeryHtmlView()]]));
    const webview = new FakeDesignViewWebview();
    const start = Date.now();
    const address = (link: number, screen: string) => `http://127.0.0.1:43210/d/${String(link).padStart(3, "0")}${"t".repeat(40)}/?screen=${screen}`;
    const report = async (screen: string) => {
      await act(async () => { webview.report({ projectId: "project-1", sessionGeneration: webview.session!, screen }); });
      await settle();
    };
    client.linkExpiresAtMs = start + 5 * 60_000;
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    const session = webview.session;
    // With under a minute left, the next render renews the link; the page on show stays as it is.
    const now = vi.spyOn(Date, "now").mockReturnValue(start + 4.5 * 60_000);
    client.linkExpiresAtMs = start + 20 * 60_000;
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    expect([client.viewLinks.length, webview.opens.map(({ url }) => url)]).toEqual([2, [address(1, "home")]]);
    // A link followed while the first grant still served loaded: the screen bar follows it and nothing loads again.
    await report("cart");
    expect([selectedTab(), webview.opens.length]).toEqual(["Cart", 1]);
    // One followed after that grant ran out was refused by the listener: the renewed link opens it again, without asking anew.
    now.mockReturnValue(start + 6 * 60_000);
    await report("home");
    expect([selectedTab(), client.viewLinks.length, webview.opens.at(-1)?.url]).toEqual(["Home", 2, address(2, "home")]);
    // A renewal that fails hides the view, so the reason and Retry show; Retry brings the page back without loading it again.
    now.mockReturnValue(start + 19.5 * 60_000);
    client.viewLinkRefusal = "DESIGN_RENDER_FAILED";
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    expect([webview.layouts.at(-1)?.visible, container.querySelector(".design-html-view__state")?.textContent]).toEqual([false, "Couldn’t open this design. Retry"]);
    client.viewLinkRefusal = undefined;
    client.linkExpiresAtMs = start + 40 * 60_000;
    await press(button("Retry"));
    expect([client.viewLinks.length, webview.opens.length, webview.layouts.at(-1)?.visible]).toEqual([4, 2, true]);
    // Long after every grant ran out the human follows a link: a fresh link opens that screen.
    now.mockReturnValue(start + 45 * 60_000);
    client.linkExpiresAtMs = start + 60 * 60_000;
    await report("cart");
    expect(client.viewLinks.map(({ revision, screen }) => [revision, screen])).toEqual([[2, "home"], [2, "home"], [2, "home"], [2, "home"], [2, "cart"]]);
    expect([selectedTab(), webview.opens.at(-1)?.url]).toEqual(["Cart", address(5, "cart")]);
    // The Agent saves revision 3: it opens by itself, in the same view session, with its own link.
    client.views.set("bakery", bakeryHtmlView({ revision: 3 }));
    await render(client, [designSummary(bakeryHtmlView({ revision: 3 }))], undefined, { designView: webview });
    expect([client.viewLinks.at(-1), webview.opens.at(-1)?.url, webview.session]).toEqual([{ projectId: "project-1", name: "bakery", revision: 3, screen: "cart" },
      address(6, "cart"), session]);
    now.mockRestore();
    restore();
  }, fixtures);

  await assertUICase("UI-175: empty screens wait for real content and a newer revision replaces the animation in place", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:screen", revokeObjectURL: vi.fn() }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const screens = bakeryHtmlView().screens.map(screen => ({ ...screen, html: `<main aria-label="${screen.title}"></main>` }));
    const empty = bakeryHtmlView({ screens, pendingScreens: ["home", "cart"] });
    const partial = bakeryHtmlView({ revision: 3, screens: [screens[0]!, bakeryHtmlView().screens[1]!], pendingScreens: ["home"] });
    const complete = bakeryHtmlView({ revision: 5 });
    const client = new FakeProjectDesigns(new Map([["bakery", empty], ["bakery@1", { ...empty, revision: 1 }]]));
    client.screenPictures.set("bakery/cart@3", new Blob(["cart"]));
    client.screenPictures.set("bakery/home@5", new Blob(["home"]));
    const progress = () => container.querySelector(".design-progress");
    const image = () => container.querySelector("img[alt]")?.getAttribute("alt");
    await render(client, [designSummary(empty)]);
    expect(progress()?.textContent).toContain("Design in progressHome · 0 of 2 screens ready");
    expect(progress()?.querySelector(".design-progress__line")).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"][data-pending]')).toHaveLength(2);
    expect(container.querySelector(".design-workspace__point")).toBeNull();
    expect([client.screenPictureReads, client.viewLinks]).toEqual([[], []]);
    client.views.set("bakery", partial);
    await render(client, [designSummary(partial)]);
    expect(progress()?.textContent).toContain("1 of 2 screens ready");
    expect(container.querySelectorAll('[role="tab"][data-pending]')).toHaveLength(1);
    await press(button("View Cart"));
    expect([progress(), image()]).toEqual([null, "Cart, as designed"]);
    await press(tab("Home"));
    expect(progress()?.getAttribute("data-live")).toBe("true");
    const layout = bakeryHtmlView({ revision: 4 });
    client.views.set("bakery", layout);
    await render(client, [{ ...designSummary(layout), pendingScreens: ["home"] }]);
    client.views.set("bakery", complete);
    await render(client, [{ ...designSummary(complete), pendingScreens: ["home"] }]);
    expect(progress()?.textContent).toContain("1 of 2 screens ready");
    expect(client.screenPictureReads).toEqual(["bakery/cart@3"]);
    // When Task Output arrives, even the same design revision must now open.
    const reads = client.reads.length;
    await render(client, [designSummary(complete)]);
    expect(client.reads.length).toBe(reads);
    expect([progress(), image(), client.screenPictureReads]).toEqual([null, "Home, as designed", ["bakery/cart@3", "bakery/home@5"]]);
    expect(container.querySelector("[data-pending]")).toBeNull();
    await choose("History", "1");
    expect(progress()?.getAttribute("data-live")).toBe("false");
    expect(progress()?.textContent).toContain("Empty screen in this revision");
  }, fixtures);

  await assertUICase("ADR-404/UI-175: without the isolated view an HTML design shows as the picture Orchestra draws; a view that cannot open or a missing browser says so", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:screen-1", revokeObjectURL: vi.fn() }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const client = new FakeProjectDesigns(new Map([["bakery", bakeryHtmlView()]]));
    client.screenPictures.set("bakery/home@2", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }));
    await render(client, [designSummary(bakeryHtmlView())]);
    const picture = () => container.querySelector<HTMLImageElement>(".design-html-view__figure img");
    expect([picture()?.getAttribute("src"), picture()?.alt, client.screenPictureReads, client.viewLinks]).toEqual(["blob:screen-1", "Home, as designed", ["bakery/home@2"], []]);
    expect(document.body.innerHTML.includes(BAKERY_MARKUP_MARK)).toBe(false);
    // A screen it cannot draw offers a retry; without Orchestra's browser it says what is missing.
    await press(tab("Cart"));
    expect(container.querySelector(".design-html-view__state")?.textContent).toBe("Couldn’t draw this screen. Retry");
    client.screenPictureRefusal = "DESIGN_RENDER_UNAVAILABLE";
    await press(button("Retry"));
    expect(container.querySelector(".design-html-view__state")?.textContent).toBe("Showing HTML designs needs Orchestra’s browser, which isn’t set up on this computer.");
    // A native view that cannot open falls back to the picture and closes what it started.
    const webview = new FakeDesignViewWebview();
    webview.openRefusal = "DESIGN_VIEW_WEBVIEW_CREATE_FAILED";
    client.screenPictureRefusal = undefined;
    const restore = htmlStage();
    await act(async () => { root.render(<></>); });
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    expect([webview.opens.length, picture()?.getAttribute("src"), webview.closes]).toEqual([1, "blob:screen-1", ["project-1"]]);
    restore();
  }, fixtures);

  await assertUICase("ADR-498/UI-175: Point shows an HTML screen's picture with its elements in place of the live view; the element pointed at names the message to the Agent", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:point-1", revokeObjectURL: vi.fn() }));
    const restore = htmlStage();
    const client = new FakeProjectDesigns(new Map([["bakery", bakeryHtmlView()]]));
    client.screenPictures.set("bakery/home@2", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }));
    client.screenElementMaps.set("bakery/home@2", { name: "bakery", revision: 2, screenId: "home", width: 390, height: 844, elements: [
      { path: "section", tag: "section", text: "Crumb & Co.", box: { x: 0, y: 0, width: 390, height: 300 } },
      { path: "section > h1", tag: "h1", text: "Crumb & Co.", box: { x: 20, y: 32, width: 350, height: 48 } },
      { path: "section > a", tag: "a", text: "Order for pickup", box: { x: 20, y: 200, width: 180, height: 44 } }] });
    const webview = new FakeDesignViewWebview();
    const offered: (DesignInView | undefined)[] = [];
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview, onDesignInView: (design) => { offered.push(design); } });
    expect(offered.at(-1)?.label).toBe("Crumb & Co. › Home");
    // Point hides the isolated view and shows the screen's picture with a box over each element, reachable by keyboard.
    expect(button("Point").getAttribute("aria-pressed")).toBe("false");
    await press(button("Point"));
    expect([button("Point").getAttribute("aria-pressed"), webview.layouts.at(-1)?.visible]).toEqual(["true", false]);
    expect([client.screenPictureReads, client.screenElementReads]).toEqual([["bakery/home@2"], ["bakery/home@2"]]);
    const targets = () => [...container.querySelectorAll<HTMLButtonElement>(".point-picker__target")];
    expect(targets().map((target) => target.getAttribute("aria-label"))).toEqual(["Section “Crumb & Co.”", "Heading “Crumb & Co.”", "Link “Order for pickup”"]);
    expect(targets().map((target) => target.tabIndex)).toEqual([0, -1, -1]);
    expect(targets()[2]!.style.left).toBe(`${(20 / 390) * 100}%`);
    await act(async () => { targets()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(document.activeElement).toBe(targets()[2]);
    // Pointing at the link names it; the message carries the design, revision, screen and element, never its box or the markup.
    await press(targets()[2]!);
    expect([offered.at(-1)?.key, offered.at(-1)?.label]).toEqual(["bakery:home:section > a", "Crumb & Co. › Home › Link “Order for pickup”"]);
    let prepared: Awaited<ReturnType<DesignInView["prepare"]>> | undefined;
    await act(async () => { prepared = await offered.at(-1)!.prepare(); });
    expect(prepared).toEqual({ focus: { name: "bakery", revision: 2, screenId: "home", element: { path: "section > a", tag: "a", text: "Order for pickup" } } });
    expect(targets()[2]!.getAttribute("aria-pressed")).toBe("true");
    // Pointing at it again lets it go; Escape goes back to the live view, laid out visible again.
    await press(targets()[2]!);
    expect(offered.at(-1)?.label).toBe("Crumb & Co. › Home");
    await press(targets()[1]!);
    await act(async () => { targets()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    expect([container.querySelector(".point-picker"), webview.layouts.at(-1)?.visible, offered.at(-1)?.label])
      .toEqual([null, true, "Crumb & Co. › Home › Heading “Crumb & Co.”"]);
    // Another screen lets the element go; a screen that cannot be mapped offers a retry. Nothing was saved and no markup came here.
    await press(tab("Cart"));
    expect(offered.at(-1)?.label).toBe("Crumb & Co. › Cart");
    await press(button("Point"));
    expect(container.querySelector(".design-html-view__state")?.textContent).toBe("Couldn’t draw this screen to point at. Retry");
    expect([client.saves, document.body.innerHTML.includes(BAKERY_MARKUP_MARK)]).toEqual([[], false]);
    restore();
  }, fixtures);

  await assertUICase("ADR-484/UI-175: Themes shows the Agent's suggestions with why and the catalog the service filters, in Click through too; Apply saves the theme as the next revision once edits are saved", async () => {
    const client = new FakeProjectDesigns(new Map([["emberfall", emberfallView({ theme: "nord" })]]));
    client.themeCatalogs.set("emberfall", designThemesView("emberfall", 3));
    await render(client, [designSummary(emberfallView())]);
    // ADR-402 amended: Themes is at hand while the design is read in Click through.
    expect(button("Click through").getAttribute("aria-pressed")).toBe("true");
    await press(button("Themes"));
    const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Themes"]');
    expect(panel()).not.toBeNull();
    expect(client.themeReads).toEqual([{ projectId: "project-1", name: "emberfall", filter: {} }]);
    expect(panel()!.querySelector(".design-themes__started")?.textContent).toBe("Started from Nord");
    const suggested = [...panel()!.querySelectorAll('[aria-label="Suggested for this design"] .design-theme-card')];
    expect(suggested.map((card) => [card.querySelector(".design-theme-card__name strong")?.textContent, card.querySelector(".design-theme-card__reason")?.textContent]))
      .toEqual([["Synthwave", "Neon retro for an arcade feel."], ["Nord", "Calm and clear."]]);
    // The specimen itself applies the theme. Its real name, use cases and action show the heading, body and primary ink.
    const preview = suggested[0]!.querySelector<HTMLButtonElement>('button[aria-label="Apply Synthwave"]')!;
    expect([preview.style.getPropertyValue("--design-primary"), preview.classList.contains("design-font--space-grotesk"),
      preview.classList.contains("design-heading-font--bebas-neue"), preview.classList.contains("design-screen")]).toEqual(["#f861b4", true, true, false]);
    expect(preview.style.getPropertyValue("--design-on-primary")).toBe("#09002f");
    expect([preview.querySelector(".design-theme-card__name")?.textContent, preview.querySelector(".design-theme-card__button")?.textContent]).toEqual(["Synthwave", "Apply"]);
    const descriptions = preview.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(descriptions).toEqual(["Dark · Retro, Dramatic For games, marketing", "Neon retro for an arcade feel."]);
    expect(suggested[1]!.getAttribute("aria-current")).toBe("true");
    expect(panel()!.querySelector(".design-themes__sources")?.textContent).toBe("Themes adapted from daisyUI 5.8.3 (MIT) and tweakcn a3b47b37cba9 (Apache-2.0).");
    // The service filters; the panel asks again with the human's filters.
    await choose("Mode", "dark");
    await choose("Mood", "retro");
    expect(client.themeReads.at(-1)).toEqual({ projectId: "project-1", name: "emberfall", filter: { mode: "dark", mood: "retro" } });
    await choose("Mode", "");
    expect(client.themeReads.at(-1)?.filter).toEqual({ mood: "retro" });
    // Apply saves the theme as the next revision and reads the design back.
    const apply = panel()!.querySelector<HTMLButtonElement>('[aria-label="All themes"] button[aria-label="Apply Cupcake"]')!;
    await press(apply);
    expect(client.themeApplications.map(({ name, expectedRevision, theme }) => [name, expectedRevision, theme])).toEqual([["emberfall", 3, "cupcake"]]);
    expect(client.themeApplications[0]!.idempotencyKey).toMatch(/^design-theme:/u);
    expect([meta(), notice()]).toEqual(["Revision 4, saved by you", "Applied Cupcake as revision 4. Adjust it under Look."]);
    expect(client.saves).toEqual([]);
    // With unsaved edits, Apply waits for them to be saved.
    await press(button("Done"));
    await startEditing();
    await press(button("Title screen"));
    await press(button("Rename play"));
    await press(button("Themes"));
    expect(panel()!.querySelector('.design-themes__note[role="status"]')?.textContent).toBe("Save your edits first: a theme is applied to the saved design.");
    expect([...panel()!.querySelectorAll<HTMLButtonElement>(".design-theme-card__apply")].every((entry) => entry.disabled)).toBe(true);
    // Escape closes the panel.
    await key(panel()!, "Escape");
    expect(panel()).toBeNull();
  }, fixtures);

  await assertUICase("ADR-484/UI-175: Design mode's own client offers Themes: the bar shows it and the panel reads the design's themes from the service", async () => {
    const requests: string[] = [];
    const { history: _history, ...view } = emberfallView();
    vi.stubGlobal("fetch", vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${target.search}`);
      return Response.json(target.pathname.endsWith("/themes") ? { catalog: designThemesView("emberfall", 3) } : { design: view });
    }));
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0", serviceVersion: "dev",
      instanceId: "instance-1" };
    await act(async () => {
      root.render(<DesignWorkspace cockpit={{ loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false, items: [],
        designs: [designSummary(emberfallView())] } }} commands={{ b: bootstrap }} dock={{ hidden: false, onHiddenChange: vi.fn() }} onClose={vi.fn()} />);
    });
    await settle();
    await press(button("Themes"));
    expect(requests).toEqual(["GET /projects/project-1/designs/emberfall", "GET /projects/project-1/designs/emberfall/themes"]);
    expect(container.querySelectorAll('[aria-label="All themes"] .design-theme-card')).toHaveLength(3);
  }, fixtures);

  await assertUICase("ADR-484/NFR-SEC-001: the design client reads a design's themes with exact filters and applies one at a revision, admitting only the wire contract's answers", async () => {
    const { ProjectDesignClient } = await import("../../client/project-designs.js");
    const requests: string[] = [];
    let answer: unknown = { catalog: designThemesView("emberfall", 3) };
    const fetchStub = vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${target.search} ${typeof init?.body === "string" ? init.body : ""}`);
      return Response.json(answer);
    });
    const client = new ProjectDesignClient({ serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0",
      serviceVersion: "dev", instanceId: "instance-1" }, fetchStub as unknown as typeof fetch);
    const signal = new AbortController().signal;
    expect((await client.themes("project-1", "emberfall", { mode: "dark", mood: "retro" }, signal)).suggestions.map(({ theme }) => theme.id)).toEqual(["synthwave", "nord"]);
    await client.themes("project-1", "emberfall", {}, signal);
    expect(requests).toEqual(["GET /projects/project-1/designs/emberfall/themes?mode=dark&mood=retro ", "GET /projects/project-1/designs/emberfall/themes "]);
    await expect(client.themes("project-1", "emberfall", { mood: "Calm&x=1" }, signal)).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    answer = { catalog: designThemesView("sign-in", 3) };
    await expect(client.themes("project-1", "emberfall", {}, signal)).rejects.toThrow("PROJECT_DESIGN_INVALID");
    answer = { catalog: { ...designThemesView("emberfall", 3), themes: [{ id: "nord" }] } };
    await expect(client.themes("project-1", "emberfall", {}, signal)).rejects.toThrow("PROJECT_DESIGN_THEMES_INVALID");
    const saved = { ...emberfallView({ theme: "cupcake" }), revision: 4 };
    const { history: _history, ...savedView } = saved;
    answer = { accepted: true, design: savedView };
    expect((await client.applyTheme("project-1", "emberfall", 3, "cupcake", "design-theme:1")).theme).toBe("cupcake");
    expect(requests.at(-1)).toBe('POST /projects/project-1/designs/emberfall/theme {"theme":"cupcake","expectedRevision":3,"idempotencyKey":"design-theme:1"}');
    await expect(client.applyTheme("project-1", "emberfall", 4, "cupcake", "design-theme:2")).rejects.toThrow("PROJECT_DESIGN_INVALID_RESPONSE");
    await expect(client.applyTheme("project-1", "emberfall", 0, "cupcake", "design-theme:3")).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    await expect(client.applyTheme("project-1", "emberfall", 3, "../cupcake", "design-theme:4")).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
  }, fixtures);

  await assertUICase("ADR-485/UI-175: New design starts blank or from a template the service lists: each card shows its picture, picking one names the design after it, and Start has the service copy it", async () => {
    const reveal = observeTemplateCovers();
    const made: string[] = [];
    const revoked: string[] = [];
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => { made.push(`blob:template-${made.length + 1}`); return made.at(-1)!; },
      revokeObjectURL: (url: string) => { revoked.push(url); } }));
    const client = new FakeProjectDesigns();
    client.templateCatalog = { templates: [designTemplateEntry("dashboard", "Dashboard"),
      designTemplateEntry("auth", "Sign-in and onboarding", { device: "phone", fits: ["learning"], theme: "soft-pop", themeName: "Soft Pop" })] };
    client.templatePictures.set("dashboard", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }));
    const { history: _history, name: _name, revision: _revision, savedAt: _savedAt, savedBy: _savedBy, ...copied } = bakeryHtmlView();
    client.templateDocuments.set("auth", copied);
    await render(client, []);
    await press(button("New design"));
    const form = () => container.querySelector<HTMLFormElement>('form[aria-label="New design"]')!;
    const cards = () => [...form().querySelectorAll<HTMLElement>(".design-template-card")];
    const title = () => form().querySelector<HTMLInputElement>(".design-workspace__create-row input")!;
    // Blank comes first and is picked; then the templates in the service's order, each with its picture, or a word where none was drawn.
    expect(form().querySelector("legend")?.textContent).toBe("Start from");
    expect(cards().map((card) => [card.querySelector("strong")?.textContent, card.querySelector<HTMLInputElement>("input")!.checked]))
      .toEqual([["Blank", true], ["Dashboard", false], ["Sign-in and onboarding", false]]);
    expect(client.templatePictureReads).toEqual([]);
    await reveal([cards()[1]!.querySelector(".design-template-card__picture")!]);
    expect(client.templatePictureReads).toEqual(["dashboard"]);
    await reveal();
    expect([cards()[1]!.querySelector("img")?.getAttribute("src"), cards()[2]!.querySelector(".design-template-card__picture")?.textContent])
      .toEqual(["blob:template-1", "No picture"]);
    expect(cards()[2]!.querySelector(".design-template-card__meta")?.textContent).toBe("3 screens · Phone · Soft Pop");
    expect([client.templateReads, client.templatePictureReads]).toEqual([1, ["dashboard", "auth"]]);
    // Picking a template while the title is empty names the design after it, and the name follows the pick until the human types one.
    await press(cards()[2]!.querySelector("input")!);
    expect([title().value, cards()[2]!.querySelector<HTMLInputElement>("input")!.checked]).toEqual(["Sign-in and onboarding", true]);
    await press(cards()[1]!.querySelector("input")!);
    expect(title().value).toBe("Dashboard");
    await press(cards()[0]!.querySelector("input")!);
    expect(title().value).toBe("");
    await press(cards()[2]!.querySelector("input")!);
    await type(title(), "Crumb sign-in");
    await press(cards()[1]!.querySelector("input")!);
    expect(title().value).toBe("Crumb sign-in");
    await press(cards()[2]!.querySelector("input")!);
    // Start has the service copy the template under the title, then opens the new design; nothing is saved from here.
    await press(button("Start"));
    expect(client.templateStarts.map(({ projectId, name, template, title: named }) => [projectId, name, template, named]))
      .toEqual([["project-1", "crumb-sign-in", "auth", "Crumb sign-in"]]);
    expect(client.templateStarts[0]!.idempotencyKey).toMatch(/^design-template:/u);
    expect([client.saves, client.reads.at(-1)]).toEqual([[], { projectId: "project-1", name: "crumb-sign-in" }]);
    expect([form(), notice(), meta()]).toEqual([null, "Started Designs/crumb-sign-in.", "Revision 1, saved by you"]);
    expect(revoked).toEqual(["blob:template-1"]);
    // Blank still starts one screen with its title, and the next New design starts on Blank again.
    await press(button("New design"));
    expect(cards()[0]!.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
    await type(title(), "Checkout");
    await press(button("Start"));
    expect(client.saves.map(({ name, expectedRevision, design }) => [name, expectedRevision, design.title])).toEqual([["checkout", 0, "Checkout"]]);
    expect(client.templateStarts).toHaveLength(1);
  }, fixtures);

  await assertUICase("ADR-485/UI-175: filtering preserves the choice; browsing a template only selects on Use template and discards late screen pictures", async () => {
    observeTemplateCovers();
    // jsdom has no top-layer implementation. The shared sheet uses native cancel and close events in the browser.
    HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close ??= function () { this.removeAttribute("open"); };
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: (blob: Blob) => `blob:screen-${blob.size}`, revokeObjectURL: revoke }));
    const client = new FakeProjectDesigns();
    client.templateCatalog = { templates: [designTemplateEntry("dashboard", "Dashboard"), designTemplateEntry("shop", "Shop", { fits: ["shops"] })] };
    let completeLate!: (blob: Blob) => void;
    let lateSignal!: AbortSignal;
    let settingsAttempts = 0;
    const readPicture = vi.spyOn(client, "templateImage").mockImplementation(async (_projectId, _id, signal, screen) => {
      if (screen === "detail") {
        lateSignal = signal;
        return new Promise<Blob>((resolve) => { completeLate = resolve; });
      }
      if (screen === "settings" && settingsAttempts++ === 0) throw new Error("DESIGN_IMAGE_UNAVAILABLE");
      return new Blob([screen ?? "cover"]);
    });
    await render(client, []);
    await press(button("New design"));
    const form = container.querySelector<HTMLFormElement>('form[aria-label="New design"]')!;
    const title = form.querySelector<HTMLInputElement>(".design-workspace__create-row input")!;
    await press(form.querySelector<HTMLInputElement>('input[type="radio"][value="dashboard"]')!);
    await choose("Project purpose", "shops");
    expect([...form.querySelectorAll(".design-template-card strong")].map((entry) => entry.textContent)).toEqual(["Blank", "Shop"]);
    expect(form.querySelector('[role="status"]')?.textContent).toBe("Selected: Dashboard");
    const opener = button("Preview Shop");
    opener.focus();
    await press(opener);
    const dialog = () => form.querySelector<HTMLDialogElement>("dialog[open]");
    expect([document.activeElement, title.value, client.templateStarts]).toEqual([dialog()!.querySelector("select"), "Dashboard", []]);
    expect(dialog()!.querySelector("img")?.alt).toBe("Home in Shop");
    await choose("Screen", "detail");
    expect(dialog()!.querySelector("img")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:screen-4");
    await choose("Screen", "settings");
    expect(lateSignal.aborted).toBe(true);
    await act(async () => { completeLate(new Blob(["late"])); });
    expect(dialog()!.querySelector("img")).toBeNull();
    await press(button("Retry preview"));
    expect([dialog()!.querySelector("img")?.alt, dialog()!.querySelector("img")?.getAttribute("src")]).toEqual(["Settings in Shop", "blob:screen-8"]);
    expect(readPicture.mock.calls.map(([, id, , screen]) => [id, screen])).toEqual([["shop", "home"], ["shop", "detail"], ["shop", "settings"], ["shop", "settings"]]);
    await act(async () => { dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect([dialog(), document.activeElement, title.value]).toEqual([null, opener, "Dashboard"]);
    expect(revoke).toHaveBeenCalledWith("blob:screen-8");
    await press(opener);
    await press(button("Use template"));
    expect([dialog(), title.value, form.querySelector<HTMLInputElement>('input[type="radio"][value="shop"]')!.checked, client.templateStarts]).toEqual([null, "Shop", true, []]);
  }, fixtures);

  await assertUICase("ADR-485/UI-175: New design's templates say when they cannot be read and read again on Retry; a refused start keeps the form and says why", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:template", revokeObjectURL: vi.fn() }));
    const client = new FakeProjectDesigns();
    client.templateCatalog = "failed";
    await render(client, []);
    await press(button("New design"));
    const form = () => container.querySelector<HTMLFormElement>('form[aria-label="New design"]')!;
    expect(form().querySelector('[role="alert"]')?.textContent).toBe("Couldn’t read the templates. Retry");
    // Blank stays at hand while the templates cannot be read.
    expect([...form().querySelectorAll(".design-template-card strong")].map(({ textContent }) => textContent)).toEqual(["Blank"]);
    client.templateCatalog = { templates: [designTemplateEntry("shop", "Online shop", { fits: ["shops"] })] };
    await press(button("Retry"));
    expect([client.templateReads, form().querySelector('[role="alert"]')]).toEqual([2, null]);
    await press(form().querySelectorAll<HTMLInputElement>(".design-template-card input")[1]!);
    client.templateRefusal = "DESIGN_LIMIT_REACHED";
    await press(button("Start"));
    expect([notice(), form() !== null, container.querySelector<HTMLInputElement>(".design-workspace__create-row input")!.value])
      .toEqual(["A project holds at most 50 designs. Remove one you no longer need first.", true, "Online shop"]);
    client.templateRefusal = "DESIGN_TEMPLATE_UNKNOWN";
    await press(button("Start"));
    expect(notice()).toBe("That template is no longer offered. Pick another, or start blank.");
    await press(button("Cancel"));
    expect(form()).toBeNull();
  }, fixtures);

  await assertUICase("ADR-486/UI-175: an adapted template's card names the project it came from and its licence; Orchestra's own names none", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:template", revokeObjectURL: vi.fn() }));
    const client = new FakeProjectDesigns();
    client.templateCatalog = { templates: [designTemplateEntry("dashboard", "Dashboard"),
      designTemplateEntry("agency", "Agency", { fits: ["marketing"], screens: [{ id: "home", title: "Home" }],
        source: { name: "Start Bootstrap Agency", url: "https://github.com/StartBootstrap/startbootstrap-agency", licence: "MIT" } })] };
    await render(client, []);
    await press(button("New design"));
    const cards = [...container.querySelectorAll<HTMLElement>('form[aria-label="New design"] .design-template-card')];
    expect(cards.map((card) => [card.querySelector("strong")?.textContent, card.querySelector(".design-template-card__source")?.textContent ?? null]))
      .toEqual([["Blank", null], ["Dashboard", null], ["Agency", "Adapted from Start Bootstrap Agency (MIT)"]]);
    expect(cards[2]!.querySelector(".design-template-card__meta")?.textContent).toBe("1 screen · Desktop · Nord");
  }, fixtures);

  await assertUICase("ADR-485/ADR-484/ADR-404: the isolated view of an HTML design hides while New design or Themes is open above it, and shows again after", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:template", revokeObjectURL: vi.fn() }));
    const restore = htmlStage();
    const client = new FakeProjectDesigns(new Map([["bakery", bakeryHtmlView()]]));
    client.themeCatalogs.set("bakery", designThemesView("bakery", 2));
    client.templateCatalog = { templates: [designTemplateEntry("dashboard", "Dashboard")] };
    const webview = new FakeDesignViewWebview();
    await render(client, [designSummary(bakeryHtmlView())], undefined, { designView: webview });
    expect(webview.layouts.at(-1)?.visible).toBe(true);
    await press(button("New design"));
    expect(webview.layouts.at(-1)?.visible).toBe(false);
    await press(button("Cancel"));
    expect(webview.layouts.at(-1)?.visible).toBe(true);
    await press(button("Themes"));
    expect(webview.layouts.at(-1)?.visible).toBe(false);
    await press(button("Done"));
    expect([webview.layouts.at(-1)?.visible, webview.opens.length]).toEqual([true, 1]);
    restore();
  }, fixtures);

  await assertUICase("ADR-485/UI-175: Design mode's own client offers the templates: New design lists them and their pictures from the service and starts a design from one", async () => {
    const reveal = observeTemplateCovers();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:template", revokeObjectURL: vi.fn() }));
    const requests: string[] = [];
    const { history: _history, ...started } = bakeryHtmlView({ name: "dashboard", revision: 1, title: "Dashboard", savedBy: "human" });
    vi.stubGlobal("fetch", vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${typeof init?.body === "string" ? ` ${init.body}` : ""}`);
      if (target.pathname.endsWith("/image")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "Content-Type": "image/png" } });
      if (target.pathname.endsWith("/design-templates")) return Response.json({ catalog: { templates: [designTemplateEntry("dashboard", "Dashboard")] } });
      return Response.json(init?.method === "POST" ? { accepted: true, design: started } : { design: started });
    }));
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0", serviceVersion: "dev",
      instanceId: "instance-1" };
    await act(async () => {
      root.render(<DesignWorkspace cockpit={{ loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false, items: [] } }}
        commands={{ b: bootstrap }} dock={{ hidden: false, onHiddenChange: vi.fn() }} onClose={vi.fn()} />);
    });
    await settle();
    await press(button("New design"));
    await reveal();
    expect(container.querySelector(".design-template-card img")?.getAttribute("src")).toBe("blob:template");
    await press(container.querySelectorAll<HTMLInputElement>(".design-template-card input")[1]!);
    await press(button("Start"));
    expect(requests.slice(0, 3)).toEqual(["GET /projects/project-1/design-templates", "GET /projects/project-1/design-templates/dashboard/image",
      `POST /projects/project-1/designs/dashboard/template ${JSON.stringify({ template: "dashboard", title: "Dashboard", idempotencyKey: JSON.parse(requests[2]!.split(" ").slice(2).join(" ")).idempotencyKey })}`]);
    expect(meta()).toBe("Revision 1, saved by you");
  }, fixtures);

  await assertUICase("ADR-485/NFR-SEC-001: the design client lists the templates, reads a template's picture as a bounded PNG and starts a design from one, admitting only the wire contract's answers", async () => {
    const { ProjectDesignClient } = await import("../../client/project-designs.js");
    const requests: string[] = [];
    let answer: unknown = { catalog: { templates: [designTemplateEntry("dashboard", "Dashboard")] } };
    let pictureType = "image/png";
    const fetchStub = vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${target.search} ${typeof init?.body === "string" ? init.body : ""}`);
      if (target.pathname.endsWith("/image")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "Content-Type": pictureType } });
      return Response.json(answer);
    });
    const client = new ProjectDesignClient({ serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0",
      serviceVersion: "dev", instanceId: "instance-1" }, fetchStub as unknown as typeof fetch);
    const signal = new AbortController().signal;
    expect((await client.templates("project-1", signal)).templates.map(({ id, themeName }) => [id, themeName])).toEqual([["dashboard", "Nord"]]);
    answer = { catalog: { templates: [{ id: "dashboard" }] } };
    await expect(client.templates("project-1", signal)).rejects.toThrow("PROJECT_DESIGN_TEMPLATES_INVALID");
    const picture = await client.templateImage("project-1", "dashboard", signal);
    expect([picture.type, picture.size, requests.at(-1)]).toEqual(["image/png", 4, "GET /projects/project-1/design-templates/dashboard/image "]);
    await client.templateImage("project-1", "dashboard", signal, "settings");
    expect(requests.at(-1)).toBe("GET /projects/project-1/design-templates/dashboard/image?screen=settings ");
    const requestCount = requests.length;
    await expect(client.templateImage("project-1", "dashboard", signal, "../settings")).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    expect(requests).toHaveLength(requestCount);
    pictureType = "text/html";
    await expect(client.templateImage("project-1", "dashboard", signal)).rejects.toThrow("PROJECT_DESIGN_IMAGE_INVALID");
    await expect(client.templateImage("project-1", "../dashboard", signal)).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    const { history: _history, ...view } = bakeryHtmlView({ name: "crumb", revision: 1 });
    answer = { accepted: true, design: view };
    expect((await client.createFromTemplate("project-1", "crumb", "auth", "Crumb", "design-template:1")).name).toBe("crumb");
    expect(requests.at(-1)).toBe('POST /projects/project-1/designs/crumb/template {"template":"auth","title":"Crumb","idempotencyKey":"design-template:1"}');
    answer = { accepted: true, design: { ...view, name: "other" } };
    await expect(client.createFromTemplate("project-1", "crumb", "auth", "Crumb", "design-template:2")).rejects.toThrow("PROJECT_DESIGN_INVALID_RESPONSE");
    answer = { accepted: true, design: emberfallView({ name: "crumb" }) };
    await expect(client.createFromTemplate("project-1", "crumb", "auth", "Crumb", "design-template:3")).rejects.toThrow("PROJECT_DESIGN_INVALID_RESPONSE");
    for (const [template, title] of [["Auth", "Crumb"], ["auth", " "], ["auth", "x".repeat(81)]] as const) {
      await expect(client.createFromTemplate("project-1", "crumb", template, title, "design-template:4")).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    }
  }, fixtures);

  await assertUICase("ADR-404/NFR-SEC-001: the design client asks for a view link to one screen at a revision and admits only the listener's loopback capability; screens come as bounded PNGs", async () => {
    const { ProjectDesignClient } = await import("../../client/project-designs.js");
    const requests: string[] = [];
    const url = `http://127.0.0.1:43210/d/${"t".repeat(43)}/?screen=cart`;
    const good = { url, expiresAt: "2026-10-14T00:15:00.000Z", revision: 2, screen: "cart", width: 390 };
    let answer: unknown = good;
    let pictureType = "image/png";
    const fetchStub = vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${target.search} ${typeof init?.body === "string" ? init.body : ""}`);
      if (target.pathname.endsWith("/image")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "Content-Type": pictureType } });
      return Response.json(answer);
    });
    const client = new ProjectDesignClient({ serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0",
      serviceVersion: "dev", instanceId: "instance-1" }, fetchStub as unknown as typeof fetch);
    const signal = new AbortController().signal;
    expect(await client.viewLink("project-1", "bakery", { revision: 2, screen: "cart" }, signal))
      .toEqual({ url, expiresAtMs: Date.parse(good.expiresAt), revision: 2, screen: "cart", width: 390 });
    expect(requests).toEqual(['POST /projects/project-1/designs/bakery/view {"revision":2,"screen":"cart"}']);
    for (const wrong of [{ ...good, url: url.replace("127.0.0.1", "localhost") }, { ...good, url: "https://example.com/d/x/?screen=cart" },
      { ...good, url: url.replace("cart", "home") }, { ...good, url: url.replace("?screen=cart", "") }, { ...good, url: `${url}&x=1` },
      { ...good, revision: 3 }, { ...good, screen: "home" }, { ...good, expiresAt: "soon" }, { ...good, width: 0 }]) {
      answer = wrong;
      await expect(client.viewLink("project-1", "bakery", { revision: 2, screen: "cart" }, signal)).rejects.toThrow("PROJECT_DESIGN_INVALID_RESPONSE");
    }
    await expect(client.viewLink("project-1", "bakery", { revision: 0, screen: "cart" }, signal)).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    await expect(client.viewLink("project-1", "bakery", { revision: 2, screen: "../cart" }, signal)).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
    const picture = await client.screenImage("project-1", "bakery", { revision: 2, screen: "cart" }, signal);
    expect([picture.type, picture.size, requests.at(-1)]).toEqual(["image/png", 4, "GET /projects/project-1/designs/bakery/screens/cart/image?revision=2 "]);
    pictureType = "text/html";
    await expect(client.screenImage("project-1", "bakery", { revision: 2, screen: "cart" }, signal)).rejects.toThrow("PROJECT_DESIGN_IMAGE_INVALID");
  }, fixtures);

  await assertUICase("ADR-488/UI-175: Design mode reads a WebP picture a design names, as it reads PNG, JPEG and GIF, and still refuses other types", async () => {
    const { ProjectDesignClient } = await import("../../client/project-designs.js");
    const requests: string[] = [];
    let pictureType = "image/webp";
    const fetchStub = vi.fn(async (target: URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${target.pathname}${target.search} ${(init?.headers as Record<string, string> | undefined)?.["Accept"] ?? ""}`);
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), { headers: { "Content-Type": pictureType } });
    });
    const client = new ProjectDesignClient({ serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-value", contractVersion: "1.0.0",
      serviceVersion: "dev", instanceId: "instance-1" }, fetchStub as unknown as typeof fetch);
    const signal = new AbortController().signal;
    const generated = "deliverable:task-9/generated-images/image-1.webp";
    const picture = await client.image("project-1", generated, signal);
    expect([picture.type, picture.size]).toEqual(["image/webp", 4]);
    expect(requests.at(-1)).toBe("GET /projects/project-1/artifacts/media?id=deliverable%3Atask-9&path=generated-images%2Fimage-1.webp "
      + "image/png, image/jpeg, image/gif, image/webp");
    pictureType = "image/svg+xml";
    await expect(client.image("project-1", generated, signal)).rejects.toThrow("PROJECT_DESIGN_IMAGE_INVALID");
    await expect(client.image("project-1", "deliverable:task-9/drawing.svg", signal)).rejects.toThrow("PROJECT_DESIGN_TARGET_INVALID");
  }, fixtures);
}

/** Where the chat floats on the stage, as left, top, width and height: its window, or its bubble while minimized (ADR-406). */
interface StageChat {
  window?: readonly [number, number, number, number] | undefined;
  bubble?: readonly [number, number, number, number] | undefined;
}

/**
 * ADR-404: lays Design mode out as the app does, for the isolated view's measurements: the canvas from (100, 80) at 1000 × 700,
 * and the chat window floating over its lower right, from (700, 380) at 380 × 380, unless a case moves it. Returns the restore.
 */
function htmlStage(chat: StageChat = { window: [700, 380, 380, 380] }): () => void {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  // A frame comes after the current work, as in a browser, and the cases' settling waits for it.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  // The workspace, the chat window and its bubble are siblings on the stage, as in the app; React owns the container's own children.
  // A minimized window is not drawn, so it measures nothing, as does the bubble while the window shows.
  const stage = document.createElement("div");
  stage.className = "factory-workspace__stage";
  const dock = document.createElement("div");
  dock.className = "factory-workspace__content canvas-chat";
  const bubble = document.createElement("button");
  bubble.className = "canvas-chat__bubble";
  container.replaceWith(stage);
  stage.append(container, dock, bubble);
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const box = (left: number, top: number, width: number, height: number) =>
      ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;
    if (this.classList.contains("design-html-view")) return box(100, 80, 1000, 700);
    const drawn = this === dock ? chat.window : this === bubble ? chat.bubble : undefined;
    return drawn === undefined ? box(0, 0, 0, 0) : box(...drawn);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
    stage.replaceWith(container);
  };
}
