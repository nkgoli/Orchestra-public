/** Own a single canvas clock. Project milestones and elapsed animation time are independent. */
import type { WorkFlow } from "../flow-steps.js";
import type { Painter } from "./brushes.js";

export type MotionState = "rest" | "active" | "tools";

const HEIGHT = 300;
const FRAME_MS = 1000 / 30;

/** Map the current step onto the route, reserving its last two spans for the build phases.
 * These are visual waypoints, never an estimate of time remaining. */
export function scenePosition(flow: Pick<WorkFlow, "current" | "code"> | undefined): number {
  if (!flow || flow.current === "mindmap") return 0;
  if (flow.current === "design") return 0.2;
  if (flow.current === "plan") return 0.4;
  const { state, phase } = flow.code;
  if (state === "done") return 1;
  const completed = phase && phase.of > 0 ? (phase.position - 1) / phase.of : 0;
  return 0.6 + 0.4 * Math.min(1, Math.max(0, completed));
}

/**
 * Paint in a 300-unit-high space with time in seconds. State changes keep the same
 * clock. A missing canvas context or drawing failure stops only this decoration.
 * Dispose when replacing the scene to release its observers and pending frame.
 */
export function startPlayback(
  canvas: HTMLCanvasElement,
  paint: Painter,
  initial: MotionState,
  initialPosition: number,
  onUnavailable?: () => void,
) {
  let ctx: CanvasRenderingContext2D;
  let reduced: MediaQueryList | undefined;
  let resize: ResizeObserver | undefined;
  let intersection: IntersectionObserver | undefined;
  let inView = typeof IntersectionObserver === "undefined";
  let width = 0, height = 0;
  let state = initial, time = 0;
  let position = initialPosition, from = position, target = position, changedAt = 0;
  let frame: number | undefined, previous: number | undefined;
  let disposed = false;

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    // The first frame back establishes a new baseline, excluding time spent paused.
    frame = previous = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    resize?.disconnect();
    intersection?.disconnect();
    reduced?.removeEventListener("change", refresh);
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("resize", measure);
  }

  function draw() {
    try {
      // Match the asset reviewer’s pixel budget on large, high-density screens.
      const scale = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(4_000_000 / (width * height)));
      const pixelsX = Math.max(1, Math.round(width * scale)), pixelsY = Math.max(1, Math.round(height * scale));
      if (canvas.width !== pixelsX) canvas.width = pixelsX;
      if (canvas.height !== pixelsY) canvas.height = pixelsY;
      const logicalWidth = HEIGHT * width / height;
      ctx.setTransform(pixelsX / logicalWidth, 0, 0, pixelsY / HEIGHT, 0, 0);
      ctx.clearRect(0, 0, logicalWidth, HEIGHT);
      ctx.save();
      try {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        // Animate only confirmed changes. Waiting and reduced motion show the new stop immediately.
        const u = state === "rest" || reduced?.matches ? 1 : Math.min(1, (time - changedAt) / 1.2);
        position = u === 1 ? target : from + (target - from) * u * u * (3 - 2 * u);
        if (u === 1) from = target;
        paint(ctx, logicalWidth, HEIGHT, time, state, position);
      }
      finally { ctx.restore(); }
    } catch {
      dispose();
      onUnavailable?.();
    }
  }

  function tick(now: number) {
    if (frame === undefined) return;
    // Allow for rounded browser timestamps at 60 Hz.
    if (previous === undefined || now - previous >= FRAME_MS - 0.5) {
      time += Math.min(1000, now - (previous ?? now)) / 1000 * (state === "tools" ? 1 : 0.78);
      previous = now;
      draw();
    }
    if (frame !== undefined) frame = requestAnimationFrame(tick);
  }

  function refresh() {
    if (disposed) return;
    if (!inView || document.hidden || width <= 0 || height <= 0) {
      stop();
    } else if (state === "rest" || reduced?.matches || typeof requestAnimationFrame === "undefined") {
      stop();
      draw();
    } else if (frame === undefined) {
      frame = requestAnimationFrame(tick);
    }
  }

  function measure() {
    ({ width, height } = canvas.getBoundingClientRect());
    refresh();
  }

  function setState(next: MotionState, nextPosition = target) {
    if (disposed || (next === state && nextPosition === target)) return;
    if (nextPosition !== target) {
      changedAt = time;
      from = position;
      target = nextPosition;
    }
    state = next;
    refresh();
  }

  try {
    const context = typeof CanvasRenderingContext2D !== "undefined" && canvas.getContext("2d");
    if (!context) {
      disposed = true;
      onUnavailable?.();
      return { setState, dispose };
    }
    ctx = context;
    reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    reduced?.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("resize", measure);
    if (typeof IntersectionObserver !== "undefined") {
      intersection = new IntersectionObserver(entries => {
        inView = entries.at(-1)?.isIntersecting ?? false;
        refresh();
      });
      intersection.observe(canvas);
    }
    if (typeof ResizeObserver !== "undefined") {
      resize = new ResizeObserver(measure);
      resize.observe(canvas);
    }
    measure();
  } catch {
    dispose();
    onUnavailable?.();
  }

  return { setState, dispose };
}
