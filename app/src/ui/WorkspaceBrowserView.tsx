/** Serialize native browser operations for one mounted tab identity. Visibility, disposal and explicit retry wait for pending commands to settle; a stalled command is not treated as a failed command. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { BrowserTabWebviewPort, DeliveryPreviewWebviewBounds } from "../shell/ports.js";
import { WorkspaceBrowserToolbar } from "./WorkspaceBrowserStart.js";

/** Bind a requested URL and visibility to the host browser capability for this tab. */
export interface WorkspaceBrowserViewProps {
  readonly tabId: string;
  readonly url: string;
  readonly active: boolean;
  readonly browser?: BrowserTabWebviewPort;
}

type BrowserAction = "back" | "forward" | "reload";
type BrowserOperation = BrowserAction | "open" | "layout" | "navigate";
type BrowserIdentity = Pick<WorkspaceBrowserViewProps, "tabId" | "url" | "browser">;
/** Expose command availability and operation feedback for one exact identity; opened does not assert that the website has loaded. */
interface BrowserViewState {
  readonly identity: BrowserIdentity;
  readonly opened: boolean;
  readonly busy: boolean;
  readonly available: boolean;
  readonly requestedAddress?: string;
  readonly stalled?: boolean;
  readonly failure?: BrowserOperation;
}
/** Address actions to the current mount while retaining its native-operation queue and visibility state. */
interface BrowserController {
  readonly identity: BrowserIdentity;
  setActive(active: boolean): void;
  action(action: BrowserAction): void;
  navigate(url: string): void;
  retry(): void;
}

/** UI-161: presentation-only browsing; successful native commands do not prove page readiness. */
export function WorkspaceBrowserView({ tabId, url, active, browser }: WorkspaceBrowserViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const instanceId = useId();
  const generation = useRef(0);
  const identity = useMemo(() => ({ tabId, url, browser }), [tabId, url, browser]);
  const controller = useRef<BrowserController | undefined>(undefined);
  const [state, setState] = useState<BrowserViewState>(() => ({ identity, opened: false, busy: false, available: false }));

  useEffect(() => {
    if (browser === undefined) return;
    // Never let an obsolete mount's delayed close address its replacement, including StrictMode replay.
    const nativeTabId = JSON.stringify([tabId, instanceId, ++generation.current]);
    let activeNow = false;
    let disposed = false;
    let opened = false;
    let busy = false;
    let visible = false;
    let closeAttempted = false;
    let hideFailed = false;
    let forceLayout = false;
    let failure: BrowserOperation | undefined;
    let queuedAction: BrowserAction | undefined;
    let queuedAddress: string | undefined;
    let requestedAddress = url;
    let lastBounds: DeliveryPreviewWebviewBounds | undefined;
    let frame: number | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;

    /** Publish the current operation state until this mount is disposed, including while its tab is hidden. */
    const report = () => {
      if (!disposed) setState({ identity, opened, busy, available: opened && visible && !busy && failure === undefined, failure, stalled, requestedAddress });
    };

    /** Admit a finite, nonempty DOM rectangle for positioning the native child surface. */
    const measure = (): DeliveryPreviewWebviewBounds | undefined => {
      const rect = host.current?.getBoundingClientRect();
      if (rect === undefined || ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) ||
          rect.width < 1 || rect.height < 1) return undefined;
      return { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height };
    };

    /** Run one native command and show a stall warning after 30 seconds without releasing the busy guard or starting a duplicate. */
    const run = (operation: BrowserOperation, command: () => Promise<void>, succeeded: () => void, failed?: () => void) => {
      busy = true;
      stalled = false;
      deadline = setTimeout(() => {
        deadline = undefined;
        stalled = true;
        report();
      }, 30_000);
      report();
      void Promise.resolve().then(command).then(succeeded, () => {
        failure = operation;
        failed?.();
      }).finally(() => {
        if (deadline !== undefined) clearTimeout(deadline);
        deadline = undefined;
        stalled = false;
        busy = false;
        report();
        reconcile();
      });
    };

    /** Prioritize disposal and hiding, then opening, queued navigation and geometry updates; never overlap native commands. */
    const reconcile = () => {
      if (busy) return;
      if (disposed) {
        if (opened && !closeAttempted) {
          closeAttempted = true;
          // No UI remains to report cleanup failure. This exact obsolete native ID is never reused.
          void Promise.resolve().then(() => browser.close(nativeTabId)).catch(() => undefined);
        }
        return;
      }
      const bounds = activeNow && failure === undefined ? measure() : undefined;
      if (bounds === undefined) {
        if (opened && visible && !hideFailed) {

          run("layout", () => browser.layout({
            tabId: nativeTabId, bounds: { x: 0, y: 0, width: 1, height: 1 }, visible: false,
          }), () => { visible = false; }, () => { hideFailed = true; });
        }
        return;
      }
      if (!opened) {

        run("open", () => browser.open({ tabId: nativeTabId, url, bounds }), () => {
          opened = true;
          visible = true;
          lastBounds = bounds;
          forceLayout = false;
        });
        return;
      }
      if (queuedAction !== undefined) {
        const action = queuedAction;
        queuedAction = undefined;

        run(action, () => browser[action](nativeTabId), () => undefined);
        return;
      }
      if (queuedAddress !== undefined) {
        const destination = queuedAddress;
        queuedAddress = undefined;

        run("navigate", () => browser.navigate(nativeTabId, destination), () => undefined);
        return;
      }
      if (forceLayout || !visible || !sameBounds(lastBounds, bounds)) {
        forceLayout = false;

        run("layout", () => browser.layout({ tabId: nativeTabId, bounds, visible: true }), () => {
          visible = true;
          lastBounds = bounds;
        });
      }
    };
    const current: BrowserController = {
      identity,

      /** Reconcile visibility against the current layout without creating another browser session. */
      setActive(value) { activeNow = value; reconcile(); },

      /** Queue a history or reload action only for an active, opened and idle surface. */
      action(value) {
        if (!activeNow || !opened || busy || failure !== undefined) return;
        queuedAction = value;
        reconcile();
      },

      /** Retain the explicitly requested address separately from redirects or native history, then queue its navigation. */
      navigate(value) {
        if (!activeNow || !opened || busy || failure !== undefined) return;
        requestedAddress = value;
        queuedAddress = value;
        reconcile();
      },

      /** Replay a settled failed action on explicit retry, or force layout/open reconciliation; pending operations remain fenced. */
      retry() {
        if (busy || disposed) return;
        if (failure === "back" || failure === "forward" || failure === "reload") queuedAction = failure;
        if (failure === "navigate") queuedAddress = requestedAddress;
        failure = undefined;
        hideFailed = false;
        forceLayout = true;
        report();
        reconcile();
      },
    };
    controller.current = current;

    /** Coalesce resize and captured scroll notifications into one geometry reconciliation per frame. */
    const schedule = () => {
      if (disposed || frame !== undefined) return;
      frame = requestAnimationFrame(() => { frame = undefined; reconcile(); });
    };
    const resize = new ResizeObserver(schedule);
    if (host.current !== null) resize.observe(host.current);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    report();
    reconcile();

    return () => {
      disposed = true;
      if (controller.current === current) controller.current = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (deadline !== undefined) clearTimeout(deadline);
      deadline = undefined;
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      // An in-flight open/layout/action reconciles this disposal after it settles.
      reconcile();
    };
    // Activation changes do not create another session or another in-flight open.
  }, [identity, instanceId]);

  useEffect(() => {
    if (controller.current?.identity === identity) controller.current.setActive(active);
  }, [active, identity]);

  const current = state.identity === identity ? state : undefined;
  const unavailable = browser === undefined;
  const failed = unavailable || current?.failure !== undefined;

  /** Forward toolbar intent only if its controller still belongs to the rendered identity. */
  const action = (value: BrowserAction) => {
    if (controller.current?.identity === identity) controller.current.action(value);
  };
  const requestedAddress = current?.requestedAddress ?? url;

  return (
    <section className="workspace-browser" hidden={!active}>
      <WorkspaceBrowserToolbar key={`${tabId}:${url}`} active={active} available={current?.available ?? false}
        requestedAddress={requestedAddress} onAction={action} onOpen={(tab) => {
          if (tab.kind === "browser" && tab.url !== undefined && controller.current?.identity === identity) controller.current.navigate(tab.url);
        }} />
      <div ref={host} className="workspace-browser__host" aria-label={`Browser requested address: ${requestedAddress}`}>
        {current?.stalled ? (
          <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
            <strong>Browser is not responding</strong>
            <p>The desktop has not finished this browser operation. You can switch or close this tab. If it stays unresponsive, restart Orchestra.</p>
            <p>No retry is started while the original operation is still pending.</p>
          </div>
        ) : failed ? (
          <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
            <strong>{unavailable ? "Browser unavailable" : "Browser operation failed"}</strong>
            <p>{unavailable ? "This host does not provide an isolated browser surface." : "The isolated browser could not complete the requested operation."}</p>
            {!unavailable && <button type="button" disabled={current?.busy} onClick={() => controller.current?.retry()}>Retry</button>}
          </div>
        ) : !current?.opened ? (
          <div className="workspace-tabs__state" role="status">
            {current?.busy ? "Opening isolated browser…" : "Waiting for browser area…"}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Compare all geometry coordinates to avoid redundant native layout commands. */
function sameBounds(left: DeliveryPreviewWebviewBounds | undefined, right: DeliveryPreviewWebviewBounds): boolean {
  return left !== undefined && left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}
