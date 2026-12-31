/** Browser-side measurement recipe, serialized into the on-demand skill. The service never opens a page or acts on it. */
interface ProbeOptions {
  readonly selectors?: string[];
  readonly baseline?: { readonly width: number; readonly height: number; readonly boxes: readonly (number[] | null)[] };
  readonly expected?: string;
  readonly motion?: string;
  readonly motionRegion?: readonly [number, number, number, number];
}

/** Keep self-contained for Playwright browser_evaluate. Return geometry and indices only, no content or images. */
export async function inspectBrowserView({ selectors = [], baseline, expected, motion, motionRegion }: ProbeOptions = {}) {
  const width = innerWidth, height = innerHeight;
  const issues: string[] = [];
  const box = (e: Element | null) => {
    if (!e || e.getClientRects().length === 0) return null;
    const style = getComputedStyle(e);
    if (style.visibility !== "visible" || style.opacity === "0") return null;
    const r = e.getBoundingClientRect();
    return r.width && r.height ? [r.x, r.y, r.width, r.height].map(Math.round) : null;
  };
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
  const boxes = selectors.slice(0, 20).map(selector => box(document.querySelector(selector)));
  if (baseline && (width !== baseline.width || height !== baseline.height || baseline.boxes.length !== boxes.length))
    issues.push("incompatible-baseline");
  else boxes.forEach((current, i) => {
    const prior = baseline?.boxes[i];
    if (!current) issues.push("missing-target:" + i);
    else if (prior && current.some((v, j) => Math.abs(v - prior[j]!) > 3)) issues.push("geometry-change:" + i);
  });
  if (expected && !box(document.querySelector(expected))) issues.push("expected-state-missing");
  if (motion) {
    const subject = document.querySelector(motion);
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
  }
  return { width, height, boxes, issues: issues.slice(0, 40), issueCount: issues.length };
}
