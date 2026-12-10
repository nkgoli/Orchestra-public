/** Coordinate native window controls with observed host support and restoration of the system frame on failure. */

import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { WindowChromeAction, WindowChromePort, WindowChromeState } from "../shell/ports.js";
import "./window-chrome.css";

/** UI-106/157: render working controls before removing the host's fallback frame. */
export default function WindowChrome({ port, modal }: { readonly port: WindowChromePort; readonly modal: boolean }) {
  const [state, setState] = useState<WindowChromeState>();
  const [failure, setFailure] = useState<string>();
  const alive = useRef(false);
  const requestInFlight = useRef(false);

  useEffect(() => {
    alive.current = true;
    let generation = 0;

    /** Accept the latest native window observation and attempt frame restoration after the first nonmodal observation fails. */
    const observe = (): void => {
      const current = ++generation;
      void port.observe().then((value) => {
        if (alive.current && current === generation) setState(value);
      }).catch((error: unknown) => {
        if (alive.current && current === generation) setFailure(failureLabel(error));
        // A renderer reload may have lost controls after the previous frame was removed.
        if (!modal && current === 1) void port.request("restore").catch(() => undefined);
      });
    };
    observe();
    window.addEventListener("resize", observe);
    window.addEventListener("focus", observe);

    return () => {
      alive.current = false;
      ++generation;
      window.removeEventListener("resize", observe);
      window.removeEventListener("focus", observe);
    };
  }, [modal, port]);

  useEffect(() => {
    if (modal || !state?.supported) return;
    let current = true;
    // This effect runs only after the buttons are committed to the document.
    void port.request("activate").then(() => port.observe()).then((value) => {
      if (current) setState(value);
    }).catch((error: unknown) => {
      if (current) setFailure(failureLabel(error));
      void port.request("restore").catch(() => undefined);
    });

    return () => { current = false; };
  }, [modal, port, state?.supported]);

  /** Serialize a human window action and refresh its observed state without exposing native error payloads. */
  const request = (action: WindowChromeAction): void => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setFailure(undefined);
    void port.request(action).then(() => port.observe()).then((value) => {
      if (alive.current) setState(value);
    }).catch((error: unknown) => { if (alive.current) setFailure(failureLabel(error)); })
      .finally(() => { requestInFlight.current = false; });
  };

  /** Start native dragging or toggle maximization only for a primary-button gesture directly on the drag surface. */
  const drag = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    event.preventDefault();
    request(event.detail === 2 ? "toggleMaximize" : "drag");
  };
  if (!state?.supported) return null;

  return <div className={`window-chrome${modal ? " window-chrome--modal" : ""}`}>
    <div className="window-chrome__drag" aria-hidden="true" onMouseDown={drag}>
      {state.development && <span className="window-chrome__development">Development</span>}
    </div>
    {failure && <span className="window-chrome__error" role="status" title={failure}>
      {failure}<button type="button" onClick={() => request("restore")}>Use system title bar</button>
    </span>}
    <div className="window-chrome__controls" role="group" aria-label="Window controls">
      <button type="button" aria-label="Minimize window" title="Minimize" onClick={() => request("minimize")}>
        <svg aria-hidden="true" viewBox="0 0 12 12"><path d="M1 6.5h10" /></svg>
      </button>
      <button type="button" aria-label={state.maximized ? "Restore window" : "Maximize window"}
        title={state.maximized ? "Restore" : "Maximize"} onClick={() => request("toggleMaximize")}>
        <svg aria-hidden="true" viewBox="0 0 12 12">{state.maximized
          ? <path d="M3.5 3.5v-2h7v7h-2m-7-5h7v7h-7z" /> : <path d="M1.5 1.5h9v9h-9z" />}</svg>
      </button>
      <button type="button" className="window-chrome__close" aria-label="Close window" title="Close window — background runs continue" onClick={() => request("close")}>
        <svg aria-hidden="true" viewBox="0 0 12 12"><path d="m1.5 1.5 9 9m0-9-9 9" /></svg>
      </button>
    </div>
  </div>;
}

/** Show a validated diagnostic ID when available, otherwise a fixed window-action failure label. */
function failureLabel(error: unknown): string {
  const id = typeof error === "object" && error !== null && "diagnosticId" in error ? error.diagnosticId : undefined;
  return typeof id === "string" && /^diagnostic-[0-9a-f-]{36}$/u.test(id)
    ? `Window action unavailable. Diagnostic ID: ${id}` : "Window action unavailable";
}
