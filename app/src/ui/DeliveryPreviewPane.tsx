/** Observe the service Preview lifecycle and dock its separate native surface. Probe the rendered document independently of server readiness and attempt one bounded navigation-stall recovery. */
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import type {
  DeliveryPreviewClientPort,
  DeliveryPreviewProjection,
} from "../core/delivery-preview.js";
import type {
  DeliveryPreviewWebviewBounds,
  DeliveryPreviewWebviewPort,
  DiagnosticsPort,
} from "../shell/ports.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { PointPicker } from "./PointPicker.js";
import { PreviewInViewContext } from "./point-context.js";
import { pointedElementLabel, previewFocus, type PointableElement, type PreviewSnapshot } from "../core/pointing.js";

/** ADR-498: a WebView document path the snapshot route accepts; another is left out and the Preview's first page is drawn. */
const SNAPSHOT_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u;

/** Service observation/control and native WebView capabilities for one project, with content-free diagnostic reporting. */
export interface DeliveryPreviewPaneProps {
  readonly projectId: string;
  readonly client: DeliveryPreviewClientPort;
  readonly webview: DeliveryPreviewWebviewPort;
  readonly diagnostics?: DiagnosticsPort;
  /** True while a DOM dialog is open elsewhere in the shell. The child WebView is a
      separate native surface (ADR-074 §4) that paints above the DOM regardless of
      z-index, so it must be laid out non-visible rather than covered by a backdrop. */
  readonly obscured?: boolean;
  readonly onOpenEvidence: (coordinate: string) => void;
}

/**
 * Dock for ADR-074's separate child WebView2.
 *
 * The div is only a measured hole in the privileged renderer. Generated DOM is
 * hosted by the native child WebView and cannot reach this React tree.
 */
export function DeliveryPreviewPane({
  projectId,
  client,
  webview,
  diagnostics,
  obscured = false,
}: DeliveryPreviewPaneProps) {
  const [projection, setProjection] =
    useState<DeliveryPreviewProjection>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [failure, setFailure] = useState<string>();
  const host = useRef<HTMLDivElement>(null);
  const previewState = projection?.state;
  const previewGeneration = projection?.sessionGeneration;
  const previewUrl = projection?.url;
  // ADR-498: Point draws the running page once and shows it with its elements; the native view gives way to it while it lasts.
  const reportInView = useContext(PreviewInViewContext);
  const [pointing, setPointing] = useState(false);
  const pointingRef = useRef(pointing);
  pointingRef.current = pointing;
  const relayout = useRef<(() => void) | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{ readonly url: string; readonly page: PreviewSnapshot } | null>();
  const [snapshotAttempt, setSnapshotAttempt] = useState(0);
  const [pointed, setPointed] = useState<{ readonly path: string; readonly element: PointableElement }>();
  const canPoint = client.snapshot !== undefined && reportInView !== undefined && previewState === "ready" && previewUrl !== undefined;

  /** Serialize explicit start/restart requests with a synchronous busy guard and display the returned service projection. */
  const start = useCallback(async (operation: "start" | "restart") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const next = await client[operation](projectId);
      setProjection(next);
    } catch {
      setFailure("The generated application preview could not be started.");
      void diagnostics?.record({
        code: "APP_DELIVERY_PREVIEW_FAILED",
        severity: "error",
        reasonCode: "DELIVERY_PREVIEW_REQUEST_FAILED",
      }).catch(() => undefined);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [client, diagnostics, projectId]);

  useEffect(() => {
    const abort = new AbortController();
    let timer: number | undefined;

    /** Poll service state after each settled read, suppressing updates and further polling once the effect is aborted. */
    const observe = async (): Promise<void> => {
      try {
        const observed = await client.observe(projectId, abort.signal);
        if (abort.signal.aborted) return;
        setProjection(observed);
        setFailure(undefined);
      } catch {
        if (!abort.signal.aborted) {
          setFailure("Preview status could not be loaded.");
        }
      }
      if (!abort.signal.aborted) {
        timer = window.setTimeout(() => void observe(), 1_000);
      }
    };
    void observe();

    return () => {
      abort.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [client, projectId]);

  useEffect(() => {
    const ready =
      !obscured &&
      previewState === "ready" &&
      previewGeneration !== undefined &&
      previewUrl !== undefined;
    if (!ready) {
      if (previewGeneration !== undefined) {
        void webview.layout({
          projectId,
          sessionGeneration: previewGeneration,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          visible: false,
        }).catch(() => undefined);
      }
      return;
    }

    let active = true;
    let frame: number | undefined;
    let layoutPending = false;

    /** Return the current visible host rectangle for positioning the separate native surface. */
    const measure = (): DeliveryPreviewWebviewBounds | undefined => {
      const rect = host.current?.getBoundingClientRect();
      if (
        rect === undefined ||
        rect.width < 1 ||
        rect.height < 1 ||
        rect.bottom <= 0 ||
        rect.right <= 0
      ) {
        return undefined;
      }
      return {
        x: Math.max(0, rect.left),
        y: Math.max(0, rect.top),
        width: rect.width,
        height: rect.height,
      };
    };

    /** Coalesce DOM geometry changes to a frame before sending generation-bound layout updates. */
    const layout = (): void => {
      if (!active || layoutPending) return;
      layoutPending = true;
      frame = requestAnimationFrame(() => {
        layoutPending = false;
        frame = undefined;
        const bounds = measure();
        if (bounds === undefined) return;
        void webview.layout({
          projectId,
          sessionGeneration: previewGeneration,
          bounds,
          visible: !pointingRef.current,
        }).catch(() => undefined);
      });
    };
    relayout.current = layout;
    const bounds = measure();
    if (bounds !== undefined) {
      const loadStartedAt = performance.now();

      /** Open the projected session URL and then probe the expected document path, optionally detecting repeated navigation timeouts. */
      const openAndWait = async (
        openBounds: DeliveryPreviewWebviewBounds,
        detectNavigationStall: boolean,
      ) => {
        await webview.open({
          projectId,
          sessionGeneration: previewGeneration,
          url: previewUrl,
          bounds: openBounds,
        });
        return waitForVisibleDocument(
          webview,
          projectId,
          previewGeneration,
          previewUrl,
          () => active,
          detectNavigationStall,
        );
      };

      void (async () => {
        let loaded = await openAndWait(bounds, true);
        if (!active) return;
        if (loaded.status === "stalled") {
          const recoveryStartedAt = performance.now();
          void diagnostics?.record({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED",
            severity: "warning",
            reasonCode: loaded.reasonCode,
            operationId: previewOperationId(projectId, previewGeneration),
          }).catch(() => undefined);
          await webview.close(projectId);
          if (!active) return;
          loaded = await openAndWait(measure() ?? bounds, false);
          if (!active) return;
          if (loaded.status === "ready") {
            void diagnostics?.record({
              code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED",
              severity: "info",
              operationId: previewOperationId(projectId, previewGeneration),
              durationMs: boundedRendererDuration(performance.now() - recoveryStartedAt),
            }).catch(() => undefined);
          }
        }
        if (loaded.status === "ready") {
          setFailure(undefined);
          void diagnostics?.record({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_READY",
            severity: "info",
            operationId: previewOperationId(projectId, previewGeneration),
            durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
          }).catch(() => undefined);
          return;
        }
        setFailure("The WebView2 preview did not load the generated application.");
        void diagnostics?.record({
          code: "APP_DELIVERY_PREVIEW_FAILED",
          severity: "error",
          reasonCode: loaded.reasonCode,
          operationId: previewOperationId(projectId, previewGeneration),
          durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
        }).catch(() => undefined);
      })().catch((error) => {
        if (active) {
          setFailure("The WebView2 preview surface could not be opened.");
          void diagnostics?.record({
            code: "APP_DELIVERY_PREVIEW_FAILED",
            severity: "error",
            reasonCode: readinessFailureCode(error),
            operationId: previewOperationId(projectId, previewGeneration),
            durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
          }).catch(() => undefined);
        }
      });
    }
    const resize = new ResizeObserver(layout);
    if (host.current !== null) resize.observe(host.current);
    const workspace = host.current?.closest<HTMLElement>(".factory-workspace");
    if (workspace !== null && workspace !== undefined) resize.observe(workspace);
    window.addEventListener("resize", layout);
    window.addEventListener("scroll", layout, true);

    return () => {
      active = false;
      layoutPending = false;
      relayout.current = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener("resize", layout);
      window.removeEventListener("scroll", layout, true);
      void webview.close(projectId).catch(() => undefined);
    };
  }, [diagnostics, obscured, previewGeneration, previewState, previewUrl, projectId, webview]);

  // ADR-498: Point hides the native view and shows the picture; turning it off lays the live view out again where it was.
  useEffect(() => {
    if (pointing && previewGeneration !== undefined) {
      void webview.layout({ projectId, sessionGeneration: previewGeneration, bounds: { x: 0, y: 0, width: 1, height: 1 }, visible: false })
        .catch(() => undefined);
    }
    relayout.current?.();
  }, [pointing, previewGeneration, projectId, webview]);
  useEffect(() => {
    if (!canPoint) setPointing(false);
  }, [canPoint]);
  // A new Preview session lets the pointed element go: its page may have changed.
  useEffect(() => {
    setPointed(undefined);
  }, [projectId, previewGeneration]);
  // The running page drawn at the pane's size, at the path the WebView shows, while Point is on.
  useEffect(() => {
    const snapshotOf = client.snapshot?.bind(client);
    if (!pointing || snapshotOf === undefined || previewGeneration === undefined) return;
    setSnapshot(undefined);
    const abort = new AbortController();
    let made: string | undefined;
    const size = (value: number | undefined, fallback: number) => Math.max(200, Math.min(4096, Math.round(value ?? fallback)));
    void (async () => {
      const rect = host.current?.getBoundingClientRect();
      let path: string | undefined;
      try {
        const shown = (await webview.probeReadiness({ projectId, sessionGeneration: previewGeneration })).path;
        path = typeof shown === "string" && SNAPSHOT_PATH.test(shown) ? shown : undefined;
      } catch {
        path = undefined;
      }
      const page = await snapshotOf(projectId, { width: size(rect?.width, 1024), height: size(rect?.height, 768), ...(path === undefined ? {} : { path }) },
        abort.signal);
      if (abort.signal.aborted) return;
      made = URL.createObjectURL(new Blob([Uint8Array.from(atob(page.image), (character) => character.charCodeAt(0))], { type: "image/png" }));
      setSnapshot({ url: made, page });
    })().catch(() => {
      if (!abort.signal.aborted) setSnapshot(null);
    });
    return () => {
      abort.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [pointing, client, projectId, previewGeneration, webview, snapshotAttempt]);
  // The pointed element names the next message to the Agent, until it is let go or the pane closes.
  useEffect(() => {
    if (reportInView === undefined) return;
    if (pointed === undefined) {
      reportInView(undefined);
      return;
    }
    const focus = previewFocus(pointed.path, pointed.element);
    reportInView({ key: `preview:${focus.path}:${focus.element.path}`, label: `Preview › ${focus.path} › ${pointedElementLabel(focus.element)}`,
      subject: "the part of the app", prepare: async () => ({ preview: focus }) });
  }, [pointed, reportInView]);
  useEffect(() => () => reportInView?.(undefined), [reportInView]);

  const state = projection?.state ?? "preparing";
  return (
    <section className="delivery-preview" aria-label="Generated application">
      <nav className="delivery-preview__browser-bar" aria-label="Preview controls">
        <button
          type="button"
          className="delivery-preview__reload"
          aria-label={busy ? "Reloading preview" : "Reload preview"}
          title={busy ? "Reloading preview" : "Reload preview"}
          disabled={busy}
          onClick={() => void start("restart")}
        >
          <FactoryIcon name="refresh" size={15} />
        </button>
        {canPoint && (
          <button type="button" className="delivery-preview__point" aria-pressed={pointing}
            title={pointing ? "Back to the live app; the part you pointed at stays named in the message box"
              : "Point at a part of the app, then say what to change in the message box"}
            onClick={() => setPointing((on) => !on)}>Point</button>
        )}
        <input
          type="text"
          aria-label="Preview address"
          readOnly
          value={previewAddress(projection, state)}
        />
      </nav>

      {failure !== undefined && (
        <div className="delivery-preview__failure" role="alert">
          <p>{failure}</p>
          <button type="button" onClick={() => void start("restart")}>
            Try again
          </button>
        </div>
      )}

      <div className="delivery-preview__stage">
        {projection?.state === "ready" ? (
          <div
            ref={host}
            className={`delivery-preview__webview-host${pointing ? " delivery-preview__webview-host--pointing" : ""}`}
            aria-label={pointing ? "The generated application, to point at" : "Live generated application preview"}
          >
            {pointing && (snapshot === undefined
              ? <p className="delivery-preview__point-state" role="status">Drawing the page to point at…</p>
              : snapshot === null
                ? <p className="delivery-preview__point-state" role="alert">Couldn’t draw the page to point at.{" "}
                  <button type="button" onClick={() => setSnapshotAttempt((value) => value + 1)}>Retry</button></p>
                : <PointPicker imageUrl={snapshot.url} width={snapshot.page.width} height={snapshot.page.height} elements={snapshot.page.elements}
                  title={snapshot.page.path} selected={pointed?.path === snapshot.page.path ? pointed.element.path : undefined}
                  onPick={(element) => setPointed(element === undefined ? undefined : { path: snapshot.page.path, element })}
                  onDone={() => setPointing(false)} />)}
          </div>
        ) : (
          <div className="delivery-preview__waiting" role="status">
            {/* Only a starting Preview spins; nothing built, stopped and failed each say so. */}
            {(state === "preparing" || state === "starting" || state === "probing") && <span aria-hidden="true" />}
            <strong>{state === "failed" ? "Preview couldn't start" : stateLabel(state)}</strong>
            <p>{STAGE_DETAIL[state]}</p>
          </div>
        )}
      </div>

      {projection?.diagnosticId !== undefined && (
        <p className="delivery-preview__diagnostic">
          Diagnostic ID: <code>{projection.diagnosticId}</code>
        </p>
      )}
    </section>
  );
}

/** Display the projected entry point or route rather than the session-capability URL. */
function previewAddress(
  projection: DeliveryPreviewProjection | undefined,
  state: DeliveryPreviewProjection["state"],
): string {
  // The loopback URL contains a session capability. Browser chrome presents only
  // the descriptor's safe, server-projected entry point or route.
  if (projection?.descriptor === undefined) return stateLabel(state);
  return projection.descriptor.kind === "staticWeb"
    ? projection.descriptor.entryPoint
    : projection.descriptor.initialRoute;
}

/** What each lifecycle state means for the person waiting on the Preview. */
const STAGE_DETAIL: Readonly<Record<DeliveryPreviewProjection["state"], string>> = {
  absent: "When the Agent delivers something you can run, it opens here.",
  preparing: "Orchestra shows the app as soon as its server answers.",
  starting: "Orchestra shows the app as soon as its server answers.",
  probing: "Orchestra shows the app as soon as its server answers.",
  ready: "",
  stopped: "The preview server has stopped. Reload to start it again.",
  failed: "Reload to try again, or ask the Agent to check how the app starts.",
};

/** Translate the service lifecycle into display wording without inferring readiness from native command completion. */
function stateLabel(state: DeliveryPreviewProjection["state"]): string {
  switch (state) {
    case "absent":
      return "Nothing to preview yet";
    case "preparing":
      return "Preparing preview";
    case "starting":
      return "Starting server";
    case "probing":
      return "Checking readiness";
    case "ready":
      return "Live";
    case "stopped":
      return "Stopped";
    case "failed":
      return "Needs attention";
  }
}

/** Extract a bounded Preview reason code or map deserialization failures to a fixed code; raw error candidates are not emitted. */
export function readinessFailureCode(error: unknown): string {
  const candidates = previewErrorCandidates(error);
  for (const candidate of candidates) {
    const match = candidate.match(/DELIVERY_PREVIEW_[A-Z0-9_]{2,80}/u);
    if (match !== null) return match[0];
  }
  if (candidates.some((candidate) =>
    /invalid args|invalid type|missing field|unknown field|deserialize/iu.test(candidate)
  )) {
    return "DELIVERY_PREVIEW_READINESS_REQUEST_INVALID";
  }
  return "DELIVERY_PREVIEW_READINESS_FAILED";
}

/** Walk supported nested error fields with cycle protection and bounded text/count limits for local classification. */
function previewErrorCandidates(error: unknown): readonly string[] {
  const result: string[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0 && result.length < 12) {
    const value = pending.shift();
    if (value === undefined || value === null || seen.has(value)) continue;
    seen.add(value);
    if (typeof value === "string") {
      result.push(value.slice(0, 1_024));
      continue;
    }
    if (value instanceof Error) {
      result.push(value.message.slice(0, 1_024));
      if ("cause" in value) pending.push(value.cause);
      continue;
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const key of ["code", "reasonCode", "message", "error", "cause"] as const) {
        if (key in record) pending.push(record[key]);
      }
    }
  }
  return result;
}

/** Bound readiness probing to 24 attempts and detect three consecutive probe timeouts only on the initial recovery-eligible pass. */
async function waitForVisibleDocument(
  webview: DeliveryPreviewWebviewPort,
  projectId: string,
  sessionGeneration: number,
  url: string,
  active: () => boolean,
  detectNavigationStall: boolean,
): Promise<
  | { readonly status: "ready" }
  | { readonly status: "stalled"; readonly reasonCode: string }
  | { readonly status: "failed"; readonly reasonCode: string }
> {
  const expectedPath = new URL(url).pathname;
  let reasonCode = "DELIVERY_PREVIEW_WEBVIEW_DOCUMENT_UNAVAILABLE";
  let consecutiveProbeTimeouts = 0;
  for (let attempt = 0; attempt < 24 && active(); attempt += 1) {
    try {
      const readiness = await webview.probeReadiness({
        projectId,
        sessionGeneration,
      });
      if (documentMatches(readiness, expectedPath)) {
        return { status: "ready" };
      }
      consecutiveProbeTimeouts = 0;
      reasonCode = "DELIVERY_PREVIEW_WEBVIEW_DOCUMENT_MISMATCH";
    } catch (error) {
      reasonCode = readinessFailureCode(error);
      consecutiveProbeTimeouts = reasonCode === "DELIVERY_PREVIEW_READINESS_TIMEOUT"
        ? consecutiveProbeTimeouts + 1
        : 0;
      if (detectNavigationStall && consecutiveProbeTimeouts >= 3) {
        return {
          status: "stalled",
          reasonCode: "DELIVERY_PREVIEW_WEBVIEW_NAVIGATION_STALLED",
        };
      }
      // WebView2 creation and its first navigation are asynchronous. The final
      // bounded failure below is the observable outcome, not any one probe.
    }
    await new Promise((resolve) => window.setTimeout(resolve, 250));
  }
  return { status: "failed", reasonCode };
}

/** Build a length- and character-bounded diagnostic coordinate from project identity and session generation. */
function previewOperationId(projectId: string, sessionGeneration: number): string {
  const safeProjectId = projectId.replace(/[^A-Za-z0-9:._-]/gu, "_").slice(0, 80);
  return `preview:${safeProjectId}:${sessionGeneration}`.slice(0, 128);
}

/** Clamp elapsed renderer timing to a finite nonnegative diagnostic duration of at most ten minutes. */
function boundedRendererDuration(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(Math.round(value), 10 * 60_000)) : 0;
}

/** Require a complete document at the expected path with nonempty body content before reporting visible readiness. */
function documentMatches(
  readiness: Awaited<ReturnType<DeliveryPreviewWebviewPort["probeReadiness"]>>,
  expectedPath: string,
): boolean {
  return (
    readiness.readyState === "complete" &&
    readiness.path === expectedPath &&
    readiness.bodyChildElementCount > 0
  );
}
