/**
 * ADR-360/UI-175: one screen of a design in the Puck canvas. Puck draws the app's own blocks on
 * the design's tokens, with the catalog's palette and outline on the left and the chosen block's
 * fields on the right; its iframe is off and its stylesheet loads nothing remote, so the app's
 * WebView policy stays unchanged. Puck is only the canvas: each change comes back as the
 * design's own blocks, and Design mode saves them through the service. Its drag library's rules,
 * which the policy refuses inline, come from the app's own stylesheet (design-dnd.css).
 * ADR-389: a link's Goes to field offers the design's screens, a table's rows have one field per
 * column, a wireframe draws in greys, and Click through follows links on a read-only screen. Stage B:
 * an Image's Picture field chooses one of the project's pictures, a Component block places one of the
 * design's components, and a component is edited here as a screen is, without Component blocks.
 * ADR-390: a screen has a top bar and a bottom bar, drop areas of their own that stay in view while
 * the screen scrolls, and a placed component's This place field sets what differs where it is placed.
 * ADR-402: Design mode draws a screen on the device the human previews it as. Web fills the canvas as a
 * browser window does; Desktop, Tablet and Phone lay out at their own width, scaled down to fit when the
 * screen is drawn to read, so each device looks the same however wide the canvas is. ADR-403: the screen
 * draws in the design's fonts, bundled with the app, and its type scale; a wireframe leaves the look out.
 */
import { createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FieldLabel, Puck, Render, createUsePuck, type Config, type Data, type Field, type Fields, type Overrides } from "@measured/puck";
import "@measured/puck/no-external.css";
import "./design-dnd.css";
import "./design-fonts.css";
import "./design-canvas.css";
import type { ProjectDesignBlock, ProjectDesignComponent, ProjectDesignScreen, ProjectDesignTokens } from "../core/project-designs.js";
import { DESIGN_BLOCKS, DESIGN_BLOCK_TYPES, DESIGN_DEVICE_WIDTHS, DESIGN_RENDERERS, DesignComponentsContext, DesignFollowContext, DesignPicturesContext,
  DesignWireframeContext, cellKey, designPuckDefaults, designScreenClass, designSettings, designTokenStyle, fromPuckBlocks, toPuckBlocks, type DesignBlockType,
  type DesignFieldSpec, type DesignPictures, type DesignPreviewDevice } from "./design-catalog.js";

/** ADR-389: a screen a link can go to. */
export type DesignScreenChoice = Pick<ProjectDesignScreen, "id" | "title">;
/** ADR-389 stage B: a component a Component block can place. */
export type DesignComponentChoice = Pick<ProjectDesignComponent, "id" | "title">;

/** ADR-390: what the canvas reports after an edit: a screen's top bar, content and bottom bar; a component's bars are always empty. */
export interface DesignCanvasBlocks {
  readonly top: ProjectDesignBlock[];
  readonly content: ProjectDesignBlock[];
  readonly bottom: ProjectDesignBlock[];
}

export interface DesignCanvasProps {
  /** The screen to draw, with any unsaved edits; the canvas starts from it and reports each change. */
  readonly screen: ProjectDesignScreen;
  readonly tokens: ProjectDesignTokens;
  /** ADR-389: drawn as a wireframe, in greys with outlined controls. */
  readonly wireframe?: boolean | undefined;
  /** ADR-389: the design's screens, which a link's Goes to field offers. */
  readonly screens?: readonly DesignScreenChoice[] | undefined;
  /** An earlier revision is drawn to read, without the palette or fields. */
  readonly readOnly?: boolean;
  readonly onChange?: (blocks: DesignCanvasBlocks) => void;
  /** ADR-360 step 2: the block selected on the screen, or none, which a message to the Agent names. */
  readonly onSelect?: (blockId: string | undefined) => void;
  /** ADR-389: Click through. On a read-only screen, a link goes to the screen it names. */
  readonly onNavigate?: ((screenId: string) => void) | undefined;
  /** ADR-389 stage B: the design's components, which Component blocks draw and a Component block's field offers. */
  readonly components?: readonly ProjectDesignComponent[] | undefined;
  /** ADR-389 stage B: a component is edited here as a screen is; its blocks hold no Component blocks. */
  readonly part?: "screen" | "component";
  /** ADR-389 stage B: the project's pictures, which Image blocks show and the Picture field offers. */
  readonly pictures?: DesignPictures | undefined;
  /** ADR-402: the device the screen is previewed on instead of its own; it changes nothing in the design. */
  readonly device?: DesignPreviewDevice | undefined;
  /** ADR-402: Desktop, Tablet and Phone keep their width, scaled down to fit while read only; while editing, the canvas scrolls instead. */
  readonly fit?: boolean | undefined;
}

/**
 * ADR-402: how much a device's width scales down to fit the canvas, and the height the screen then takes. Without a width, or
 * where sizes cannot be observed, the screen is drawn at its own size.
 */
function useDeviceFit(width: number | undefined) {
  const canvas = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ readonly available: number; readonly height: number }>();
  useEffect(() => {
    const room = canvas.current;
    const drawn = frame.current;
    if (width === undefined || room === null || drawn === null || typeof ResizeObserver === "undefined") return undefined;
    const measure = (): void => {
      const style = getComputedStyle(room);
      const available = room.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
      setSize((current) => current?.available === available && current.height === drawn.offsetHeight ? current : { available, height: drawn.offsetHeight });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(room);
    observer.observe(drawn);
    measure();
    return () => observer.disconnect();
  }, [width]);
  const scale = width === undefined || size === undefined || size.available <= 0 ? 1 : Math.min(1, size.available / width);
  return { canvas, frame, scale, height: size?.height };
}

/** A value in words for a field's options, such as "Space between" for between. */
function words(value: string): string {
  if (value === "between") return "Space between";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

type Option = { readonly label: string; readonly value: string };

/** The screens a link can go to: nowhere, the design's screens, and any named screen not designed yet, which a save keeps. */
function screenOptions(screens: readonly DesignScreenChoice[], named: readonly unknown[]): Option[] {
  const known = new Set(screens.map((screen) => screen.id));
  const later = [...new Set(named.filter((id): id is string => typeof id === "string" && id !== "" && !known.has(id)))];
  return [{ label: "Nowhere", value: "" }, ...screens.map((screen) => ({ label: screen.title, value: screen.id })),
    ...later.map((id) => ({ label: `${id} (not designed yet)`, value: id }))];
}

/** The components a Component block can place: none chosen, the design's components, and a named one the design lacks, which a save refuses. */
function componentOptions(components: readonly DesignComponentChoice[], named: unknown): Option[] {
  const missing = typeof named === "string" && named !== "" && !components.some(({ id }) => id === named) ? [{ label: `${named} (not in this design)`, value: named }] : [];
  return [{ label: "Choose a component", value: "" }, ...components.map((component) => ({ label: component.title, value: component.id })), ...missing];
}

/** ADR-389 stage B: a small picture, once it can be shown. */
function PictureThumb({ image }: { readonly image: string }) {
  const source = useContext(DesignPicturesContext)?.src(image);
  return source === undefined ? <span className="design-picture-field__thumb" aria-hidden="true" />
    : <img className="design-picture-field__thumb" src={source} alt="" draggable={false} />;
}

/** ADR-389 stage B: the Picture field: the picture shown, the project's pictures to choose from on request, and none for the placeholder. */
function DesignPictureField({ label, value, onChange, readOnly }: { readonly label: string; readonly value: unknown; readonly onChange: (value: string) => void;
  readonly readOnly?: boolean | undefined }) {
  const pictures = useContext(DesignPicturesContext);
  const [open, setOpen] = useState(false);
  const chosen = typeof value === "string" && value !== "" ? value : undefined;
  const choices = pictures?.choices;
  const listed = Array.isArray(choices) ? choices : [];
  // A picture is named by its file, as listed or as its reference says, or as one the human gave; the reference shows on hover.
  const name = chosen === undefined ? "None: the placeholder" : listed.find(({ image }) => image === chosen)?.title
    ?? (chosen.startsWith("deliverable:") ? chosen.slice(chosen.lastIndexOf("/") + 1) : "A picture you gave");
  return (
    <FieldLabel label={label} el="div" readOnly={readOnly}>
      <div className="design-picture-field">
        <span className="design-picture-field__current" title={chosen}>{chosen !== undefined && <PictureThumb image={chosen} />}<span>{name}</span></span>
        {readOnly !== true && pictures?.loadChoices !== undefined && (
          <span className="design-picture-field__actions">
            <button type="button" aria-expanded={open} onClick={() => {
              if (!open && (choices === undefined || choices === "failed")) pictures.loadChoices?.();
              setOpen(!open);
            }}>Choose…</button>
            {chosen !== undefined && <button type="button" onClick={() => onChange("")}>None</button>}
          </span>
        )}
        {open && readOnly !== true && (
          <div className="design-picture-field__choices">
            {choices === undefined || choices === "loading" ? <p role="status">Looking for the project’s pictures…</p>
              : choices === "failed" ? <p role="alert">Couldn’t list the project’s pictures. <button type="button" onClick={() => pictures?.loadChoices?.()}>Retry</button></p>
              : choices.length === 0 ? <p>No pictures yet. Attach a PNG, JPEG, GIF or WebP to a message, or ask for a Task that delivers one.</p>
              : <ul aria-label="The project's pictures">{choices.map((choice) => (
                <li key={choice.image}>
                  <button type="button" aria-pressed={choice.image === chosen} title={choice.image} onClick={() => { onChange(choice.image); setOpen(false); }}>
                    <PictureThumb image={choice.image} /><span>{choice.title}</span><small>{choice.from === "input" ? "You gave it" : "Delivered"}</small>
                  </button>
                </li>
              ))}</ul>}
          </div>
        )}
      </div>
    </FieldLabel>
  );
}

/** ADR-390: the properties a setting may change here: a block's own words, numbers, choices, switches and screen. Lists, pictures and
 * components are shown, and only the design's JSON changes them. */
const SETTABLE: ReadonlySet<DesignFieldSpec["kind"]> = new Set(["text", "textarea", "number", "select", "switch", "choice", "screen"]);

type SpecFields = { readonly label: string; readonly fields: Record<string, DesignFieldSpec>; readonly defaults: Record<string, unknown> };
/** One block type's label, fields and defaults, read without its type parameter. */
const blockSpec = (type: string): SpecFields | undefined => (Object.hasOwn(DESIGN_BLOCKS, type) ? DESIGN_BLOCKS[type as DesignBlockType] as unknown as SpecFields : undefined);

/** ADR-390: a component's blocks, at any depth, as a setting names them. */
function blocksOf(blocks: readonly ProjectDesignBlock[]): ProjectDesignBlock[] {
  return blocks.flatMap((block) => [block, ...blocksOf((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? [])]);
}

/** ADR-390: a setting's value in words. */
function settingWords(field: DesignFieldSpec | undefined, value: unknown, screens: readonly DesignScreenChoice[]): string {
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : String((item as { readonly title?: unknown; readonly item?: unknown } | null)?.title
    ?? (item as { readonly item?: unknown } | null)?.item ?? ""))).join(", ");
  if (field?.kind === "screen") return screens.find(({ id }) => id === value)?.title ?? String(value);
  return typeof value === "string" && field?.kind === "select" ? words(value) : String(value);
}

/**
 * ADR-390: a placed component's This place field: the settings it has here in words, each removable, and a setting added by choosing
 * one of the component's blocks, one of its properties and a value. The service checks the block as this place shows it.
 */
function DesignSettingsField({ label, value, onChange, readOnly, use, screens }: { readonly label: string; readonly value: unknown;
  readonly onChange: (value: Record<string, Record<string, unknown>> | undefined) => void; readonly readOnly?: boolean | undefined; readonly use: unknown;
  readonly screens: readonly DesignScreenChoice[] }) {
  const components = useContext(DesignComponentsContext);
  const component = typeof use === "string" ? components.get(use) : undefined;
  const settings = designSettings(value) ?? {};
  const blocks = component === undefined ? [] : blocksOf(component.content);
  const [blockId, setBlockId] = useState("");
  const [key, setKey] = useState("");
  const [draft, setDraft] = useState<unknown>(undefined);
  const block = blocks.find(({ props }) => props.id === blockId);
  const spec = block === undefined ? undefined : blockSpec(block.type);
  const settable = spec === undefined ? [] : Object.entries(spec.fields).filter(([, field]) => SETTABLE.has(field.kind));
  const field = settable.find(([name]) => name === key)?.[1];
  /** The value this place shows for a block's property: its setting, else the component's, else the default. */
  const shown = (id: string, name: string): unknown => {
    const own = blocks.find(({ props }) => props.id === id);
    return settings[id]?.[name] ?? (own?.props as Record<string, unknown> | undefined)?.[name] ?? (own === undefined ? undefined : blockSpec(own.type)?.defaults[name]);
  };
  const choices = (): string[] => {
    if (field?.kind === "choice") {
      const list = shown(blockId, field.of);
      return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
    }
    if (field?.kind === "select") return [...field.options];
    return [];
  };
  const valid = field !== undefined && (field.kind === "switch" ? typeof draft === "boolean"
    : field.kind === "number" ? typeof draft === "number" && Number.isInteger(draft) && draft >= field.min && draft <= field.max
    : field.kind === "text" || field.kind === "textarea" ? typeof draft === "string" && draft.trim() !== "" && draft.trim().length <= field.max
    : field.kind === "screen" ? screens.some(({ id }) => id === draft) : choices().includes(String(draft)));
  const remove = (id: string, name: string): void => {
    const { [name]: _removed, ...rest } = settings[id] ?? {};
    const { [id]: _entry, ...others } = settings;
    const next = Object.keys(rest).length === 0 ? others : { ...others, [id]: rest };
    onChange(Object.keys(next).length === 0 ? undefined : next);
  };
  const add = (): void => {
    if (!valid || block === undefined) return;
    onChange({ ...settings, [blockId]: { ...settings[blockId], [key]: typeof draft === "string" ? draft.trim() : draft } });
    setKey("");
    setDraft(undefined);
  };
  const listed = Object.entries(settings).flatMap(([id, changes]) => Object.entries(changes).map(([name, changed]) => ({ id, name, changed })));
  const named = (id: string): string => {
    const found = blocks.find(({ props }) => props.id === id);
    return found === undefined ? `${id} (not in this component)` : `${blockSpec(found.type)?.label ?? found.type} ${id}`;
  };
  return (
    <FieldLabel label={label} el="div" readOnly={readOnly}>
      <div className="design-settings-field">
        {component === undefined ? <p>Choose a component first.</p> : listed.length === 0
          ? <p>Shown as the component is. Add a setting to change one of its blocks here, such as which tab is active.</p>
          : <ul aria-label="Settings for this place">{listed.map(({ id, name, changed }) => {
            const found = blocks.find(({ props }) => props.id === id);
            const property = found === undefined ? undefined : blockSpec(found.type)?.fields[name];
            return (
              <li key={`${id}.${name}`}>
                <span>{named(id)}: {property?.label ?? name} {settingWords(property, changed, screens)}</span>
                {readOnly !== true && <button type="button" aria-label={`Remove ${property?.label ?? name} of ${id}`} onClick={() => remove(id, name)}>Remove</button>}
              </li>
            );
          })}</ul>}
        {readOnly !== true && component !== undefined && blocks.length > 0 && (
          <div className="design-settings-field__add">
            <select aria-label="Block to change here" value={blockId} onChange={(event) => { setBlockId(event.target.value); setKey(""); setDraft(undefined); }}>
              <option value="">Choose a block</option>
              {blocks.map(({ type, props }) => <option key={props.id} value={props.id}>{blockSpec(type)?.label ?? type} {props.id}</option>)}
            </select>
            {block !== undefined && (
              <select aria-label="Property to change" value={key} onChange={(event) => { setKey(event.target.value); setDraft(shown(blockId, event.target.value)); }}>
                <option value="">Choose a property</option>
                {settable.map(([name, item]) => <option key={name} value={name}>{item.label}</option>)}
              </select>
            )}
            {field !== undefined && (field.kind === "text" || field.kind === "textarea"
              ? <input aria-label="Value here" value={typeof draft === "string" ? draft : ""} maxLength={field.max} onChange={(event) => setDraft(event.target.value)} />
              : field.kind === "number"
                ? <input aria-label="Value here" type="number" min={field.min} max={field.max} step={1} value={typeof draft === "number" ? draft : ""}
                  onChange={(event) => setDraft(event.target.value === "" ? undefined : Number(event.target.value))} />
                : field.kind === "switch"
                  ? <select aria-label="Value here" value={draft === true ? "yes" : draft === false ? "no" : ""} onChange={(event) => setDraft(event.target.value === "yes")}>
                    <option value="" disabled>Choose</option><option value="yes">Yes</option><option value="no">No</option>
                  </select>
                  : <select aria-label="Value here" value={typeof draft === "string" ? draft : ""} onChange={(event) => setDraft(event.target.value)}>
                    <option value="" disabled>Choose</option>
                    {field.kind === "screen" ? screens.map((screen) => <option key={screen.id} value={screen.id}>{screen.title}</option>)
                      : choices().map((choice) => <option key={choice} value={choice}>{field.kind === "select" ? words(choice) : choice}</option>)}
                  </select>)}
            {field !== undefined && <button type="button" disabled={!valid} onClick={add}>Set here</button>}
          </div>
        )}
      </div>
    </FieldLabel>
  );
}

/**
 * ADR-390: the This place field as Puck draws it. Puck keeps the first render function a custom field gives it, so this one stays the
 * same and reads the component placed and the design's screens from the field it is handed, which resolveFields completes.
 */
function SettingsFieldRender({ field, value, onChange, readOnly }: { readonly field: { readonly label?: string; readonly use?: unknown;
  readonly screens?: readonly DesignScreenChoice[] }; readonly value: unknown; readonly onChange: (value: Record<string, Record<string, unknown>> | undefined) => void;
  readonly readOnly?: boolean | undefined }) {
  return <DesignSettingsField label={field.label ?? "This place"} value={value} onChange={onChange} readOnly={readOnly} use={field.use} screens={field.screens ?? []} />;
}

/** The texts of a list property as Puck holds it. */
function listed(value: unknown): string[] {
  return Array.isArray(value) ? value.map((row) => (row as { readonly value?: unknown } | null)?.value).filter((text): text is string => typeof text === "string" && text !== "") : [];
}

/** One property of each row of a list property, as Puck holds it. */
function each(value: unknown, key: string): unknown[] {
  return Array.isArray(value) ? value.map((row) => (row as Record<string, unknown> | null)?.[key]) : [];
}

/** One property's Puck field. A field whose options come from the block's own lists, the design's screens or its components is completed by resolveField. */
function puckField(field: DesignFieldSpec, screens: readonly DesignScreenChoice[], components: readonly DesignComponentChoice[]): Field {
  switch (field.kind) {
    case "text": return { type: "text", label: field.label };
    case "textarea": return { type: "textarea", label: field.label };
    case "number": return { type: "number", label: field.label, min: field.min, max: field.max };
    case "select": return { type: "select", label: field.label, options: field.options.map((value) => ({ label: words(value), value })) };
    case "switch": return { type: "radio", label: field.label, options: [{ label: "Yes", value: true }, { label: "No", value: false }] };
    case "texts": return { type: "array", label: field.label, arrayFields: { value: { type: "text", label: "Text" } }, defaultItemProps: { value: "" },
      getItemSummary: (item: { readonly value?: string }) => item.value || "New", min: field.min, max: field.max };
    case "rows": return { type: "array", label: field.label, arrayFields: { title: { type: "text", label: "Title" }, detail: { type: "text", label: "Detail" },
      ...(field.links === true ? { goesTo: { type: "select", label: "Goes to", options: screenOptions(screens, []) } } : {}) },
      defaultItemProps: { title: "Item" }, getItemSummary: (item: { readonly title?: string }) => item.title || "New", min: field.min, max: field.max };
    case "choice": return { type: "select", label: field.label, options: [{ label: "None", value: "" }] };
    case "screen": return { type: "select", label: field.label, options: screenOptions(screens, []) };
    case "links": return { type: "array", label: field.label, arrayFields: {
      item: { type: "select", label: "Item", options: [{ label: "None", value: "" }] },
      goesTo: { type: "select", label: "Goes to", options: screenOptions(screens, []) },
    }, defaultItemProps: { item: "", goesTo: "" }, max: field.max,
    getItemSummary: (link: { readonly item?: string; readonly goesTo?: string }) => (link.item && link.goesTo ? `${link.item} → ${link.goesTo}` : "New link") };
    case "cells": return { type: "array", label: field.label, arrayFields: { [cellKey(0)]: { type: "text", label: "Cell" } }, defaultItemProps: { [cellKey(0)]: "" },
      getItemSummary: (row: Record<string, unknown>) => (typeof row[cellKey(0)] === "string" && row[cellKey(0)] !== "" ? row[cellKey(0)] as string : "New row"), max: field.max };
    case "ints": return { type: "array", label: field.label, arrayFields: { value: { type: "number", label: "Value", min: field.min, max: field.max } },
      defaultItemProps: { value: 50 }, getItemSummary: (item: { readonly value?: number }) => (item.value === undefined ? "New" : String(item.value)),
      min: field.minItems, max: field.maxItems };
    case "image": return { type: "custom", label: field.label,
      render: ({ value, onChange, readOnly }) => <DesignPictureField label={field.label} value={value} onChange={onChange} readOnly={readOnly} /> };
    case "component": return { type: "select", label: field.label, options: componentOptions(components, undefined) };
    case "settings": return { type: "custom", label: field.label, render: SettingsFieldRender, screens } as unknown as Field;
  }
}

/** A field completed from the block as it now stands: a choice from its own list, links from its items, cells by its columns, screens and components it names. */
function resolveField(field: DesignFieldSpec, key: string, props: Record<string, unknown>, screens: readonly DesignScreenChoice[],
  components: readonly DesignComponentChoice[], base: Field): Field {
  switch (field.kind) {
    case "choice": return { type: "select", label: field.label, options: [{ label: "None", value: "" }, ...listed(props[field.of]).map((text) => ({ label: text, value: text }))] };
    case "screen": return { type: "select", label: field.label, options: screenOptions(screens, [props[key]]) };
    case "component": return { type: "select", label: field.label, options: componentOptions(components, props[key]) };
    // ADR-390: the settings offer the blocks of the component this block places.
    case "settings": return { type: "custom", label: field.label, render: SettingsFieldRender, use: props["use"], screens } as unknown as Field;
    case "rows": {
      if (field.links !== true || base.type !== "array") return base;
      return { ...base, arrayFields: { ...base.arrayFields, goesTo: { type: "select", label: "Goes to", options: screenOptions(screens, each(props[key], "goesTo")) } } };
    }
    case "links": {
      if (base.type !== "array") return base;
      return { ...base, arrayFields: {
        item: { type: "select", label: "Item", options: [{ label: "None", value: "" }, ...listed(props[field.of]).map((text) => ({ label: text, value: text }))] },
        goesTo: { type: "select", label: "Goes to", options: screenOptions(screens, each(props[key], "goesTo")) },
      } };
    }
    case "cells": {
      if (base.type !== "array") return base;
      const columns = listed(props[field.of]);
      return { ...base, arrayFields: Object.fromEntries(columns.map((column, index) => [cellKey(index), { type: "text", label: column }])),
        defaultItemProps: Object.fromEntries(columns.map((_, index) => [cellKey(index), ""])) };
    }
    default: return base;
  }
}

/**
 * Puck's configuration: the catalog's blocks in its palette groups, drawn on the screen's tokens or as a wireframe. ADR-389 stage B:
 * the palette offers the Component block on a screen of a design that has components; a component's own blocks hold none. ADR-390:
 * a screen's top and bottom bars are slots of its own, drawn above and below its content; a component has none.
 */
export function designPuckConfig(tokens: ProjectDesignTokens, screens: readonly DesignScreenChoice[] = [], wireframe = false,
  parts: readonly DesignComponentChoice[] = [], part: "screen" | "component" = "screen"): Config {
  const components = Object.fromEntries(DESIGN_BLOCK_TYPES.map((type) => {
    const spec = DESIGN_BLOCKS[type] as unknown as { readonly label: string; readonly container: boolean; readonly fields: Record<string, DesignFieldSpec> };
    const fields: Fields = Object.fromEntries([...Object.entries(spec.fields).map(([key, field]) => [key, puckField(field, screens, parts)] as const),
      ...(spec.container ? [["content", { type: "slot", ...(part === "component" ? { disallow: ["Component"] } : {}) } as Field] as const] : [])]);
    const resolved = Object.entries(spec.fields).filter(([, field]) => field.kind === "choice" || field.kind === "screen" || field.kind === "links"
      || field.kind === "cells" || field.kind === "component" || field.kind === "settings" || (field.kind === "rows" && field.links === true));
    const renderer = DESIGN_RENDERERS[type as DesignBlockType] as (props: Record<string, unknown>) => ReactNode;
    return [type, {
      label: spec.label, fields,
      // A new Component block places the design's first component.
      defaultProps: type === "Component" ? { use: parts[0]?.id ?? "" } : designPuckDefaults(type as DesignBlockType),
      ...(resolved.length === 0 ? {} : { resolveFields: (data: { readonly props: Record<string, unknown> }) => ({ ...fields,
        ...Object.fromEntries(resolved.map(([key, field]) => [key, resolveField(field, key, data.props, screens, parts, fields[key]!)])) }) }),
      // Each block draws as its own component, so a link can follow while Click through is on.
      render: (props: Record<string, unknown>) => createElement(renderer, props),
    }];
  }));
  const groups = ["Layout", "Content", "Controls", "Navigation", "Components"] as const;
  const screenClass = designScreenClass(tokens, wireframe);
  return {
    categories: Object.fromEntries(groups.map((group) => [group.toLowerCase(), { title: group,
      components: DESIGN_BLOCK_TYPES.filter((type) => DESIGN_BLOCKS[type].group === group),
      ...(group === "Components" && (part === "component" || parts.length === 0) ? { visible: false } : {}) }])),
    components,
    // The screen itself has no properties: its title and device are the workspace's. ADR-390: its bars are slots that hold blocks.
    root: part === "screen" ? {
      fields: { top: { type: "slot" }, bottom: { type: "slot" } },
      render: ({ children, top: Top, bottom: Bottom }: { readonly children?: ReactNode; readonly top?: BarSlot; readonly bottom?: BarSlot }) => (
        <div className={`${screenClass} design-screen--viewport`} style={designTokenStyle(tokens, wireframe)}>
          {Top !== undefined && <Top className="design-screen__bar design-screen__bar--top" minEmptyHeight={44} />}
          <div className="design-screen__content">{children}</div>
          {Bottom !== undefined && <Bottom className="design-screen__bar design-screen__bar--bottom" minEmptyHeight={44} />}
        </div>
      ),
    } : { fields: {}, render: ({ children }: { readonly children?: ReactNode }) => (
      <div className={screenClass} style={designTokenStyle(tokens, wireframe)}>{children}</div>
    ) },
  } as unknown as Config;
}

/** ADR-390: a bar's slot as Puck hands it to the screen: a drop area while editing, its blocks when drawn to read. */
type BarSlot = (props: { readonly className?: string; readonly minEmptyHeight?: number }) => ReactNode;

const usePuckState = createUsePuck();

/** Reports the selected block's id inside Puck, where its state lives. */
function SelectedBlock({ onSelect }: { readonly onSelect: (blockId: string | undefined) => void }) {
  const selected = usePuckState((state) => {
    const id: unknown = state.selectedItem?.props.id;
    return typeof id === "string" ? id : undefined;
  });
  useEffect(() => onSelect(selected), [selected, onSelect]);
  return null;
}

/** Puck's palette items as compact labels, and a hint in the fields until a block is chosen. */
const overrides: Partial<Overrides> = {
  drawerItem: ({ name }) => <div className="design-palette__item">{(DESIGN_BLOCKS as Record<string, { readonly label: string } | undefined>)[name]?.label ?? name}</div>,
  fields: ({ children, itemSelector }) => itemSelector == null
    ? <p className="design-editor__hint">Choose a block on the screen to change it, or drag one in from Blocks.</p>
    : <>{children}</>,
};

/** One screen in the canvas: the palette and outline, the screen at its device's width, and the chosen block's fields. */
export default function DesignCanvas({ screen, tokens, wireframe = false, screens, readOnly = false, onChange, onSelect, onNavigate, components, part = "screen",
  pictures, device: shown, fit = false }: DesignCanvasProps) {
  // The screens a link offers and the components a Component block places, by their ids and titles, so a config is rebuilt only when they change.
  const screenKey = JSON.stringify((screens ?? []).map(({ id, title }) => [id, title]));
  const choices = useMemo((): DesignScreenChoice[] => (JSON.parse(screenKey) as [string, string][]).map(([id, title]) => ({ id, title })), [screenKey]);
  const partKey = JSON.stringify((components ?? []).map(({ id, title }) => [id, title]));
  const parts = useMemo((): DesignComponentChoice[] => (JSON.parse(partKey) as [string, string][]).map(([id, title]) => ({ id, title })), [partKey]);
  const config = useMemo(() => designPuckConfig(tokens, choices, wireframe, parts, part), [tokens, choices, wireframe, parts, part]);
  // ADR-389 stage B: Component blocks draw the components as they now stand.
  const contents = useMemo(() => new Map((components ?? []).map((component) => [component.id, component] as const)), [components]);
  // Puck starts from this data; the workspace remounts the canvas for another screen or revision. ADR-390: a screen's bars are the root's slots.
  const data = useMemo((): Data => ({
    root: { props: part === "screen" ? { top: toPuckBlocks(screen.top ?? []), bottom: toPuckBlocks(screen.bottom ?? []) } : {} } as unknown as Data["root"],
    content: toPuckBlocks(screen.content) as Data["content"] }), [screen, part]);
  // Puck subscribes to its data once, when it mounts, and keeps the handler it was given then. It is handed one that always calls
  // the newest, so a block edit applies to the design as it now stands rather than as it was when the canvas opened.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const change = useCallback((next: Data) => {
    const bars = (next.root.props ?? {}) as { readonly top?: unknown; readonly bottom?: unknown };
    onChangeRef.current?.({ top: fromPuckBlocks(Array.isArray(bars.top) ? bars.top : []), content: fromPuckBlocks(next.content),
      bottom: fromPuckBlocks(Array.isArray(bars.bottom) ? bars.bottom : []) });
  }, []);
  const device = shown ?? screen.device ?? "desktop";
  // ADR-402: in Design mode a fixed device keeps its width; Web, and every other canvas, takes the room it is given.
  const width = fit && device !== "web" ? DESIGN_DEVICE_WIDTHS[device] : undefined;
  const fitted = useDeviceFit(readOnly ? width : undefined);
  const provide = (node: ReactNode) => (
    <DesignComponentsContext.Provider value={contents}><DesignPicturesContext.Provider value={pictures}>
      <DesignWireframeContext.Provider value={wireframe}>{node}</DesignWireframeContext.Provider>
    </DesignPicturesContext.Provider></DesignComponentsContext.Provider>
  );
  if (readOnly) {
    const follow = onNavigate === undefined ? "" : " design-canvas--follow";
    if (width === undefined) {
      return provide(
        <div className={`design-canvas design-canvas--read design-device--${device}${follow}`}>
          <DesignFollowContext.Provider value={onNavigate}>
            <div className="design-canvas__frame"><Render config={config} data={data} /></div>
          </DesignFollowContext.Provider>
        </div>,
      );
    }
    // The screen lays out at its device's width and is scaled as a whole, so its blocks wrap as they would on that device.
    const scaled = fitted.scale < 1 && fitted.height !== undefined;
    return provide(
      <div ref={fitted.canvas} className={`design-canvas design-canvas--read design-canvas--fit design-device--${device}${follow}`}>
        <DesignFollowContext.Provider value={onNavigate}>
          <div className="design-canvas__fit" style={scaled ? { width: width * fitted.scale, height: fitted.height! * fitted.scale } : undefined}>
            <div ref={fitted.frame} className="design-canvas__frame" style={{ width, ...(scaled ? { transform: `scale(${fitted.scale})` } : {}) }}>
              <Render config={config} data={data} />
            </div>
          </div>
        </DesignFollowContext.Provider>
      </div>,
    );
  }
  return provide(
    <Puck config={config} data={data} iframe={{ enabled: false }} overrides={overrides} onChange={change}>
      {onSelect !== undefined && <SelectedBlock onSelect={onSelect} />}
      <div className="design-editor">
        <aside className="design-editor__palette" aria-label="Blocks">
          {/* NFR-UX-001: the editor's sections sit directly under Design mode's heading. */}
          <h2>Blocks</h2>
          <Puck.Components />
          <h2>Outline</h2>
          <Puck.Outline />
        </aside>
        <div className={`design-canvas design-device--${device}${width === undefined ? "" : " design-canvas--fit"}`}>
          <div className="design-canvas__frame" style={width === undefined ? undefined : { width }}><Puck.Preview /></div>
        </div>
        <aside className="design-editor__fields" aria-label="Block properties">
          <Puck.Fields />
        </aside>
      </div>
    </Puck>,
  );
}
