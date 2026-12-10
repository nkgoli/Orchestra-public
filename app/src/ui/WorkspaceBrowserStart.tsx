/** Provide blank-tab and address-bar UI; only explicit submission creates a validated HTTPS destination, with no implicit search or network request. */
import { useId, useLayoutEffect, useRef, useState } from "react";
import { browserTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./workspace-browser-start.css";

/** UI-161: no page or network request until the human submits an HTTPS address. */
export function WorkspaceBrowserStart({ active, available, onOpen }: {
  readonly active: boolean;
  readonly available: boolean;
  readonly onOpen: (tab: WorkspaceTab) => void;
}) {
  return <section className="workspace-browser-start" hidden={!active} aria-label="New browser tab">
    <WorkspaceBrowserToolbar active={active} available={available} onOpen={onOpen} autoFocus />
    <div className="workspace-browser-start__empty">
      <FactoryIcon name="globe" size={32} />
      <h2>New browser tab</h2>
      <p>Open a website using the address bar above.</p>
      <small>{available ? "Isolated browser · Public HTTPS websites only" : "The embedded browser is available in the Orchestra desktop app."}</small>
    </div>
  </section>;
}

/** Shared top chrome for blank and loaded tabs. No search provider or implicit network request. */
export function WorkspaceBrowserToolbar({ active, available, onOpen, requestedAddress = "", autoFocus = false, onAction }: {
  readonly active: boolean;
  readonly available: boolean;
  readonly onOpen: (tab: WorkspaceTab) => void;
  readonly requestedAddress?: string;
  readonly autoFocus?: boolean;
  readonly onAction?: (action: "back" | "forward" | "reload") => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [address, setAddress] = useState(requestedAddress);
  const [failure, setFailure] = useState(false);

  useLayoutEffect(() => { if (active && autoFocus) input.current?.focus(); }, [active, autoFocus]);

  useLayoutEffect(() => { setAddress(requestedAddress); }, [requestedAddress]);
  return <div className="workspace-browser-toolbar">
    <nav aria-label="Browser controls">
      <button type="button" aria-label="Back" disabled={!active || !available || onAction === undefined} onClick={() => onAction?.("back")}>&larr;</button>
      <button type="button" aria-label="Forward" disabled={!active || !available || onAction === undefined} onClick={() => onAction?.("forward")}>&rarr;</button>
      <button type="button" aria-label="Refresh" disabled={!active || !available || onAction === undefined} onClick={() => onAction?.("reload")}>&#8635;</button>
      <form onSubmit={(event) => {
      event.preventDefault();
      if (!active || !available) return;
      try {
        const value = address.trim();
        const target = browserTab(/^[a-z][a-z0-9+.-]*:/iu.test(value) ? value : `https://${value}`);
        if (target.kind !== "browser" || target.url === undefined) return;
        setFailure(false); setAddress(target.url); onOpen(target);
      } catch { setFailure(true); }
    }}>
      <input id={inputId} ref={input} value={address} type="text" inputMode="url" aria-label="Website address"
        title="Requested website address. Page redirects and browser history may differ."
        placeholder="Enter a website address" autoComplete="off" spellCheck={false} aria-invalid={failure}
        aria-describedby={failure ? `${inputId}-error` : undefined}
        onChange={(event) => { setAddress(event.target.value); setFailure(false); }} />
      <button type="submit" aria-label="Open website" title="Open website" disabled={!active || !available || address.trim().length === 0}>&#8599;</button>
      </form>
    </nav>
    {failure && <p id={`${inputId}-error`} role="alert">Enter a valid HTTPS address without a username or password.</p>}
  </div>;
}
