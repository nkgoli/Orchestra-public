/** Expose supplied application actions through pointer and keyboard menus with focus restoration. */

import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { WindowChromeSlot } from "./window-chrome-context.js";

const ApplicationMenuHelp = lazy(() => import("./ApplicationMenuHelp.js"));

export interface ApplicationMenuActions {
  readonly newProject?: () => void;
  /** ADR-328: open a chosen folder as its project. */
  readonly openFolder?: () => void;
  /** ADR-491: one Import… asks whether a project file or a definition is imported. */
  readonly importProject?: () => void;
  readonly recentProjects?: () => void;
  readonly teamSetup?: () => void;
  readonly settings?: () => void;
  readonly projectChat?: () => void;
  readonly work?: () => void;
  readonly overview?: () => void;
  readonly memory?: () => void;
  readonly appearance?: () => void;
  readonly support?: () => void;
  readonly applicationInfo?: () => void;
}

/**
 * ADR-407: a menu the workspace adds after View, such as Artifacts. Its items draw while it is open and close it when
 * chosen; what one opened, such as a dialog, draws while the menu bar does. Alt and its first letter open it.
 */
export interface ApplicationMenuExtra {
  readonly label: string;
  readonly items: (close: () => void) => ReactNode;
  /** A class for its popup's own layout. */
  readonly className?: string;
  /** What one of its items opened, while it is open. */
  readonly opened?: ReactNode;
}

const MENUS = [
  { label: "File", items: [["newProject", "New project"], ["openFolder", "Open folder…"], ["importProject", "Import…"], ["recentProjects", "Recent projects"]] },
  { label: "Edit", items: [["teamSetup", "Team setup"], ["settings", "Settings…"]] },
  { label: "View", items: [["projectChat", "Project Chat"], ["work", "Work"], ["overview", "Project overview…"], ["memory", "Memory"], ["appearance", "Appearance…"]] },
  { label: "Help", items: [["support", "Data & support…"], ["applicationInfo", "Application information"], ["shortcuts", "Menu keyboard shortcuts"]] },
] as const;

/** UI-106/157: menus expose existing human intent; opening one never submits work. */
export function ApplicationMenuBar({ actions = {}, extra, children, disabled = false, onOpenChange }: {
  readonly actions?: ApplicationMenuActions;
  /** ADR-407: the workspace's own menu, after View. */
  readonly extra?: ApplicationMenuExtra | undefined;
  readonly children: ReactNode;
  readonly disabled?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const menus: readonly ((typeof MENUS)[number] | ApplicationMenuExtra)[] = extra === undefined ? MENUS : [...MENUS.slice(0, 3), extra, MENUS[3]];
  const [openMenu, setOpenMenu] = useState<number>();
  const [focusedMenu, setFocusedMenu] = useState(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const header = useRef<HTMLElement>(null);
  const triggers = useRef<Array<HTMLButtonElement | null>>([]);
  const popup = useRef<HTMLDivElement>(null);
  const enterAtEnd = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const shown = openMenu === undefined ? undefined : menus[openMenu];
  // What the workspace's menu opened counts as open too, so the native views step aside for it (ADR-404).
  const extraOpened = extra?.opened !== undefined;
  const visible = shown !== undefined || shortcutsOpen || extraOpened;

  /** Return enabled buttons in the currently rendered popup for keyboard traversal. */
  const items = (): HTMLButtonElement[] => [...(popup.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];

  /** Remember the focused element outside the menu header before entering menu navigation. */
  const rememberFocus = (): void => {
    if (document.activeElement instanceof HTMLElement && !header.current?.contains(document.activeElement)) previousFocus.current = document.activeElement;
  };

  /** Close the popup, optionally returning focus to its menu trigger. */
  const close = (restoreFocus = false): void => {
    if (restoreFocus && openMenu !== undefined) triggers.current[openMenu]?.focus();
    setOpenMenu(undefined);
  };

  /** Open the chosen menu and record whether keyboard entry should start at its first or last enabled item. */
  const open = (index: number, last = false): void => {
    if (disabled) return;
    rememberFocus();
    enterAtEnd.current = last;
    setFocusedMenu(index);
    setOpenMenu(index);
  };

  useLayoutEffect(() => {
    if (openMenu === undefined) return;
    const choices = items();
    ((enterAtEnd.current ? choices.at(-1) : choices[0]) ?? triggers.current[openMenu])?.focus();
  }, [openMenu]);

  useEffect(() => { onOpenChange?.(visible); }, [visible, onOpenChange]);

  useEffect(() => () => onOpenChange?.(false), [onOpenChange]);

  useEffect(() => { if (disabled) setOpenMenu(undefined); }, [disabled]);

  useEffect(() => {

    /** Dismiss the popup when pointer or focus activity leaves the menu header. */
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !header.current?.contains(event.target)) setOpenMenu(undefined);
    };

    /** Dismiss the popup when the application window loses focus. */
    const blur = (): void => setOpenMenu(undefined);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    window.addEventListener("blur", blur);

    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", blur);
    };
  }, []);

  useEffect(() => {

    /** Handle menu accelerators without intercepting composition or Control/Meta shortcuts. */
    const accelerator = (event: globalThis.KeyboardEvent): void => {
      if (disabled || shortcutsOpen || extraOpened || event.isComposing || event.ctrlKey || event.metaKey) return;
      const index = event.altKey && !event.shiftKey ? menus.findIndex(({ label }) => label[0]!.toLowerCase() === event.key.toLowerCase()) : -1;
      if (index >= 0) { event.preventDefault(); open(index); }
      else if (event.key === "F10" && !event.shiftKey && !event.altKey) {
        event.preventDefault(); rememberFocus(); close(); triggers.current[focusedMenu]?.focus();
      }
    };
    window.addEventListener("keydown", accelerator);

    return () => window.removeEventListener("keydown", accelerator);
  });

  /** Wrap a menu index by the requested offset across the menu list. */
  const move = (index: number, offset: number): number => (index + offset + menus.length) % menus.length;

  /** Move the menubar focus, switching the popup as well when a menu is already open. */
  const focusMenu = (index: number): void => {
    setFocusedMenu(index);
    if (openMenu !== undefined) open(index); else triggers.current[index]?.focus();
  };

  /** Implement directional menu entry and Escape focus restoration from a menubar trigger. */
  const triggerKey = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      focusMenu(move(index, event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); open(index, event.key === "ArrowUp");
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusMenu(event.key === "Home" ? 0 : menus.length - 1);
    } else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      if (openMenu !== undefined) close(true); else previousFocus.current?.focus();
    }
  };

  /** Traverse enabled popup items, switch menus and return Tab/Escape navigation to the trigger. */
  const popupKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (openMenu === undefined) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const choices = items();
      const current = choices.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
      choices[next]?.focus();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault(); open(move(openMenu, event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close(true);
    } else if (event.key === "Tab") {
      // Return the tab sequence to the menubar's single tab stop before leaving it.
      close(true);
    }
  };

  return <div className="application-shell">
    <header ref={header} className="application-menu-bar">
      <nav role="menubar" aria-label="Application menu">
        {menus.map((menu, index) => <button key={menu.label} ref={(element) => { triggers.current[index] = element; }}
          id={`${id}-trigger-${index}`} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={openMenu === index}
          aria-controls={openMenu === index ? `${id}-popup` : undefined} tabIndex={focusedMenu === index ? 0 : -1} disabled={disabled}
          onFocus={() => setFocusedMenu(index)} onPointerDown={rememberFocus}
          onPointerEnter={() => { if (openMenu !== undefined && openMenu !== index) open(index); }}
          onKeyDown={(event) => triggerKey(event, index)}
          onClick={() => { if (openMenu === index) close(); else open(index); }}>{menu.label}</button>)}
      </nav>
      <WindowChromeSlot />
      {shown !== undefined && <div ref={popup} id={`${id}-popup`} role="menu" aria-label={shown.label}
        className={`application-menu-bar__popup${"className" in shown && shown.className !== undefined ? ` ${shown.className}` : ""}`} onKeyDown={popupKey}
        style={{ "--menu-left": `${triggers.current[openMenu!]?.offsetLeft ?? 8}px` } as CSSProperties}>
        {((items) => typeof items === "function" ? items(() => close(true)) : items.map(([key, label]) => <button key={key} type="button" role="menuitem" tabIndex={-1}
          disabled={disabled || (key !== "shortcuts" && actions[key] === undefined)}
          onClick={() => { close(true); if (key === "shortcuts") setShortcutsOpen(true); else actions[key]?.(); }}>{label}</button>))(shown.items)}
      </div>}
    </header>
    <div className="application-shell__content">{children}</div>
    {shortcutsOpen && <Suspense fallback={<p role="status">Loading shortcuts…</p>}>
      <ApplicationMenuHelp onClose={() => setShortcutsOpen(false)} />
    </Suspense>}
    {extra?.opened}
  </div>;
}
