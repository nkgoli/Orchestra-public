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

/** Only browser builds and explicitly assigned visual checks belong here. The caller excludes planning and review. */
export function visualChecks(task: ManagedWorkTaskContext, text: string): VisualCheck[] {
  if (task.executionContract?.remoteExecution ||
      /\b(?:no browser|without (?:a )?browser|do not (?:open|use|run) (?:a |the )?(?:browser|playwright)|non[ -]visual|(?:backend|assets?|server|documentation|unit tests?|design|planning) only)\b/iu.test(text)) return [];
  const product = /\b(?:web(?:site| app(?:lication)?| page| game)|browser[ -](?:based |based-)?(?:app|game|viewer)|(?:three[. ]?js|webgl|html5?) (?:game|viewer|app|page)|responsive (?:page|layout|ui|screen|dashboard))\b/iu;
  const implementation = /\b(?:build|create|implement|update|fix|integrate|refine|redesign|develop|make|ship)\b[^\n;!?]{0,120}/giu;
  const built = [...text.matchAll(implementation)].some(([part]) =>
    product.test(part) && !/\b(?:asset|icon|poster|sprite|texture|model|sound|logo)s? for\b/iu.test(part));
  const browser = /\b(?:playwright|browser|screenshots?|webgl|three\.js)\b/iu.test(text);
  const requested = browser && /\b(?:visual regression|visual comparison|capture screenshots?|responsive (?:widths?|breakpoints?)|compare (?:the )?(?:design|screenshots?|implementation)|rendered (?:page|layout|ui)|clipped controls)\b/iu.test(text);
  const testing = product.test(text) && /\b(?:test|playtest|verify)\b/iu.test(text);
  if (!built && !requested && !testing) return [];
  const responsive = !/\b(?:desktop|mobile|phone|tablet|single viewport)[ -]only\b/iu.test(text) &&
    /\b(?:responsive|multiple (?:sizes|widths|viewports)|breakpoints?|website|web page|web app(?:lication)?)\b|\bdesktop\b[^.\n]*\b(?:phone|mobile|tablet)\b|\b(?:phone|mobile|tablet)\b[^.\n]*\bdesktop\b/iu.test(text);
  const checks: VisualCheck[] = [{
    name: "visual-layout", buildsProduct: built, comparison: responsive ? "widths" : "single",
    test: "Inspect clipping, overlap and missing assets at " + (responsive ? "two or more different viewport widths (target and narrow)" : "target size") + ". Cite a full viewport PNG per width.",
  }];
  if (task.designs?.length || /\b(?:Designs\/|reference (?:image|design|screenshot)|mockups?|visual regression|baseline screenshot|match (?:the )?design)/iu.test(text))
    checks.push({ name: "visual-reference", comparison: "single",
      test: "Inspect a matching view against the assigned reference. Name the reference or screen of Designs/name, revision, visible differences and fixes. Cite the implementation PNG." });
  if (/\b(?:controls?|interaction|interactive|click|taps?|buttons?|gameplay|playable|playtest|keyboard|navigation|forms?|drag|games?|web app(?:lication)?)\b/iu.test(text) &&
      !/\b(?:static only|non[ -]interactive|no (?:controls|interaction))\b/iu.test(text))
    checks.push({ name: "visual-interaction", comparison: "single",
      test: "Exercise a primary control, verify its expected state change and describe the action and observed result. Cite the resulting PNG." });
  const motionText = text.replace(/\breduced[ -]motion\b/giu, "");
  if (/\b(?:animat(?:e|ion|ions|ed|ing)|movement|motion|simulation|transitions?)\b/iu.test(motionText) &&
      !/\b(?:no motion|without animation|reduced[ -]motion only|static only)\b/iu.test(text))
    checks.push({ name: "visual-motion", comparison: "frames",
      test: "Observe the moving subject over time. Cite two distinct same-size PNG frames of the same view and describe what moved. Check for freezes, ignoring unrelated changes." });
  return checks;
}

/** The original assignment and targeted corrections use the same reporting rules. */
export const VISUAL_GUIDANCE = 'For visual-* checks use kind:"browser", required:true and up to four PNG screenshots per check in checks[].files. ' +
  "Use the orchestra-browser skill's read-only probe where supported and inspect the result. Fix in scope, rerun failed and affected checks only, keep valid evidence for unchanged views. " +
  "Keep private targets in bundled browsers. Report unavailable checks as blocked.";

/** Header size and identical-byte checks catch inconsistent evidence. The owner still judges visual quality. */
export function missingVisualChecks(checks: readonly VisualCheck[], report: TaskWorkReport | undefined,
  snapshot: readonly VisualEvidence[]): VisualCheck[] {
  if (!report || !checks.length) return [...checks];
  const captures = new Map(snapshot.map(file => [file.relativePath, file]));
  return checks.filter(check => {
    const rows = report.checks.filter(row => row.name === check.name);
    if (!rows.length) return true;
    return rows.some(row => {
      if (!row.required || row.outcome !== "passed" || row.kind !== "browser" ||
          /^(?:ok|pass(?:ed)?|done|yes|n\/a|success|verified|looks good|all good|checked)[.! ]*$/iu.test(row.details.trim())) return true;
      const shots = browserCheckScreenshots(report, row);
      if (!shots.length || shots.length !== row.files.length) return true;
      const frames = shots.flatMap(shot => {
        const file = captures.get(shot.path);
        if (!file?.pngSize || file.invalidMedia || file.sizeBytes === 0 || !/\.png$/iu.test(shot.path)) return [];
        return [{ ...file.pngSize, sha256: shot.sha256 }];
      });
      if (frames.length !== shots.length) return true;
      if (check.comparison === "widths") return new Set(frames.map(f => f.width)).size < 2;
      if (check.comparison === "frames") return !frames.some(a => frames.some(b =>
        a.width === b.width && a.height === b.height && a.sha256 !== b.sha256));
      return false;
    });
  });
}
