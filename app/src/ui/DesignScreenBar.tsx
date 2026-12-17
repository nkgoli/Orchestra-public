/**
 * ADR-360 step 3: the open design's screens as tabs. The human renames a screen in place
 * (double-click, or Rename in its menu), moves it left or right, and deletes it after confirming.
 * A screen's id never changes, so Tasks that cite it keep finding it. Each change is an unsaved
 * edit until Save, like any other edit in Design mode. ADR-389 stage B: the design's components
 * follow as tabs of their own, renamed and deleted the same way; a component a screen still places
 * is not deleted. ADR-390: up to forty screens, whose tabs scroll sideways when they no longer fit,
 * keeping the shown one in view.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectDesignComponent, ProjectDesignScreen } from "../core/project-designs.js";
import { PlanEditMenu } from "./PlanEditMenu.js";

/** A design holds at most forty screens (ADR-390) and twenty components, each titled in at most 80 characters (the wire contract's limits). */
export const DESIGN_SCREEN_LIMITS = { screens: 40, components: 20, title: 80 } as const;

export interface DesignScreenBarProps {
  readonly screens: readonly ProjectDesignScreen[];
  readonly pendingScreens?: readonly string[] | undefined;
  readonly activeId: string;
  /** An earlier revision is read only: its screens can be chosen but not changed. */
  readonly editable: boolean;
  readonly onSelect: (id: string) => void;
  readonly onAdd: () => void;
  readonly onRename: (id: string, title: string) => void;
  readonly onMove: (id: string, offset: -1 | 1) => void;
  readonly onDelete: (id: string) => void;
  /** ADR-389 stage B: the design's components, as tabs after the screens; one of them may be open instead of a screen. */
  readonly components?: readonly ProjectDesignComponent[] | undefined;
  readonly activeComponentId?: string | undefined;
  /** How many Component blocks place each component, so one in use is not deleted. */
  readonly componentUses?: ReadonlyMap<string, number> | undefined;
  readonly onSelectComponent?: ((id: string) => void) | undefined;
  readonly onRenameComponent?: ((id: string, title: string) => void) | undefined;
  readonly onDeleteComponent?: ((id: string) => void) | undefined;
  /** Controls for the shown screen at the row's end, such as its device. */
  readonly children?: ReactNode;
}

/** A screen or a component of the design, as the bar names them. */
type Part = { readonly kind: "screen" | "component"; readonly id: string };

/** One entry of a screen's or component's menu. */
interface PartAction {
  readonly label: string;
  readonly danger?: boolean;
  readonly run: () => void;
}

/** The screens' and components' tabs, the add and actions buttons, and the shown screen's controls. */
export function DesignScreenBar({ screens, pendingScreens, activeId, editable, onSelect, onAdd, onRename, onMove, onDelete, components = [], activeComponentId,
  componentUses, onSelectComponent, onRenameComponent, onDeleteComponent, children }: DesignScreenBarProps) {
  const [renaming, setRenaming] = useState<Part & { readonly title: string }>();
  const [menu, setMenu] = useState<Part & { readonly x: number; readonly y: number }>();
  const [deleting, setDeleting] = useState<Part>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  // ADR-390: the shown screen's or component's tab scrolls into view, as after Click through to a screen far along the row.
  const tabs = useRef<HTMLDivElement>(null);
  const shownTab = activeComponentId === undefined ? `screen:${activeId}` : `component:${activeComponentId}`;
  useEffect(() => {
    tabs.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [shownTab]);
  const titleOf = ({ kind, id }: Part) => (kind === "screen" ? screens : components).find((item) => item.id === id)?.title ?? id;
  const uses = (id: string) => componentUses?.get(id) ?? 0;

  /** Keeps a new title that has words and differs; an emptied one leaves the title as it was. */
  const finishRename = (): void => {
    if (renaming === undefined) return;
    const title = renaming.title.replace(/\s+/gu, " ").trim().slice(0, DESIGN_SCREEN_LIMITS.title);
    if (title !== "" && title !== titleOf(renaming)) (renaming.kind === "screen" ? onRename : onRenameComponent)?.(renaming.id, title);
    setRenaming(undefined);
  };

  /** What the menu offers: rename, a screen's moves where there is room, and delete while another screen remains. */
  const actions = (part: Part): readonly PartAction[] => {
    if (part.kind === "component") {
      return [
        ...(onRenameComponent === undefined ? [] : [{ label: "Rename", run: () => setRenaming({ ...part, title: titleOf(part) }) }]),
        ...(onDeleteComponent === undefined ? [] : [{ label: "Delete component", danger: true, run: () => setDeleting(part) }]),
      ];
    }
    const index = screens.findIndex((screen) => screen.id === part.id);
    return [
      { label: "Rename", run: () => setRenaming({ ...part, title: titleOf(part) }) },
      ...(index > 0 ? [{ label: "Move left", run: () => onMove(part.id, -1) }] : []),
      ...(index < screens.length - 1 ? [{ label: "Move right", run: () => onMove(part.id, 1) }] : []),
      ...(screens.length > 1 ? [{ label: "Delete screen", danger: true, run: () => setDeleting(part) }] : []),
    ];
  };

  /** One tab, or its title being renamed in place. */
  const tab = (part: Part, title: string, selected: boolean, select: () => void) => renaming?.kind === part.kind && renaming.id === part.id ? (
    <input key={`${part.kind}:${part.id}`} className="design-workspace__rename" aria-label={`Rename ${title}`} value={renaming.title}
      maxLength={DESIGN_SCREEN_LIMITS.title} autoFocus onChange={(event) => setRenaming({ ...part, title: event.target.value })}
      onBlur={finishRename} onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); finishRename(); }
        if (event.key === "Escape") { event.preventDefault(); setRenaming(undefined); }
      }} />
  ) : (
    <button key={`${part.kind}:${part.id}`} type="button" role="tab" aria-selected={selected}
      data-pending={part.kind === "screen" && pendingScreens?.includes(part.id) || undefined}
      aria-description={part.kind === "screen" && pendingScreens?.includes(part.id) ? "Awaiting screen content" : undefined}
      className={part.kind === "component" ? "design-workspace__component-tab" : undefined}
      title={editable ? `Double-click to rename. Right-click to ${part.kind === "screen" ? "move or delete" : "delete"}.` : undefined}
      onClick={select}
      onDoubleClick={editable ? () => setRenaming({ ...part, title }) : undefined}
      onContextMenu={editable ? (event) => { event.preventDefault(); setMenu({ ...part, x: event.clientX, y: event.clientY }); } : undefined}>
      {title}
    </button>
  );

  const active: Part = activeComponentId === undefined ? { kind: "screen", id: activeId } : { kind: "component", id: activeComponentId };
  const blocked = deleting?.kind === "component" ? uses(deleting.id) : 0;
  return (
    <div className="design-workspace__screenbar">
      <div className="design-workspace__screen-row">
        <div className="design-workspace__screens" role="tablist" aria-label="Screens" ref={tabs}>
          {screens.map((item) => tab({ kind: "screen", id: item.id }, item.title, activeComponentId === undefined && item.id === activeId, () => onSelect(item.id)))}
          {components.length > 0 && onSelectComponent !== undefined && <>
            <span className="design-workspace__parts" aria-hidden="true">Components</span>
            {components.map((item) => tab({ kind: "component", id: item.id }, item.title, item.id === activeComponentId, () => onSelectComponent(item.id)))}
          </>}
        </div>
        {editable && screens.length < DESIGN_SCREEN_LIMITS.screens && (
          <button type="button" className="design-workspace__add" aria-label="Add a screen" title="Add a screen" onClick={onAdd}>+</button>
        )}
        {editable && (
          <button type="button" className="design-workspace__screen-actions" aria-label={active.kind === "screen" ? "Screen actions" : "Component actions"} aria-haspopup="menu"
            title={active.kind === "screen" ? "Rename, move or delete this screen" : "Rename or delete this component"} onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setMenu({ ...active, x: box.left, y: box.bottom + 4 });
            }}>⋯</button>
        )}
      </div>
      {children}
      {menu !== undefined && (
        <PlanEditMenu x={menu.x} y={menu.y} label={`${menu.kind === "screen" ? "Screen" : "Component"} ${titleOf(menu)}`} actions={actions(menu)}
          onChoose={(action) => action.run()} onClose={closeMenu} />
      )}
      {deleting !== undefined && (
        <div className="planning-board__confirm design-workspace__screen-confirm" role="alertdialog" aria-label={`Delete ${titleOf(deleting)}`}>
          {deleting.kind === "screen" ? <>
            <p>Delete the screen “{titleOf(deleting)}” and its blocks? Save makes it final, and Tasks that cite this screen will no longer find it.</p>
            <button type="button" onClick={() => { onDelete(deleting.id); setDeleting(undefined); }}>Delete</button>
            <button type="button" onClick={() => setDeleting(undefined)}>Cancel</button>
          </> : blocked > 0 ? <>
            <p>“{titleOf(deleting)}” is placed {blocked === 1 ? "once" : `${blocked} times`} on the screens. Remove those Component blocks first, then delete it.</p>
            <button type="button" onClick={() => setDeleting(undefined)}>OK</button>
          </> : <>
            <p>Delete the component “{titleOf(deleting)}” and its blocks? Save makes it final.</p>
            <button type="button" onClick={() => { onDeleteComponent?.(deleting.id); setDeleting(undefined); }}>Delete</button>
            <button type="button" onClick={() => setDeleting(undefined)}>Cancel</button>
          </>}
        </div>
      )}
    </div>
  );
}
