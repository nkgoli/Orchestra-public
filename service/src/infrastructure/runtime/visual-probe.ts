/** Browser-side measurement recipe for a single authorized bundled Playwright evaluation. */
interface MotionTarget {
  readonly motion: string;
  readonly motionRegion?: readonly [number, number, number, number];
}

interface ProbeOptions {
  readonly selectors?: string[];
  readonly baseline?: { readonly width: number; readonly height: number; readonly boxes: readonly (number[] | null)[] };
  readonly expected?: string | readonly string[];
  readonly waitForMs?: number;
  readonly motion?: string;
  readonly motionRegion?: MotionTarget["motionRegion"];
  readonly motions?: readonly MotionTarget[];
}

/** Expand only the page-level shortcut. Parse literals as JSON, never run caller code in the service. */
export function expandBrowserProbe(source: string): string {
  if (!/^\s*(?:async\s*)?\(\s*\)\s*=>\s*orchestraCheck\s*\(/u.test(source)) return source;
  const invalid = () => { throw new Error("BROWSER_PROBE_INVALID"); };
  if (source.length > 65_536) return invalid();
  const literal = source.slice(source.indexOf("(", source.indexOf("orchestraCheck")) + 1).trim().replace(/;\s*$/u, "").trim();
  if (!literal.endsWith(")")) return invalid();
  let options: unknown;
  try { options = JSON.parse(literal.slice(0, -1)); } catch { return invalid(); }
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const selector = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 512;
  const list = (value: unknown) => Array.isArray(value) && value.length <= 20 && value.every(selector);
  const region = (value: unknown) => value === undefined || Array.isArray(value) && value.length === 4 &&
    value.every((v, index) => Number.isSafeInteger(v) && v >= (index < 2 ? 0 : 1));
  if (!record(options) || Object.keys(options).some(k =>
    !["selectors", "baseline", "expected", "waitForMs", "motion", "motionRegion", "motions"].includes(k))) return invalid();
  const { selectors, baseline, expected, waitForMs, motion, motionRegion, motions } = options;
  if (selectors !== undefined && !list(selectors) ||
      expected !== undefined && !selector(expected) && !list(expected) ||
      // The optional wait is one shared budget for the whole expected state. Bound
      // untrusted input so a long script cannot occupy the browser until its transport deadline.
      waitForMs !== undefined && (typeof waitForMs !== "number" || !Number.isSafeInteger(waitForMs) ||
        waitForMs < 0 || waitForMs > 5000 || !(typeof expected === "string" || Array.isArray(expected) && expected.length)) ||
      motion !== undefined && !selector(motion) || motionRegion !== undefined && (motion === undefined || !region(motionRegion)) ||
      motions !== undefined && (motion !== undefined || !Array.isArray(motions) || motions.length < 1 || motions.length > 8 ||
        !motions.every(target => record(target) && Object.keys(target).every(k => k === "motion" || k === "motionRegion") &&
          selector(target.motion) && region(target.motionRegion)))) return invalid();
  if (baseline !== undefined) {
    if (!record(baseline) || !Number.isSafeInteger(baseline.width) || !Number.isSafeInteger(baseline.height) ||
        !Array.isArray(baseline.boxes) || baseline.boxes.length > 20 ||
        !baseline.boxes.every(box => box === null || Array.isArray(box) && box.length === 4 && box.every(Number.isFinite))) return invalid();
    // A previous full result is also a valid baseline. Only coordinates belong in the next call.
    options.baseline = { width: baseline.width, height: baseline.height, boxes: baseline.boxes };
  }
  return "async () => (" + inspectBrowserView.toString() + ")(" + JSON.stringify(options) + ")";
}

/** Keep self-contained for Playwright browser_evaluate. Return geometry and indices only, no content or images. */
export async function inspectBrowserView({ selectors = [], baseline, expected, waitForMs = 0, motion, motionRegion, motions }: ProbeOptions = {}) {
  const issues: string[] = [];
  const box = (e: Element | null) => {
    if (!e || e.getClientRects().length === 0) return null;
    const style = getComputedStyle(e);
    if (style.visibility !== "visible" || style.opacity === "0") return null;
    const r = e.getBoundingClientRect();
    return r.width && r.height ? [r.x, r.y, r.width, r.height].map(Math.round) : null;
  };
  const find = (selector: string) => {
    try { return document.querySelector(selector); } catch { return null; }
  };
  // Wait in the page for all expected targets together. Measure the resulting
  // layout only after readiness, never combine boxes from different page states.
  const targets = typeof expected === "string" ? [expected] : expected ?? [];
  if (waitForMs > 0 && targets.length) {
    const deadline = performance.now() + waitForMs;
    while (!targets.every(target => box(find(target)))) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(40, remaining)));
    }
  }
  const width = innerWidth, height = innerHeight;
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) issues.push("horizontal-scroll");
  const controls = document.querySelectorAll("img,video,canvas,a[href],button,input,select,textarea,[role=button],h1,h2,h3,label");
  if (controls.length > 400) issues.push("sample-truncated");
  for (let i = 0; i < Math.min(400, controls.length); i++) {
    const e = controls[i]!;
    if (e instanceof HTMLImageElement && e.complete && !e.naturalWidth && (e.currentSrc || e.hasAttribute("src")))
      issues.push("broken-image:" + i);
    if (e instanceof HTMLVideoElement && e.error) issues.push("broken-video:" + i);
    if (!box(e)) continue;
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    const crop = (v: string) => v === "hidden" || v === "clip";
    if (r.left < -1 || r.right > width + 1 || (crop(s.overflowX) && e.scrollWidth > e.clientWidth + 1) ||
        (crop(s.overflowY) && e.scrollHeight > e.clientHeight + 1)) issues.push("clipped:" + i);
    let ancestor = e.parentElement;
    for (let depth = 0; ancestor && depth < 10; depth++, ancestor = ancestor.parentElement) {
      const parent = ancestor.getBoundingClientRect(), css = getComputedStyle(ancestor);
      if ((crop(css.overflowX) && (r.left < parent.left - 1 || r.right > parent.right + 1)) ||
          (crop(css.overflowY) && (r.top < parent.top - 1 || r.bottom > parent.bottom + 1))) {
        issues.push("cropped-by-parent:" + i);
        break;
      }
    }
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (e.matches("a[href],button,input,select,textarea,[role=button]") && !e.matches(":disabled") &&
        x >= 0 && x < width && y >= 0 && y < height && !e.contains(document.elementFromPoint(x, y)))
      issues.push("covered-control:" + i);
  }
  const boxes = selectors.slice(0, 20).map(selector => box(find(selector)));
  if (baseline && (width !== baseline.width || height !== baseline.height || baseline.boxes.length !== boxes.length))
    issues.push("incompatible-baseline");
  else boxes.forEach((current, i) => {
    const prior = baseline?.boxes[i];
    if (!current) issues.push("missing-target:" + i);
    else if (prior && current.some((v, j) => Math.abs(v - prior[j]!) > 3)) issues.push("geometry-change:" + i);
  });
  if (typeof expected === "string") {
    if (expected && !box(find(expected))) issues.push("expected-state-missing");
  } else expected?.forEach((selector, index) => {
    if (!box(find(selector))) issues.push("expected-state-missing:" + index);
  });
  // Each subject gets its own sample buffer and outcome. All sample windows overlap.
  const observeMotion = async ({ motion, motionRegion }: MotionTarget) => {
    const issues: string[] = [];
    const subject = find(motion);
    if (!subject || !box(subject)) issues.push("motion-subject-missing");
    else {
      // A canvas can move internally while its box stays fixed. Sample low-resolution pixels in memory only.
      const scratch = document.createElement("canvas");
      scratch.width = 48;
      scratch.height = 27;
      const sample = () => {
        if (subject instanceof HTMLCanvasElement || subject instanceof HTMLVideoElement) {
          const ctx = scratch.getContext("2d", { willReadFrequently: true });
          if (!ctx) return null;
          const w = subject instanceof HTMLVideoElement ? subject.videoWidth : subject.width;
          const h = subject instanceof HTMLVideoElement ? subject.videoHeight : subject.height;
          const region = motionRegion ?? [0, 0, w, h];
          const [x, y, sw, sh] = region;
          if (region.length !== 4 || region.some(v => !Number.isSafeInteger(v) || v < 0) ||
              !sw || !sh || x + sw > w || y + sh > h) return null;
          // Interpolating the stationary edge of a sprite with a pulsing background
          // creates artificial local motion. Sample actual source pixels.
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(subject, x, y, sw, sh, 0, 0, scratch.width, scratch.height);
          return ctx.getImageData(0, 0, 48, 27).data;
        }
        const css = getComputedStyle(subject);
        return motionRegion ? null : [box(subject), css.transform, css.backgroundPosition].join("|");
      };
      try {
        // A single changing pixel or a uniform fade over a static canvas is not
        // evidence that the selected subject moved. Look for local contrast.
        const moving = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
          let count = 0;
          for (let i = 0; i < a.length; i += 4) {
            for (let c = 0; c < 4; c++) {
              const delta = b[i + c]! - a[i + c]!;
              if (Math.abs(delta) < 8 || Math.abs(delta - (b[c]! - a[c]!)) < 8) continue;
              if (++count >= 4) return true;
              break;
            }
          }
          return false;
        };
        const start = sample();
        let changed = false;
        for (const ms of [175, 310]) {
          await new Promise(resolve => setTimeout(resolve, ms));
          const next = sample();
          if (next === null || start === null || !subject.isConnected || !box(subject)) {
            issues.push("motion-unverified");
            break;
          }
          changed ||= typeof next === "string" || typeof start === "string"
            ? next !== start : moving(start, next);
        }
        if (!changed && !issues.includes("motion-unverified")) issues.push("no-motion-observed");
      } catch {
        issues.push("motion-unverified");
      }
    }
    return issues;
  };
  if (motion) issues.push(...await observeMotion({ motion, ...(motionRegion && { motionRegion }) }));
  const motionChecks = motions && await Promise.all(motions.map(async (target, index) =>
    ({ index, issues: await observeMotion(target) })));
  for (const check of motionChecks ?? []) {
    for (const issue of check.issues) issues.push(issue + ":" + check.index);
  }
  return { width, height, boxes, issues: issues.slice(0, 40), issueCount: issues.length,
    ...(motionChecks && { motionChecks }) };
}
