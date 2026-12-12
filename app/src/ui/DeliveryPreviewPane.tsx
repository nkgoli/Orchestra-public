/** Observe the service Preview lifecycle and dock its separate native surface. Probe the rendered document independently of server readiness and attempt one bounded navigation-stall recovery. */
import {
  lazy,
  Suspense,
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

const PreviewReview = lazy(() => import("./PreviewReview.js"));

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
  // A successful service poll says nothing about whether the native document rendered.
  const [serviceFailure, setServiceFailure] = useState<string>();
  const [surfaceFailure, setSurfaceFailure] = useState<string>();
  const failure = serviceFailure ?? surfaceFailure;
  const host = useRef<HTMLDivElement>(null);
  const previewState = projection?.state;
  const previewGeneration = projection?.sessionGeneration;
  const previewUrl = projection?.url;
  // ADR-498: Point draws the running page once and shows it with its elements; the native view gives way to it while it lasts.
  const reportInView = useContext(PreviewInViewContext);
  const [pointing, setPointing] = useState(false);
  // Capture while the native surface is still visible. Never re-navigate to approximate its state.
  const [review, setReview] = useState<{ frame?: Blob; at: number; revision?: string }>();
  const [capturing, setCapturing] = useState(false);
  const captureRequest = useRef<symbol | undefined>(undefined);
  const hideSurface = pointing || review !== undefined;
  const hidden = hideSurface || obscured;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  useEffect(() => {
    setCapturing(false);
    setReview(undefined);
    return () => { captureRequest.current = undefined; };
  }, [projectId, previewGeneration, previewState, previewUrl]);
  const capture = async () => {
    if (previewGeneration === undefined || obscured || captureRequest.current || busy || hideSurface) return;
    const request = Symbol();
    captureRequest.current = request;
    setCapturing(true);
    let frame: Blob | undefined;
    try {
      const bytes = await webview.capture?.({ projectId, sessionGeneration: previewGeneration });
      if (bytes?.byteLength) frame = new Blob([bytes], { type: "image/png" });
    } catch {
      // Keep a manual screenshot option even if this platform cannot capture its child.
    }
    if (captureRequest.current !== request) return;
    captureRequest.current = undefined;
    setCapturing(false);
    setPointed(undefined);
    setReview({ ...(frame && { frame }), at: Date.now(), revision: projection?.descriptor?.outputRevision });
  };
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
    setServiceFailure(undefined);
    try {
      const next = await client[operation](projectId);
      setProjection(next);
    } catch {
      setServiceFailure("The generated application preview could not be started.");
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
        setServiceFailure(undefined);
      } catch {
        if (!abort.signal.aborted) {
          setServiceFailure("Preview status could not be loaded.");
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
    setSurfaceFailure(undefined);
    const ready =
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

    // Opening the WebView navigates. Dialogs and local reviews must only change visibility,
    // or an open form (and its original state before annotation) is lost.
    let opened = false;
    let checking = false;
    let settled = false;
    let recoveryStartedAt: number | undefined;
    const loadStartedAt = performance.now();
    const check = async (bounds: DeliveryPreviewWebviewBounds): Promise<void> => {
      if (!active || hiddenRef.current) return;
      if (!opened) {
        await webview.open({ projectId, sessionGeneration: previewGeneration, url: previewUrl, bounds });
        if (!active) return;
        opened = true;
        if (hiddenRef.current) {
          // An overlay can appear while the asynchronous native child is being created.
          await webview.layout({ projectId, sessionGeneration: previewGeneration, bounds, visible: false });
          return;
        }
      }
      const loaded = await waitForVisibleDocument(webview, projectId, previewGeneration, previewUrl,
        () => active && !hiddenRef.current, recoveryStartedAt === undefined);
      if (!active || hiddenRef.current) return;
      if (loaded.status === "stalled") {
        recoveryStartedAt = performance.now();
        void diagnostics?.record({
          code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED",
          severity: "warning",
          reasonCode: loaded.reasonCode,
          operationId: previewOperationId(projectId, previewGeneration),
        }).catch(() => undefined);
        await webview.close(projectId);
        opened = false;
        return check(measure() ?? bounds);
      }
      settled = true;
      if (loaded.status === "ready") {
        if (recoveryStartedAt !== undefined) {
          void diagnostics?.record({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED",
            severity: "info",
            operationId: previewOperationId(projectId, previewGeneration),
            durationMs: boundedRendererDuration(performance.now() - recoveryStartedAt),
          }).catch(() => undefined);
        }
        void diagnostics?.record({
          code: "APP_DELIVERY_PREVIEW_WEBVIEW_READY",
          severity: "info",
          operationId: previewOperationId(projectId, previewGeneration),
          durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
        }).catch(() => undefined);
        return;
      }
      setSurfaceFailure("The WebView2 preview did not load the generated application.");
      void diagnostics?.record({
        code: "APP_DELIVERY_PREVIEW_FAILED",
        severity: "error",
        reasonCode: loaded.reasonCode,
        operationId: previewOperationId(projectId, previewGeneration),
        durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
      }).catch(() => undefined);
    };
    const ensureReady = (bounds: DeliveryPreviewWebviewBounds): void => {
      if (checking || settled || hiddenRef.current) return;
      checking = true;
      void check(bounds).catch((error) => {
        if (!active) return;
        settled = true;
        setSurfaceFailure("The WebView2 preview surface could not be opened.");
        void diagnostics?.record({
          code: "APP_DELIVERY_PREVIEW_FAILED",
          severity: "error",
          reasonCode: readinessFailureCode(error),
          operationId: previewOperationId(projectId, previewGeneration),
          durationMs: boundedRendererDuration(performance.now() - loadStartedAt),
        }).catch(() => undefined);
      }).finally(() => {
        checking = false;
        if (active && !settled && !hiddenRef.current) layout();
      });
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
        ensureReady(bounds);
        if (!opened) return;
        void webview.layout({
          projectId,
          sessionGeneration: previewGeneration,
          bounds,
          visible: !hiddenRef.current,
        }).catch(() => undefined);
      });
    };
    relayout.current = layout;
    const bounds = measure();
    if (bounds) ensureReady(bounds);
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
  }, [diagnostics, previewGeneration, previewState, previewUrl, projectId, webview]);

  // ADR-498: Point hides the native view and shows the picture; turning it off lays the live view out again where it was.
  useEffect(() => {
    if (hidden && previewGeneration !== undefined) {
      void webview.layout({ projectId, sessionGeneration: previewGeneration, bounds: { x: 0, y: 0, width: 1, height: 1 }, visible: false })
        .catch(() => undefined);
    }
    relayout.current?.();
  }, [hidden, previewGeneration, projectId, webview]);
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
          disabled={busy || capturing || review !== undefined}
          onClick={() => void start("restart")}
        >
          <FactoryIcon name="refresh" size={15} />
        </button>
        {canPoint && review === undefined && (
          <button type="button" className="delivery-preview__point" disabled={capturing} aria-pressed={pointing}
            title={pointing ? "Back to the live app; the part you pointed at stays named in the message box"
              : "Point at an element in a fresh page render. To mark the exact visible state, use Annotate."}
            onClick={() => setPointing((on) => !on)}>Point</button>
        )}
        {state === "ready" && !pointing && (
          <button type="button" className="delivery-preview__review"
            disabled={busy || capturing || obscured}
            title={review ? "Close the review and discard its local image" : "Capture the visible Preview to mark it up or compare with a saved design"}
            onClick={() => review ? setReview(undefined) : void capture()}>
            {capturing ? "Capturing…" : review ? "Back to live" : "Annotate"}
          </button>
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
          <button type="button" disabled={busy || capturing || review !== undefined || obscured} onClick={() => void start("restart")}>
            Try again
          </button>
        </div>
      )}

      <div className="delivery-preview__stage">
        {projection?.state === "ready" ? (
          <div
            ref={host}
            className={`delivery-preview__webview-host${hideSurface ? " delivery-preview__webview-host--pointing" : ""}`}
            aria-label={review ? "Preview review" : pointing ? "The generated application, to point at" : "Live generated application preview"}
          >
            {review && (
              <Suspense fallback={<p role="status">Opening local review…</p>}>
                <PreviewReview frame={review.frame} at={review.at} revision={review.revision} />
              </Suspense>
            )}
            {pointing && <p className="delivery-preview__fresh">Fresh page render · Use Annotate to capture the live view.</p>}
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

/** The native WebView restricts navigation to the validated origin and slash-terminated Preview capability. */
function documentMatches(
  readiness: Awaited<ReturnType<DeliveryPreviewWebviewPort["probeReadiness"]>>,
  expectedPath: string,
): boolean {
  return (
    readiness.readyState === "complete" &&
    (readiness.path === expectedPath || (expectedPath.endsWith("/") && readiness.path.startsWith(expectedPath))) &&
    readiness.bodyChildElementCount > 0
  );
}
