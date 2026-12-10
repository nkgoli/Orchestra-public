/**
 * Checks the Puck canvas of Design mode (ADR-360/UI-175): an earlier revision draws the app's own blocks on the design's tokens,
 * the editor offers the catalog's palette, and the app's stylesheet carries the drag rules the WebView policy refuses inline.
 * ADR-389: the grown catalog draws, a wireframe draws in greys, Click through follows links and a link's field offers the screens.
 * Stage B: Component blocks draw their components, Images show the project's pictures, the palette offers Component blocks only on
 * a screen of a design with components, and the Picture field chooses a picture. ADR-390: a screen's bars draw first and last and
 * are drop areas of their own, a placed component shows and edits the settings of its place, and overlays, sheets, maps, ratings,
 * rows that scroll and typed fields draw. ADR-402: in Design mode a device keeps its width, drawn smaller to fit while read, and
 * Web fills the canvas. ADR-403: a design in its full look draws its fonts, scale, inks, surfaces and type; a wireframe leaves the look out.
 * Run by the work hierarchy scenario, which stands a fake in for the canvas; these cases draw with the real one (P10TEST-01).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { DESIGN_BLOCKS, DESIGN_BLOCK_TYPES } from "../design-catalog.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { LANDING_HERO, LANDING_PHOTO, STOREFRONT_LOGO, STOREFRONT_PHOTO, courierView, emberfallView, landingView, shopView, signInView,
  storefrontView } from "../../../../testkit/ui/fake-project-designs.js";
import canvasSource from "../DesignCanvas.tsx?raw";
import dragStyles from "../design-dnd.css?raw";
import rawCanvasStyles from "../design-canvas.css?raw";
import dragLibrary from "@dnd-kit/dom?raw";

// Git may check this fixture out with CRLF; compare CSS rules with canonical newlines.
const canvasStyles = rawCanvasStyles.replace(/\r\n/gu, "\n");

let container: HTMLDivElement;
let root: Root;
// The real canvas: the scenario's other cases draw with a stand-in, so each canvas case loads the real one.
let RealDesignCanvas: typeof import("../DesignCanvas.js").default;
let scrollIntoView: Element["scrollIntoView"] | undefined;

const fixtures = {
  before: [async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Puck's editor asks whether the window is wide; jsdom answers that it is.
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, onchange: null, addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    // Puck's drag and drop measures elements as it loads; jsdom has no layout, so the observer simply never reports.
    // Choosing a block scrolls to it and measures its overlay, which jsdom draws untransformed. Only these cases see them.
    vi.stubGlobal("ResizeObserver", globalThis.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("DOMMatrixReadOnly", globalThis.DOMMatrixReadOnly ?? class { a = 1; d = 1; multiply() { return this; } });
    scrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    RealDesignCanvas = (await vi.importActual<typeof import("../DesignCanvas.js")>("../DesignCanvas.js")).default;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => {
    act(() => root.unmount());
    container.remove();
    if (scrollIntoView === undefined) delete (Element.prototype as Partial<Element>).scrollIntoView;
    else Element.prototype.scrollIntoView = scrollIntoView;
    vi.unstubAllGlobals();
  }],
};

/** Drops comments and spacing, so stylesheets compare by their rules alone. */
const cssRules = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\s+/gu, " ").replace(/\s*([{};,])\s*/gu, "$1").trim();

/** The rules @dnd-kit/dom writes into an inline <style> while a drag runs, read from its own source with its names filled in. */
function injectedDragRules(source: string): string {
  const names = new Map<string, string>();
  const fill = (text: string): string => text.replace(/\$\{(\w+)\}/gu, (written, name: string) => names.get(name) ?? written);
  for (const [, name, quoted, template] of source.matchAll(/^var (ATTR_PREFIX|CSS_PREFIX|ATTRIBUTE|PLACEHOLDER_ATTRIBUTE|DROPPING_ATTRIBUTE) = (?:"([^"]*)"|`([^`]*)`);$/gmu)) {
    names.set(name!, quoted ?? fill(template!));
  }
  const rules = /^var CSS_RULES = `([^`]*)`/mu.exec(source)?.[1];
  if (rules === undefined) throw new Error("@dnd-kit/dom no longer declares CSS_RULES: see how it styles a drag now and update design-dnd.css");
  return fill(rules);
}

/** Changes a select or types into a field as the human does. */
async function set(field: HTMLSelectElement | HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
}

/** Runs the real Puck canvas's cases in order. */
export async function verifyDesignCanvasContract(): Promise<void> {
  await assertUICase("UI-175: an earlier revision draws the design's blocks with the app's components on its tokens", async () => {
    const view = emberfallView();
    await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} readOnly />); });
    const screen = container.querySelector<HTMLElement>(".design-screen")!;
    expect(screen.classList.contains("design-font--rounded")).toBe(true);
    expect(screen.style.getPropertyValue("--design-primary")).toBe("#f97316");
    expect(screen.style.getPropertyValue("--design-spacing")).toBe("8px");
    const heading = container.querySelector('[role="heading"]')!;
    expect([heading.textContent, heading.getAttribute("aria-level"), heading.className]).toEqual(["Emberfall", "1",
      "design-heading design-heading--1 design-text-align--center design-color--primary"]);
    expect(container.querySelector(".design-stack")?.className).toContain("design-align--center");
    expect(container.querySelector(".design-button")?.textContent).toBe("Play");
    expect(container.querySelector(".design-button")?.className).toContain("design-button--large");
    // A phone screen keeps its device's width, and the controls draw without taking input.
    const signIn = signInView();
    await act(async () => { root.render(<RealDesignCanvas screen={signIn.screens[0]!} tokens={signIn.tokens} readOnly />); });
    expect(container.querySelector(".design-canvas")?.className).toContain("design-device--phone");
    expect(container.querySelector(".design-navbar strong")?.textContent).toBe("Ledger");
    expect(container.querySelector(".design-select")?.textContent).toContain("Viewer");
    expect(container.querySelector(".design-list li small")?.textContent).toBe("Reset by email");
    expect(container.querySelector("input, textarea, select")).toBeNull();
  }, fixtures);

  await assertUICase("UI-175: the editor offers every catalog block in its palette groups, with an outline and the chosen block's fields", async () => {
    const view = emberfallView();
    const onChange = vi.fn();
    await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} onChange={onChange} />); });
    await act(async () => { await Promise.resolve(); });
    const palette = container.querySelector('[aria-label="Blocks"]')!;
    // Each block is a compact label; Puck draws each item twice, one copy staying behind while it is dragged. ADR-389 stage B: a
    // design without components offers no Component block.
    const items = new Set([...palette.querySelectorAll(".design-palette__item")].map(({ textContent }) => textContent));
    expect([...items].sort()).toEqual(DESIGN_BLOCK_TYPES.filter((type) => type !== "Component").map((type) => DESIGN_BLOCKS[type].label).sort());
    for (const group of ["Layout", "Content", "Controls", "Navigation"]) expect(palette.textContent).toContain(group);
    expect(palette.textContent).not.toContain("Components");
    // Until a block is chosen the fields say how to start; the screen has no fields of its own.
    const fields = container.querySelector('[aria-label="Block properties"]')!;
    expect(fields.textContent).toBe("Choose a block on the screen to change it, or drag one in from Blocks.");
    expect(fields.querySelector("input, textarea, select")).toBeNull();
    expect(container.querySelector(".design-screen [role=\"heading\"]")?.textContent).toBe("Emberfall");
  }, fixtures);

  await assertUICase("ADR-360/UI-175: choosing a block on the screen reports its id for the message to the Agent; choosing it again clears it", async () => {
    const view = emberfallView();
    const onSelect = vi.fn();
    await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} onChange={vi.fn()} onSelect={onSelect} />); });
    await act(async () => { await Promise.resolve(); });
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
    const layer = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Blocks"] button')].find(({ textContent }) => textContent === label)!;
    // Puck selects a layer once its scroll settles, 50 milliseconds after the last scroll.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const choose = async (label: string) => {
        await act(async () => { layer(label).click(); });
        await act(async () => { vi.advanceTimersByTime(50); });
      };
      await choose("Button");
      expect(onSelect).toHaveBeenLastCalledWith("play");
      expect(container.querySelector('[aria-label="Block properties"]')?.textContent).toContain("Label");
      await choose("Stack");
      expect(onSelect).toHaveBeenLastCalledWith("title-stack");
      await choose("Stack");
      expect(onSelect).toHaveBeenLastCalledWith(undefined);
    } finally { vi.useRealTimers(); }
  }, fixtures);

  await assertUICase("UI-175/P10DESIGN-08: a block edit reaches the newest change handler, so it applies to the design as it now stands", async () => {
    const view = emberfallView();
    const first = vi.fn();
    const newest = vi.fn();
    await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} onChange={first} />); });
    await act(async () => { await Promise.resolve(); });
    // The workspace draws the canvas again after an edit outside it, such as the screen's device or the design's title, with a handler that holds it.
    await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} onChange={newest} />); });
    first.mockClear();
    newest.mockClear();
    const layer = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Blocks"] button')].find(({ textContent }) => textContent === "Heading")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { layer.click(); });
      await act(async () => { vi.advanceTimersByTime(50); });
    } finally { vi.useRealTimers(); }
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const text = container.querySelector<HTMLInputElement>('[aria-label="Block properties"] input[name="text"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(text, "Emberfall rising");
      text.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const heading = (blocks: { type: string; props: Record<string, unknown> }[]): unknown => blocks.flatMap((block) => block.type === "Heading" ? [block.props["text"]]
      : [heading((block.props["content"] as { type: string; props: Record<string, unknown> }[] | undefined) ?? [])]).flat()[0];
    expect(first).not.toHaveBeenCalled();
    expect(heading(newest.mock.calls.at(-1)![0].content)).toBe("Emberfall rising");
    // A loaded block draws only its own words: no starter label over a search box, no starter question over a choice.
    await act(async () => { root.render(<RealDesignCanvas screen={{ id: "search", title: "Search", device: "phone", content: [
      { type: "Input", props: { id: "q", kind: "search", placeholder: "Search dishes" } },
      { type: "Radio", props: { id: "size", options: ["Regular", "Large"], value: "Regular" } },
    ] }} tokens={view.tokens} readOnly />); });
    expect([container.querySelector(".design-input__label"), container.querySelector(".design-screen")!.textContent]).toEqual([null, "Search dishesRegularLarge"]);
  }, fixtures);

  await assertUICase("ADR-389/UI-175: the grown catalog draws every new block with the app's components, and a wireframe draws them in greys", async () => {
    const shop = shopView();
    const draw = async (index: number, wireframe = true) => {
      await act(async () => { root.render(<RealDesignCanvas screen={shop.screens[index]!} tokens={shop.tokens} wireframe={wireframe} readOnly />); });
    };
    const texts = (selector: string) => [...container.querySelectorAll(selector)].map(({ textContent }) => textContent);
    await draw(0);
    const screen = container.querySelector<HTMLElement>(".design-screen")!;
    expect([screen.classList.contains("design-screen--wireframe"), screen.style.getPropertyValue("--design-primary"), screen.style.getPropertyValue("--design-radius")])
      .toEqual([true, "#4b5563", "8px"]);
    expect(container.querySelector(".design-sidebar")?.className).toBe("design-sidebar design-sidebar--narrow design-bg--surface");
    expect(container.querySelector(".design-avatar")?.textContent).toBe("AL");
    expect(container.querySelector('.design-icon[aria-label="help"] svg')).not.toBeNull();
    expect([container.querySelector(".design-alert")?.textContent, container.querySelector(".design-alert")?.className])
      .toEqual(["Low stockThree products have fewer than five left.", "design-alert design-tone--warning"]);
    expect([container.querySelectorAll(".design-chart__line").length, container.querySelector(".design-chart__title")?.textContent]).toEqual([1, "Sales this week"]);
    expect(texts(".design-chart__labels span")).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect([container.querySelector(".design-button svg.design-button__icon") !== null, container.querySelector(".design-link")?.textContent]).toEqual([true, "Orders"]);
    // Links draw and do nothing until Click through is on.
    expect(container.querySelector("[data-goes-to]")).toBeNull();
    await draw(1);
    expect(texts(".design-table th")).toEqual(["Order", "Customer", "Total"]);
    expect([...container.querySelectorAll(".design-table tbody tr")].map((row) => [...row.querySelectorAll("td")].map(({ textContent }) => textContent)))
      .toEqual([["#1042", "Grace Hopper", "$120"], ["#1043", "Alan Turing", ""], ["#1044", "", ""]]);
    expect(container.querySelector(".design-table")?.className).toBe("design-table design-table--striped");
    expect([texts(".design-pagination > *"), container.querySelector(".design-pagination .design-active")?.textContent])
      .toEqual([["‹", "1", "2", "3", "…", "12", "›"], "2"]);
    expect(container.querySelector(".design-breadcrumbs__current")?.textContent).toBe("Orders");
    // Drawn in the design's colors, the same blocks read the tokens again.
    await draw(2, false);
    expect(container.querySelector(".design-screen")?.classList.contains("design-screen--wireframe")).toBe(false);
    expect([...container.querySelectorAll(".design-steps__step")].map(({ className }) => className))
      .toEqual(["design-steps__step design-steps__step--done", "design-steps__step design-active", "design-steps__step"]);
    expect([container.querySelectorAll(".design-radio__dot--on").length, container.querySelector('[role="slider"]')?.getAttribute("aria-valuenow")]).toEqual([1, "15"]);
    expect(texts(".design-form__actions .design-button")).toEqual(["Back", "Pay $22"]);
    expect(texts(".design-accordion__detail")).toEqual(["Two items, delivered Friday"]);
    expect(container.querySelector('[role="dialog"][aria-label="Confirm payment"]')?.textContent).toContain("Pay $22 with your card?");
    expect(container.querySelector("input, textarea, select")).toBeNull();
  }, fixtures);

  await assertUICase("ADR-389/UI-175: with Click through on, a linked block follows its link by click or key, and other blocks stay still", async () => {
    const shop = shopView();
    const onNavigate = vi.fn();
    await act(async () => { root.render(<RealDesignCanvas screen={shop.screens[0]!} tokens={shop.tokens} readOnly onNavigate={onNavigate} />); });
    expect(container.querySelector(".design-canvas")?.className).toContain("design-canvas--follow");
    const linked = [...container.querySelectorAll<HTMLElement>("[data-goes-to]")];
    expect(linked.map((element) => [element.textContent, element.getAttribute("data-goes-to"), element.getAttribute("role"), element.tabIndex])).toEqual([
      ["Orders", "orders", "link", 0], ["Orders", "orders", "link", 0], ["Revenue$12,400", "orders", "link", 0], ["Take a payment", "pay", "link", 0]]);
    await act(async () => { linked[2]!.click(); });
    expect(onNavigate).toHaveBeenLastCalledWith("orders");
    await act(async () => { linked[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(onNavigate).toHaveBeenLastCalledWith("pay");
    // The NavBar's own item without a link, and the Stat inside the linked Card, follow nothing of their own.
    await act(async () => { [...container.querySelectorAll<HTMLElement>(".design-navbar__links span")].find(({ textContent }) => textContent === "Overview")!.click(); });
    expect(onNavigate).toHaveBeenCalledTimes(2);
  }, fixtures);

  await assertUICase("ADR-389/UI-175: in the editor, a link's Goes to field offers the design's screens and keeps one not designed yet", async () => {
    const shop = shopView();
    await act(async () => { root.render(<RealDesignCanvas screen={shop.screens[2]!} tokens={shop.tokens} screens={shop.screens} onChange={vi.fn()} />); });
    await act(async () => { await Promise.resolve(); });
    const layer = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Blocks"] button')].find(({ textContent }) => textContent === label)!;
    // Puck selects a layer once its scroll settles, 50 milliseconds after the last scroll.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { layer("Form").click(); });
      await act(async () => { vi.advanceTimersByTime(50); });
    } finally { vi.useRealTimers(); }
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const fields = container.querySelector('[aria-label="Block properties"]')!;
    const select = [...fields.querySelectorAll("select")].find(({ title }) => title === "Submit goes to")!;
    expect([...select.options].map(({ label }) => label)).toEqual(["Nowhere", "Overview", "Orders", "Pay", "receipt (not designed yet)"]);
    expect(JSON.parse(select.value)).toEqual({ value: "receipt" });
  }, fixtures);

  await assertUICase("ADR-360/UI-175: the canvas loads the drag library's rules from the app's stylesheet, as the installed library writes them", async () => {
    // Puck drags with @dnd-kit/dom, which writes these rules inline while a drag runs; the policy refuses them there.
    const injected = injectedDragRules(dragLibrary);
    expect(injected).not.toContain("${");
    expect(injected).toContain(":root [data-dnd-dragging]");
    expect(cssRules(dragStyles)).toContain(cssRules(injected));
    // Its cursor and no-selection rules, refused alike, hold while anything is dragged.
    expect(dragLibrary).toContain('cursor = "grabbing"');
    expect(dragLibrary).toContain("style.textContent = `* { cursor: ${cursor} !important; }`");
    expect(dragLibrary).toContain("style.textContent = `* { user-select: none !important; -webkit-user-select: none !important; }`");
    expect(cssRules(dragStyles)).toContain(cssRules(":root:has([data-dnd-dragging]) * { cursor: grabbing !important; user-select: none !important; -webkit-user-select: none !important; }"));
    // The canvas brings the stylesheet in with Puck's own.
    expect(canvasSource).toMatch(/^import "@measured\/puck\/no-external\.css";\r?\nimport "\.\/design-dnd\.css";$/mu);
  }, fixtures);

  await assertUICase("ADR-389 stage B/UI-175: a Component block draws its component's blocks, whose links follow; an Image shows the project's picture once it can be shown", async () => {
    const storefront = storefrontView();
    const onNavigate = vi.fn();
    const src = vi.fn((image: string) => image === STOREFRONT_LOGO ? "blob:logo" : undefined);
    await act(async () => { root.render(<RealDesignCanvas screen={storefront.screens[0]!} tokens={storefront.tokens} components={storefront.components}
      pictures={{ src }} readOnly onNavigate={onNavigate} />); });
    // Each placed component draws its own blocks where the Component block stands.
    expect([...container.querySelectorAll(".design-component")].map((part) => part.getAttribute("data-component"))).toEqual(["header", "product-card"]);
    expect(container.querySelector('.design-component[data-component="header"] .design-navbar strong')?.textContent).toBe("Beans & Co");
    // The logo shows its picture; the photo the project cannot show yet keeps its labeled placeholder.
    const logo = container.querySelector<HTMLElement>('[role="img"][aria-label="Shop logo"]')!;
    expect([logo.classList.contains("design-image--shown"), logo.querySelector("img")?.getAttribute("src")]).toEqual([true, "blob:logo"]);
    const photo = container.querySelector<HTMLElement>('[role="img"][aria-label="Coffee beans"]')!;
    expect([photo.classList.contains("design-image--shown"), photo.querySelector("img"), photo.querySelector(".design-image__caption")?.textContent]).toEqual([false, null, "Coffee beans"]);
    expect(src).toHaveBeenCalledWith(STOREFRONT_PHOTO);
    // A picture that fails to load falls back to its placeholder.
    await act(async () => { logo.querySelector("img")!.dispatchEvent(new Event("error")); });
    expect([logo.classList.contains("design-image--shown"), logo.querySelector("img")]).toEqual([false, null]);
    // Links inside a component follow while Click through is on.
    const linked = [...container.querySelectorAll<HTMLElement>("[data-goes-to]")].map((element) => element.getAttribute("data-goes-to"));
    expect(linked).toEqual(["cart", "product"]);
    await act(async () => { container.querySelector<HTMLElement>('[data-goes-to="product"]')!.click(); });
    expect(onNavigate).toHaveBeenLastCalledWith("product");
    // A Component block that names a component the design lacks says so.
    await act(async () => { root.render(<RealDesignCanvas screen={{ id: "x", title: "X", content: [{ type: "Component", props: { id: "c", use: "footer" } }] }}
      tokens={storefront.tokens} components={storefront.components} readOnly />); });
    expect(container.querySelector(".design-component--missing")?.textContent).toBe("The component footer is not in this design.");
  }, fixtures);

  await assertUICase("ADR-389 stage B/UI-175: the palette offers the Component block on a screen of a design with components, never inside a component; the Picture field chooses a picture", async () => {
    const storefront = storefrontView();
    const labels = () => new Set([...container.querySelectorAll('[aria-label="Blocks"] .design-palette__item')].map(({ textContent }) => textContent));
    await act(async () => { root.render(<RealDesignCanvas screen={storefront.screens[2]!} tokens={storefront.tokens} components={storefront.components} onChange={vi.fn()} />); });
    await act(async () => { await Promise.resolve(); });
    expect([labels().has("Component"), container.querySelector('[aria-label="Blocks"]')!.textContent]).toEqual([true, expect.stringContaining("Components")]);
    // Inside a component, the palette offers no Component block.
    const onChange = vi.fn();
    const loadChoices = vi.fn();
    const header = storefront.components![0]!;
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => { root.render(<RealDesignCanvas screen={{ id: header.id, title: header.title, content: header.content }} tokens={storefront.tokens}
      components={storefront.components} part="component" onChange={onChange}
      pictures={{ src: (image) => image === STOREFRONT_LOGO ? "blob:logo" : undefined, loadChoices,
        choices: [{ image: STOREFRONT_PHOTO, title: "beans.png", from: "input" }, { image: STOREFRONT_LOGO, title: "logo.png", from: "deliverable" }] }} />); });
    await act(async () => { await Promise.resolve(); });
    expect(labels().has("Component")).toBe(false);
    // The Image's Picture field names the picture it shows; Choose lists the project's pictures, and choosing one changes the block.
    const layer = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Blocks"] button')].find(({ textContent }) => textContent === label)!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { layer("Image").click(); });
      await act(async () => { vi.advanceTimersByTime(50); });
    } finally { vi.useRealTimers(); }
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const fields = container.querySelector('[aria-label="Block properties"]')!;
    expect([fields.querySelector(".design-picture-field__current")?.textContent, fields.querySelector<HTMLElement>(".design-picture-field__current")?.title])
      .toEqual(["logo.png", STOREFRONT_LOGO]);
    const choose = [...fields.querySelectorAll("button")].find(({ textContent }) => textContent === "Choose…")!;
    await act(async () => { choose.click(); });
    expect(loadChoices).not.toHaveBeenCalled();
    const options = [...fields.querySelectorAll<HTMLButtonElement>(".design-picture-field__choices li button")];
    expect(options.map((option) => [option.textContent, option.getAttribute("aria-pressed")])).toEqual([["beans.pngYou gave it", "false"], ["logo.pngDelivered", "true"]]);
    await act(async () => { options[0]!.click(); });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const image = (blocks: { type: string; props: Record<string, unknown> }[]): unknown => blocks.flatMap((block) => block.type === "Image" ? [block.props["image"]]
      : [image((block.props["content"] as { type: string; props: Record<string, unknown> }[] | undefined) ?? [])]).flat()[0];
    expect(image(onChange.mock.calls.at(-1)![0].content)).toBe(STOREFRONT_PHOTO);
    // None takes the picture away, so the block draws its placeholder again.
    const none = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Block properties"] button')].find(({ textContent }) => textContent === "None")!;
    await act(async () => { none.click(); });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    expect(image(onChange.mock.calls.at(-1)![0].content)).toBeUndefined();
  }, fixtures);

  await assertUICase("ADR-390/UI-175: a screen draws its top bar first and its bottom bar last; a placed component shows its place's settings; overlays, sheets, maps, ratings, scrolling rows and typed fields draw", async () => {
    const courier = courierView();
    const draw = async (index: number) => {
      await act(async () => { root.render(<RealDesignCanvas screen={courier.screens[index]!} tokens={courier.tokens} components={courier.components} readOnly />); });
    };
    await draw(0);
    const screen = container.querySelector<HTMLElement>(".design-screen")!;
    expect([screen.classList.contains("design-screen--viewport"), [...screen.children].map(({ className }) => className)])
      .toEqual([true, ["design-screen__bar design-screen__bar--top", "design-screen__content", "design-screen__bar design-screen__bar--bottom"]]);
    expect(container.querySelector(".design-screen__bar--top .design-navbar strong")?.textContent).toBe("Courier");
    // The tab bar is the component as it is: Home highlighted, Order quiet.
    const tabs = () => [...container.querySelectorAll<HTMLElement>('.design-screen__bar--bottom .design-component[data-component="tab-bar"] .design-button')]
      .map((tab) => [tab.textContent, tab.classList.contains("design-button--primary") ? "primary" : tab.classList.contains("design-button--quiet") ? "quiet" : "other"]);
    expect(tabs()).toEqual([["Home", "primary"], ["Order", "quiet"]]);
    // What was typed shows in place of the placeholder; the row of kitchens scrolls sideways.
    expect([container.querySelector(".design-input__box")?.textContent, container.querySelector(".design-input__box")?.classList.contains("design-input__box--typed")])
      .toEqual(["ramen", true]);
    expect(container.querySelector(".design-stack--scroll")?.className).toContain("design-stack--row");
    // Ratings: four and a half stars, then four, each with its number and count.
    const ratings = [...container.querySelectorAll<HTMLElement>(".design-rating")];
    expect(ratings.map((rating) => [rating.getAttribute("aria-label"), rating.querySelectorAll(".design-rating__fill").length, rating.querySelectorAll(".design-rating__empty").length,
      rating.querySelector(".design-rating__value")?.textContent])).toEqual([["4.5 of 5 stars, 1,284 reviews", 5, 1, "4.5"], ["4 of 5 stars", 4, 1, "4"]]);
    expect(ratings[0]!.className).toBe("design-rating design-rating--small");
    // A drawn map, never a real one: its shape, the route to the pin and the place.
    const map = container.querySelector<HTMLElement>('[role="img"][aria-label="Map of 12 Baker Street"]')!;
    expect([map.className, map.querySelector(".design-map__route") !== null, map.querySelector(".design-map__label")?.textContent, map.querySelector("img")])
      .toEqual(["design-map design-ratio--4x3", true, "12 Baker Street", null]);
    // On the dish screen the same tab bar highlights Order, as its place's settings say; the size picker is a sheet over the screen.
    await draw(1);
    expect(tabs()).toEqual([["Home", "quiet"], ["Order", "primary"]]);
    const sheet = container.querySelector<HTMLElement>(".design-modal")!;
    expect([sheet.className, sheet.querySelector(".design-modal__grip") !== null, sheet.querySelector('[role="dialog"]')?.getAttribute("aria-label")])
      .toEqual(["design-modal design-modal--overlay design-modal--sheet", true, "Choose a size"]);
    // A password shows what was typed as dots; a screen without bars draws them empty, and the stylesheet leaves them out.
    await act(async () => { root.render(<RealDesignCanvas screen={{ id: "login", title: "Log in", device: "phone", content: [
      { type: "Input", props: { id: "pw", label: "Password", kind: "password", value: "secret" } }] }} tokens={courier.tokens} readOnly />); });
    expect(container.querySelector(".design-input__box")?.textContent).toBe("••••••");
    expect([...container.querySelectorAll(".design-screen__bar")].map((bar) => bar.childElementCount)).toEqual([0, 0]);
  }, fixtures);

  await assertUICase("ADR-390/UI-175: in the editor, an edit reports the bars with the content, and a placed component's This place field lists, removes and adds its settings", async () => {
    const courier = courierView();
    const onChange = vi.fn();
    await act(async () => { root.render(<RealDesignCanvas screen={courier.screens[1]!} tokens={courier.tokens} components={courier.components} screens={courier.screens}
      onChange={onChange} />); });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    // The bars are drop areas of their own, above and below the screen's content.
    expect([...container.querySelectorAll(".design-screen__bar")].map((bar) => bar.hasAttribute("data-puck-dropzone"))).toEqual([true, true]);
    // Choosing the tab bar shows its This place field with the settings of this place.
    const placed = container.querySelector<HTMLElement>(".design-screen__bar--bottom [data-puck-component]")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { placed.click(); });
      await act(async () => { vi.advanceTimersByTime(50); });
    } finally { vi.useRealTimers(); }
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const field = () => container.querySelector<HTMLElement>('[aria-label="Block properties"] .design-settings-field')!;
    expect([...field().querySelectorAll("li span")].map(({ textContent }) => textContent)).toEqual(["Button t-home: Variant Quiet", "Button t-dish: Variant Primary"]);
    // Removing a setting shows the component's own value again, and the edit reports the screen's bars with its content.
    await act(async () => { field().querySelector<HTMLButtonElement>('button[aria-label="Remove Variant of t-home"]')!.click(); });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    const last = () => onChange.mock.calls.at(-1)![0] as { top: { props: { id: string } }[]; content: { props: { id: string } }[]; bottom: { props: Record<string, unknown> }[] };
    expect(last().bottom[0]!.props["set"]).toEqual({ "t-dish": { variant: "primary" } });
    expect([last().top.map(({ props }) => props.id), last().content.map(({ props }) => props.id)]).toEqual([["back-bar"], ["dish-name", "size-sheet"]]);
    // A setting is added by block, property and value, and the tab bar draws it here.
    await set(field().querySelector<HTMLSelectElement>('select[aria-label="Block to change here"]')!, "t-dish");
    await set(field().querySelector<HTMLSelectElement>('select[aria-label="Property to change"]')!, "label");
    expect(field().querySelector<HTMLInputElement>('input[aria-label="Value here"]')!.value).toBe("Order");
    await set(field().querySelector<HTMLInputElement>('input[aria-label="Value here"]')!, "Basket");
    await act(async () => { [...field().querySelectorAll<HTMLButtonElement>("button")].find(({ textContent }) => textContent === "Set here")!.click(); });
    for (let round = 0; round < 3; round += 1) await act(async () => { await Promise.resolve(); });
    expect(last().bottom[0]!.props["set"]).toEqual({ "t-dish": { variant: "primary", label: "Basket" } });
    expect(container.querySelector(".design-screen__bar--bottom .design-component")?.textContent).toBe("HomeBasket");
    // Lists, pictures and components are not offered as settings here; a choice offers the block's own list.
    await set(field().querySelector<HTMLSelectElement>('select[aria-label="Block to change here"]')!, "tabs");
    expect([...field().querySelectorAll<HTMLSelectElement>('select[aria-label="Property to change"] option')].map(({ value }) => value))
      .toEqual(["", "direction", "gap", "padding", "align", "justify", "background", "rounded", "border", "wrap", "scroll", "gradient", "tint", "shadow", "corners",
        "minHeight", "maxWidth", "pattern"]);
  }, fixtures);

  await assertUICase("ADR-402/UI-175: in Design mode a device lays the screen out at its own width, scaled down to fit while drawn to read; Web fills the canvas, and the editor scrolls a wider screen", async () => {
    const view = emberfallView();
    const signIn = signInView();
    const frame = () => container.querySelector<HTMLElement>(".design-canvas__frame")!;
    // jsdom lays nothing out: the canvas is taken to be 640 px wide and the screen 900 px tall.
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true,
      get(this: HTMLElement) { return this.classList.contains("design-canvas") ? 640 : 0; } });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true,
      get(this: HTMLElement) { return this.classList.contains("design-canvas__frame") ? 900 : 0; } });
    try {
      // Desktop keeps its 1280 px, drawn at half size to fit, and the box around it takes the drawn size.
      await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} device="desktop" fit readOnly />); });
      expect(container.querySelector(".design-canvas")?.className).toBe("design-canvas design-canvas--read design-canvas--fit design-device--desktop");
      expect([frame().style.width, frame().style.transform]).toEqual(["1280px", "scale(0.5)"]);
      const box = container.querySelector<HTMLElement>(".design-canvas__fit")!;
      expect([box.style.width, box.style.height]).toEqual(["640px", "450px"]);
      // A phone screen, on its own device, fits as it is.
      await act(async () => { root.render(<RealDesignCanvas screen={signIn.screens[0]!} tokens={signIn.tokens} fit readOnly />); });
      expect([container.querySelector(".design-canvas")?.classList.contains("design-device--phone"), frame().style.width, frame().style.transform,
        container.querySelector<HTMLElement>(".design-canvas__fit")?.style.width]).toEqual([true, "390px", "", ""]);
      // Web takes the canvas's own width, as a browser window does.
      await act(async () => { root.render(<RealDesignCanvas screen={signIn.screens[0]!} tokens={signIn.tokens} device="web" fit readOnly />); });
      expect([container.querySelector(".design-canvas")?.className, frame().style.width, container.querySelector(".design-canvas__fit")])
        .toEqual(["design-canvas design-canvas--read design-device--web", "", null]);
      // While editing, the screen keeps its device's width unscaled, and the canvas scrolls.
      await act(async () => { root.render(<RealDesignCanvas screen={view.screens[0]!} tokens={view.tokens} device="tablet" fit onChange={vi.fn()} />); });
      await act(async () => { await Promise.resolve(); });
      const editing = container.querySelector(".design-editor .design-canvas")!;
      const edited = editing.querySelector<HTMLElement>(".design-canvas__frame")!;
      expect([editing.className, edited.style.width, edited.style.transform]).toEqual(["design-canvas design-device--tablet design-canvas--fit", "768px", ""]);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
    }
  }, fixtures);

  await assertUICase("ADR-403/UI-175: a design in its full look draws its fonts, scale and inks, surfaces with gradients, pictures under tints and patterns, shadows, corners, heights, widths, uneven columns and type; a wireframe leaves the look out", async () => {
    const landing = landingView();
    const src = vi.fn((image: string) => image === LANDING_HERO ? "blob:hero" : image === LANDING_PHOTO ? "blob:photo" : undefined);
    // null draws without the project's pictures.
    const draw = async (wireframe = false, pictures: { readonly src: (image: string) => string | undefined } | null = { src }) => {
      await act(async () => { root.render(<></>); });
      await act(async () => { root.render(<RealDesignCanvas screen={landing.screens[0]!} tokens={landing.tokens} wireframe={wireframe} pictures={pictures ?? undefined}
        readOnly />); });
    };
    const heading = (text: string) => [...container.querySelectorAll<HTMLElement>('[role="heading"]')].find((element) => element.textContent === text)!;
    const text = (words: string) => [...container.querySelectorAll<HTMLElement>(".design-text")].find((element) => element.textContent === words)!;
    const button = (label: string) => [...container.querySelectorAll<HTMLElement>(".design-button")].find((element) => element.textContent === label)!;
    const has = (element: Element, ...names: string[]) => names.filter((name) => !element.classList.contains(name));
    await draw();
    // The screen draws in the design's font, its headings in the heading font, at the expressive scale.
    const screen = container.querySelector<HTMLElement>(".design-screen")!;
    expect(has(screen, "design-font--inter", "design-heading-font--playfair-display", "design-scale--expressive")).toEqual([]);
    // Words keep the design's text color where it reads, on the gold accent too, and take its light background color on the dark fills; links keep the
    // primary where it reads.
    expect(["background", "surface", "primary", "text", "accent"].map((name) => screen.style.getPropertyValue(`--design-on-${name}`)))
      .toEqual(["#1c1917", "#1c1917", "#fffbf5", "#fffbf5", "#1c1917"]);
    expect(["--design-on-background-muted", "--design-on-background-link", "--design-on-primary-link", "--design-on-dark-tint", "--design-on-light-tint",
      "--design-shadow-color"].map((name) => screen.style.getPropertyValue(name))).toEqual(["#78716c", "#b45309", "#fffbf5", "#fffbf5", "#1c1917", "#1c1917"]);
    // The hero draws its picture behind its blocks under the dark tint, at least tall, with its words at the bottom.
    const hero = heading("Roasted by hand, poured with care").closest<HTMLElement>(".design-stack")!;
    expect(has(hero, "design-surface", "design-picture", "design-tint--dark", "design-min-height--tall", "design-justify--end")).toEqual([]);
    expect(hero.style.getPropertyValue("--design-picture-layer")).toBe('url("blob:hero")');
    expect([...heading("Roasted by hand, poured with care").classList]).toEqual(["design-heading", "design-heading--1", "design-heading-size--hero",
      "design-weight--black", "design-tracking--tight", "design-text-align--start", "design-color--text"]);
    expect(has(text("Small-batch coffee"), "design-variant--eyebrow", "design-color--accent")).toEqual([]);
    expect(has(text("Single-origin beans, roasted every Monday and at your door by Friday."), "design-variant--lead")).toEqual([]);
    expect(has(button("Shop the roast"), "design-button--large", "design-corners--pill")).toEqual([]);
    // The story lays out uneven columns, lined up in the middle, in a centred column; the picture is arched and lifted.
    const farmer = container.querySelector<HTMLElement>('[role="img"][aria-label="A farmer holding ripe coffee cherries"]')!;
    expect([has(farmer, "design-image--shown", "design-corners--arch", "design-shadow--soft"), farmer.querySelector("img")?.getAttribute("src")]).toEqual([[], "blob:photo"]);
    const grid = farmer.closest<HTMLElement>(".design-grid")!;
    expect([has(grid, "design-grid--template", "design-grid--t1-2", "design-align--center"), grid.style.getPropertyValue("--design-columns")]).toEqual([[], ""]);
    expect(has(grid.closest(".design-stack")!, "design-max-width--wide")).toEqual([]);
    expect(has(heading("From one farm to your cup"), "design-heading--2", "design-heading-size--large", "design-uppercase", "design-tracking--wide")).toEqual([]);
    expect([has(text("We pay the farm first, then we roast."), "design-variant--quote"), has(text("Huila, Colombia: the 2026 harvest"), "design-variant--caption")]).toEqual([[], []]);
    // The band warms its dark fill into the primary under dots; its muted words take the fill's ink in the stylesheet.
    const band = heading("Join the Monday roast").closest<HTMLElement>(".design-stack")!;
    expect([has(band, "design-bg--text", "design-surface", "design-gradient", "design-gradient-from--text", "design-gradient-to--primary", "design-pattern--dots"),
      band.classList.contains("design-picture")]).toEqual([[], false]);
    expect(has(text("A fresh bag every week; skip whenever you like."), "design-color--muted")).toEqual([]);
    expect(has(button("Subscribe"), "design-button--secondary", "design-corners--pill")).toEqual([]);
    // Its quiet button reads across the gradient: a gradient gives links the words' ink, after the fills set theirs.
    const gradientRule = /\n\.design-gradient \{[^}]*--design-link: var\(--design-ink\);[^}]*\}/u.exec(canvasStyles);
    expect([gradientRule !== null, (gradientRule?.index ?? 0) > canvasStyles.lastIndexOf("\n.design-bg--danger {")]).toEqual([true, true]);
    // On a phone-width screen a section keeps at most four spacing units of padding, after the rules it narrows.
    const phonePadding = /@container design-screen \(max-width: 480px\) \{\n  \.design-stack \{ padding: calc\(min\(var\(--design-pad, 0\), 4\) \* var\(--design-spacing\)\); \}/u.exec(canvasStyles);
    expect([phonePadding !== null, (phonePadding?.index ?? 0) > Math.max(canvasStyles.indexOf("\n.design-card {"), canvasStyles.indexOf("\n.design-max-width--wide {"))])
      .toEqual([true, true]);
    // The plan cards, in a centred section: a shadow in place of Raised with large corners, an ember-to-gold gradient, and a picture under a light tint
    // with square corners.
    const card = (name: string) => heading(name).closest<HTMLElement>(".design-card")!;
    expect([has(card("Solo"), "design-bg--surface", "design-card--shadowed", "design-shadow--lifted", "design-corners--large"), card("Solo").classList.contains("design-card--raised")])
      .toEqual([[], false]);
    expect(has(card("House"), "design-bg--primary", "design-gradient", "design-gradient-from--primary", "design-gradient-to--accent", "design-shadow--dramatic")).toEqual([]);
    expect(has(heading("Pick your plan").closest(".design-stack")!, "design-max-width--wide")).toEqual([]);
    expect([has(card("Office"), "design-picture", "design-tint--light", "design-corners--square"), card("Office").style.getPropertyValue("--design-picture-layer")])
      .toEqual([[], 'url("blob:photo")']);
    // A wireframe draws the fills alone, in greys: no gradients, patterns, pictures or tints; shadows become outlines in the stylesheet.
    await draw(true);
    expect([heading("Roasted by hand, poured with care").closest(".design-stack")!.className, heading("Join the Monday roast").closest(".design-stack")!.className])
      .toEqual(["design-stack design-stack--column design-align--stretch design-justify--end design-min-height--tall",
        "design-stack design-stack--column design-align--center design-justify--start design-bg--text"]);
    expect([has(card("Solo"), "design-shadow--lifted"), container.querySelector<HTMLElement>(".design-screen")!.style.getPropertyValue("--design-on-primary")]).toEqual([[], "#ffffff"]);
    // Without a picture the project can show, the hero draws its fill and its words keep the screen's ink.
    await draw(false, null);
    const plain = heading("Roasted by hand, poured with care").closest<HTMLElement>(".design-stack")!;
    expect([plain.classList.contains("design-picture"), plain.classList.contains("design-tint--dark"), plain.style.getPropertyValue("--design-picture-layer")]).toEqual([false, false, ""]);
    // A picture that fails to load is left out with its tint.
    const image = globalThis.Image;
    vi.stubGlobal("Image", class { onerror: (() => void) | null = null; set src(_value: string) { queueMicrotask(() => this.onerror?.()); } });
    try {
      await draw();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const failed = heading("Roasted by hand, poured with care").closest<HTMLElement>(".design-stack")!;
      expect([failed.classList.contains("design-picture"), failed.classList.contains("design-tint--dark")]).toEqual([false, false]);
    } finally {
      vi.stubGlobal("Image", image);
    }
  }, fixtures);
}
