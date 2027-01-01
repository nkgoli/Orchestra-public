/** Scope visual checks to the browser work assigned and tie observations to the screenshots under review. */
import { browserCheckScreenshots, type TaskWorkReport } from "../domain/index.js";
import type { ManagedWorkTaskContext } from "../ports/index.js";

/** A single check can compare separate viewports or samples from a moving view. */
export interface VisualCheck {
  readonly name: string;
  readonly test: string;
  readonly comparison: "single" | "widths" | "frames";
  readonly buildsProduct?: boolean;
}

/** Dimensions come from the same header used for media screening, never owner-supplied numbers. */
export interface VisualEvidence {
  readonly relativePath: string;
  readonly invalidMedia?: true;
  readonly sizeBytes?: number;
  readonly pngSize?: { readonly width: number; readonly height: number };
}

/** Compare only the cited file pair, under the same workspace and digest checks used when retaining evidence. */
export type CompareBrowserFrames = (root: string, pair: readonly { readonly path: string; readonly sha256: string }[],
  region: readonly [number, number, number, number], kind: "interaction" | "motion") =>
  Promise<"changed" | "unchanged" | "unreadable">;

const pairRule = "Cite exactly two same-size PNGs in before/after order for this check. In details name the subject, what happened before and after, and include region=x,y,w,h (integer screenshot pixels, e.g. region=100,50,80,60). Use a tight subject box, at most half the image. Exclude clocks, pointers and unrelated motion.";

function subjectRegion(details: string): readonly [number, number, number, number] | undefined {
  const matches = [...details.matchAll(/\bregion\s*=\s*(\d{1,5})\s*,\s*(\d{1,5})\s*,\s*(\d{1,5})\s*,\s*(\d{1,5})(?!\w|,\s*\d|\.\d)/giu)];
  if (matches.length !== 1 || details.replace(matches[0]![0], "").replace(/[^\p{L}\p{N}]/gu, "").length < 8) return;
  const [, x, y, w, h] = matches[0]!;
  return [Number(x), Number(y), Number(w), Number(h)];
}

/** Check the pixels only after the report and its metadata pass. No browser action is replayed here. */
export async function verifyVisualRegions(checks: readonly VisualCheck[], report: TaskWorkReport,
  root: string, compare?: CompareBrowserFrames): Promise<string | undefined> {
  const failures: string[] = [];
  for (const check of checks) {
    if (check.comparison !== "frames") continue;
    const row = report.checks.find(item => item.name === check.name);
    const region = row && subjectRegion(row.details);
    const result = row && region && compare ? await compare(root, browserCheckScreenshots(report, row), region,
      check.name === "visual-motion" ? "motion" : "interaction").catch(() => "unreadable") : "unreadable";
    if (result !== "changed") failures.push(check.name + (result === "unchanged"
      ? " showed no visible change attributable to the subject. Recapture a tight box around the result, excluding unrelated animation and background flashes."
      : " could not compare that region. Check the bounds and recapture unmodified Chromium RGB/RGBA PNGs up to 8,847,360 pixels and 36 MiB each."));
  }
  if (failures.length) return [...failures, pairRule, "Repair on this Task and resubmit all checks. Keep unaffected evidence. Report a blocker if verification is unavailable."].join("\n");
}

/** Only browser builds and explicitly assigned visual checks belong here. The caller excludes planning and review. */
export function visualChecks(task: ManagedWorkTaskContext, text: string): VisualCheck[] {
  if (task.executionContract?.remoteExecution ||
      /\b(?:no browser|without (?:a )?browser|do not (?:open|use|run) (?:a |the )?(?:browser|playwright)|non[ -]visual|(?:backend|server|documentation|unit tests?|design|planning) only)\b/iu.test(text)) return [];
  const product = /\b(?:web(?:site| app(?:lication)?| page| game)|browser[ -](?:based |based-)?(?:app|game|viewer)|(?:three[. ]?js|webgl|html5?|browser) (?:game|viewer|app|page|quiz|experience|simulation)|(?:playable|interactive|self-contained|single-file) (?:[\w-]+ ){0,3}(?:html5?|browser) (?:game|viewer|app|page|quiz|experience|simulation)|responsive (?:page|layout|ui|screen|dashboard))\b/iu;
  // Creating a soundtrack or a unit test for a game is not a game build. An
  // explicit second instruction to build or playtest the product still applies.
  const implementation = /\b(?:build|create|implement|update|fix|integrate|refine|redesign|develop|make|ship)\b(?=([^\n;!?]{0,120}))/giu;
  const separateDeliverable = /\b(?:asset|icon|poster|sprite|texture|model|sound|logo|audio|music|loop|track|soundtrack|test|fixture)s?\s+for\b/iu;
  const directBuild = [...text.matchAll(implementation)].some(([, part]) => {
    const start = part!.search(product);
    return start >= 0 && !separateDeliverable.test(part!.slice(0, start));
  });
  // "Use original assets only" limits the art in a playable build. Keep asset-only
  // assignments out of browser checks, including the assets for a future game.
  if (/\bassets? only\b/iu.test(text) && (!directBuild ||
      /(?:^|[.:;!?]\s*|\b(?:deliver|create|produce|supply|export|submit|game|page|website|viewer|app)\s+(?:the )?)assets? only\b/imu.test(text))) return [];
  // A Manager may put the deliverable, browser target and controls in different fields.
  // Use only this assignment. A model export with its generated HTML viewer is not a playable build.
  const work = task.scope?.workKind ?? task.managerTask?.kind;
  const control = /\b(?:interactive|interactions?|clicks?|taps?|buttons?|gameplay|playable|playtest|keyboard|navigation|drag|gestures?|pointer|touch controls?|selection)\b/iu.test(text);
  const interactiveProduct = /\b(?:games?|quiz|app|application|page|viewer|experience|simulation|dashboard|playable|gameplay|canvas)\b/iu.test(text);
  const webTarget = /\b(?:web|browser|chromium|playwright|webgl|three\.js|html5?|htm)\b/iu.test(text);
  const delivery = /\b(?:build|create|implement|deliver|update|fix|integrate|refine|develop|make|ship|finish)\b/iu.test(text);
  const supportingWork = separateDeliverable.test(text) ||
    /\b(?:unit tests?|test (?:suite|fixture|harness)|asset pack|model export|texture sheets?)\s+(?:of|for|covering|to verify)\b/iu.test(text);
  const assignedBuild = (work === "implementation" || work === "bug" || work === "story") &&
    delivery && interactiveProduct && webTarget && control && !supportingWork;
  const built = directBuild || assignedBuild;
  const browser = /\b(?:playwright|browser|screenshots?|webgl|three\.js)\b/iu.test(text);
  const requested = browser && /\b(?:visual regression|visual comparison|capture screenshots?|responsive (?:widths?|breakpoints?)|compare (?:the )?(?:design|screenshots?|implementation)|rendered (?:page|layout|ui)|clipped controls)\b/iu.test(text);
  const testing = product.test(text) && (!supportingWork || /\bplaytest\b/iu.test(text)) &&
    /\b(?:test|playtest|verify)\b/iu.test(text.replace(/\b(?:unit|integration|smoke|regression|end-to-end) tests?\b/giu, ""));
  if (!built && !requested && !testing) return [];
  const responsive = !/\b(?:desktop|mobile|phone|tablet|single viewport)[ -]only\b/iu.test(text) &&
    /\b(?:responsive|multiple (?:sizes|widths|viewports)|breakpoints?|website|web page|web app(?:lication)?)\b|\bdesktop\b[^.\n]*\b(?:phone|mobile|tablet)\b|\b(?:phone|mobile|tablet)\b[^.\n]*\bdesktop\b/iu.test(text);
  const checks: VisualCheck[] = [{
    name: "visual-layout", buildsProduct: built, comparison: responsive ? "widths" : "single",
    test: "Inspect clipping, overlap and missing assets at " + (responsive ? "two or more different viewport widths (target and narrow)" : "target size") + ". Cite a full viewport PNG per width. Check hierarchy, subject detail, contrast and depth against the brief. Fix generic defaults, placeholders and unintended flatness.",
  }];
  if (task.designs?.length || /\b(?:Designs\/|reference (?:image|design|screenshot)|mockups?|visual regression|baseline screenshot|match (?:the )?design)/iu.test(text))
    checks.push({ name: "visual-reference", comparison: "single",
      test: "Inspect a matching view against the assigned reference. Name the reference or screen of Designs/name, revision, visible differences and fixes. Cite the implementation PNG." });
  if ((control || /\b(?:controls?|forms?|games?|web app(?:lication)?)\b/iu.test(text)) &&
      !/\b(?:static only|non[ -]interactive|no (?:controls|interaction))\b/iu.test(text))
    checks.push({ name: "visual-interaction", comparison: "frames",
      test: "Exercise a primary control. Describe the action and verify its visible effect on the intended state. " + pairRule });
  const motionText = text.replace(/\breduced[ -]motion\b/giu, "");
  if (/\b(?:animat(?:e|ion|ions|ed|ing)|movement|motion|simulation|transitions?|swim(?:s|ming)?|moving (?:fish|objects?|characters?))\b/iu.test(motionText) &&
      !/\b(?:no motion|without animation|reduced[ -]motion only|static only)\b/iu.test(text))
    checks.push({ name: "visual-motion", comparison: "frames",
      test: "Observe the moving subject over time in one fixed view. Confirm the subject itself moved. " + pairRule });
  return checks;
}

/** The original assignment and targeted corrections use the same reporting rules. */
export const VISUAL_GUIDANCE = 'For visual-* checks use kind:"browser", required:true and up to four PNG screenshots per check in checks[].files. ' +
  "Submit the HTML and runtime files together. Include the exact submitted path for the HTML page alongside the PNGs in every visual check. " +
  "Use the orchestra-browser skill's read-only probe where supported and inspect the result. In bundled Playwright batch compatible checks with browser_evaluate function () => orchestraCheck({}) per state. For async UI include expected and waitForMs. Check the resulting state before capture. Reuse that state's PNG across matching checks. Fix in scope, rerun failed and affected checks only, keep valid evidence for unchanged views. " +
  "Keep private targets in bundled browsers. Report unavailable checks as blocked.";

/** Header size and identical-byte checks catch inconsistent evidence. The owner still judges visual quality. */
export function missingVisualChecks(checks: readonly VisualCheck[], report: TaskWorkReport | undefined,
  snapshot: readonly VisualEvidence[], delivered: readonly string[] = []): VisualCheck[] {
  if (!report || !checks.length) return [...checks];
  const captures = new Map(snapshot.map(file => [file.relativePath, file]));
  const pages = new Set(delivered.filter(path => /\.html?$/iu.test(path)));
  const linked = checks.some(check => check.buildsProduct) && pages.size > 0;
  return checks.filter(check => {
    const rows = report.checks.filter(row => row.name === check.name);
    if (!rows.length) return true;
    return rows.some(row => {
      if (!row.required || row.outcome !== "passed" || row.kind !== "browser" ||
          /^(?:ok|pass(?:ed)?|done|yes|n\/a|success|verified|looks good|all good|checked)[.! ]*$/iu.test(row.details.trim())) return true;
      const shots = browserCheckScreenshots(report, row);
      // Browser reports may cite the exact page, scripts or other tested inputs
      // alongside the screenshots. Check all image citations before applying the four-shot cap.
      const images = row.files.filter(path => /\.(?:png|jpe?g|webp|gif)$/iu.test(path));
      if (!shots.length || shots.length !== images.length || row.files.some(path => !captures.has(path))) return true;
      if (linked && !row.files.some(path => pages.has(path) && captures.get(path)?.sizeBytes !== 0)) return true;
      const frames = shots.flatMap(shot => {
        const file = captures.get(shot.path);
        if (!file?.pngSize || file.invalidMedia || file.sizeBytes === 0 || !/\.png$/iu.test(shot.path)) return [];
        return [{ ...file.pngSize, sha256: shot.sha256 }];
      });
      if (frames.length !== shots.length) return true;
      if (check.comparison === "widths") return new Set(frames.map(f => f.width)).size < 2;
      if (check.comparison === "frames") {
        const [before, after] = frames;
        const region = subjectRegion(row.details);
        if (rows.length !== 1 || frames.length !== 2 || !before || !after || before.width !== after.width ||
            before.height !== after.height || before.sha256 === after.sha256 || !region) return true;
        const [x, y, w, h] = region;
        return w * h < 4 || x + w > before.width || y + h > before.height || w * h > before.width * before.height / 2;
      }
      return false;
    });
  });
}
