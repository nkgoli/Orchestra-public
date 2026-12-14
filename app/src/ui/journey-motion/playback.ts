// One journey canvas owns its drawing scale and clock. The scene chooses what to draw at that time.
export type MotionState = "rest" | "active" | "tools";

const HEIGHT = 300;
const FRAME_MS = 1000 / 30;

/**
 * Paint in a 300-unit-high space with time in seconds. State changes keep the same
 * clock. A missing canvas context or drawing failure stops only this decoration.
 * Dispose when replacing the scene to release its observers and pending frame.
 */
export function startPlayback(
  canvas: HTMLCanvasElement,
  paint: (ctx: CanvasRenderingContext2D, width: number, height: number, time: number, state: MotionState) => void,
  initial: MotionState,
  onUnavailable?: () => void,
) {
  let ctx: CanvasRenderingContext2D;
  let reduced: MediaQueryList | undefined;
  let resize: ResizeObserver | undefined;
  let intersection: IntersectionObserver | undefined;
  let inView = typeof IntersectionObserver === "undefined";
  let width = 0, height = 0;
  let state = initial, time = 0;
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
        paint(ctx, logicalWidth, HEIGHT, time, state);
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

  function setState(next: MotionState) {
    if (next === state || disposed) return;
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
