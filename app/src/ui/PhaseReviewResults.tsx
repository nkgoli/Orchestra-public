/** The submitted result comes before supporting screenshots and checks, in both review surfaces. */
import { useContext, useEffect, useRef, useState } from "react";
import type { WorkPlanProjection } from "../core/project-plan.js";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { OpenAssetReview } from "./CanvasModePanes.js";
import { PhaseReviewAccess } from "./phase-review-access.js";
import { ReviewMedia, reviewedMedia } from "./PhaseReviewMedia.js";
import { conversationArtifactLink } from "./conversation-artifact-link.js";
import "./phase-review-results.css";

type Review = NonNullable<WorkPlanProjection["review"]>;
const preview = /^preview(?:\s*[:–—-]|$)/iu;
const entry = /^(?:\.\/|dist\/|build\/|public\/)?index\.html$/u;

/** The service lists deliveries oldest first. Replaced submissions and unrelated Tasks cannot supply a review. */
function phaseOutputs(plan: WorkPlanProjection | undefined, stageId: string, deliveries: readonly ProjectDeliverySummaryProjection[]) {
  const phase = plan?.phases.find(p => p.id === stageId);
  const ids = new Set(phase?.nodes.map(node => node.workItemId));
  const latest = new Map<string, ProjectDeliverySummaryProjection>();
  for (const delivery of deliveries) {
    const id = delivery.output?.workItemId;
    if (id && ids.has(id)) latest.set(id, delivery);
  }
  return [...latest.values()];
}

/** Start a review only on an explicit click. If it expires while preparing, leave the person's current view alone. */
function PlayBuild({ review, game, onOpenPreview }: {
  readonly review: Review;
  readonly game: boolean;
  readonly onOpenPreview?: (() => void) | undefined;
}) {
  const access = useContext(PhaseReviewAccess);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const declared = !!review.previews?.length;
  const canOpen = access?.client ? access.openPreview : onOpenPreview;
  const pending = state === "loading";
  const open = async () => {
    if (pending) return;
    if (!access?.client && declared && onOpenPreview) return onOpenPreview();
    setState("loading");
    try {
      const client = access?.client;
      if (!client || !canOpen) throw new Error("PREVIEW_UNAVAILABLE");
      // Retain the existing managed Preview for a declared app. A bare index.html needs the reviewed Git revision.
      let result = declared ? await client.observe(access.projectId) : await client.review?.(access.projectId, review.approvalId);
      if (!mounted.current) return;
      if (declared && result && ["absent", "stopped", "failed"].includes(result.state)) result = await client.start(access.projectId);
      if (!mounted.current) return;
      if (!result || !["ready", "preparing", "starting", "probing"].includes(result.state)) throw new Error("PREVIEW_UNAVAILABLE");
      setState("idle");
      canOpen();
    } catch {
      if (mounted.current) setState("failed");
    }
  };
  if (declared ? !canOpen : !access?.client?.review) return <p className="phase-results__notice">
    This build needs a connected Preview. Reconnect or ask the Manager for a playable build.
  </p>;
  return <div className="phase-results__preview">
    <button type="button" className="phase-results__play" onClick={() => void open()} disabled={pending} aria-busy={pending}>
      {(!declared || game) && <FactoryIcon name="play" />}
      {pending ? "Opening preview…" : game ? "Play game" : declared ? "Play the Preview" : "Open preview"}
    </button>
    {state === "failed" ? <p role="alert">The build couldn’t open. Check that the review is still open or ask the Manager for a playable build.</p>
      : declared ? <p className="action-flyout__previews">To play: {review.previews!.join(" · ")}</p>
      : <p>Private preview of the submitted build</p>}
  </div>;
}

/** Resolve only cited catalog entries, saved designs and files in exactly one of the phase's submissions. */
function useArtifactOpener(onOpenDesign?: (name: string) => void) {
  const access = useContext(PhaseReviewAccess);
  return (text: string, deliveries: readonly ProjectDeliverySummaryProjection[]): (() => void) | undefined => {
    const citation = conversationArtifactLink(text);
    const design = /^Designs\/([a-zA-Z0-9_-]+)$/u.exec(text)?.[1];
    const path = text.replace(/^output\//u, "");
    const outputs = deliveries.filter(d => d.output && !d.filesUnavailable && d.files.includes(path));
    const output = outputs.length === 1 ? outputs[0]?.output : undefined;
    return citation && access?.openArtifact ? () => access.openArtifact?.(citation)
      : design && onOpenDesign ? () => onOpenDesign(design)
      : access && output ? () => access.openFile(path, undefined, output) : undefined;
  };
}

/** Find what a completed plan delivered: the latest finished phase with something the person can open. */
export function useFinishedResult(plan: WorkPlanProjection | undefined, onOpenDesign?: (name: string) => void) {
  const access = useContext(PhaseReviewAccess);
  const studio = useContext(OpenAssetReview);
  const all = access?.deliveries ?? [];
  const opener = useArtifactOpener(onOpenDesign);
  const finished = (plan?.phases ?? []).filter(phase => phase.number > 0 && phase.status === "done" && phase.completion)
    .sort((a, b) => Date.parse(b.completion!.at) - Date.parse(a.completion!.at) || b.number - a.number);
  for (const phase of finished) {
    const { artifacts } = phase.completion!;
    const deliveries = phaseOutputs(plan, phase.id, all);
    // The review that named this build has closed, so Preview resolves the newest build itself.
    const play = access?.client && artifacts.some(path => entry.test(path) || preview.test(path)) ? access.openPreview : undefined;
    const media = studio ? reviewedMedia(deliveries, artifacts) : [];
    const files = artifacts.flatMap(text => {
      if (entry.test(text) || preview.test(text) || media.some(m => m.path === text || "output/" + m.path === text)) return [];
      const open = opener(text, deliveries);
      return open ? [{ text, open }] : [];
    });
    if (play || media.length || files.length) return { phase, deliveries, artifacts, play, files, media: media.length > 0 };
  }
  return undefined;
}

/** Put the finished work first once the plan is complete. Opening it approves and publishes nothing. */
export function FinishedResult({ result, game }: {
  readonly result: NonNullable<ReturnType<typeof useFinishedResult>>;
  readonly game: boolean;
}) {
  return <div className="phase-results" role="group" aria-label="Finished result">
    {result.play && <div className="phase-results__preview">
      <button type="button" className="phase-results__play" onClick={result.play}>
        <FactoryIcon name="play" />{game ? "Play game" : "Open preview"}
      </button>
      <p>Private preview of the latest build</p>
    </div>}
    {result.media && <ReviewMedia deliveries={result.deliveries} artifacts={result.artifacts} />}
    {result.files.length > 0 && <p className="action-flyout__caption">Files: {result.files.map(({ text, open }, i) =>
      <span key={i}>{i > 0 && ", "}<button type="button" className="action-flyout__link" onClick={open}>{text}</button></span>)}</p>}
  </div>;
}

/** Keep preview and feedback separate. Unsupported references remain text, never a file path or web address to launch. */
export function PhaseReviewResults({ plan, review, onOpenPreview, onOpenDesign, overview, game }: {
  readonly plan: WorkPlanProjection | undefined;
  readonly review: Review;
  readonly onOpenPreview?: (() => void) | undefined;
  readonly onOpenDesign?: ((name: string) => void) | undefined;
  readonly overview?: boolean;
  readonly game?: boolean;
}) {
  const access = useContext(PhaseReviewAccess);
  const studio = useContext(OpenAssetReview);
  const deliveries = phaseOutputs(plan, review.stageId, access?.deliveries ?? []);
  const media = studio ? reviewedMedia(deliveries, review.artifacts) : [];
  const opener = useArtifactOpener(onOpenDesign);
  const playable = !!review.previews?.length || review.artifacts.some(path => entry.test(path));
  const other = review.artifacts.filter(path => !(playable && entry.test(path)) &&
    !(review.previews?.length && preview.test(path)) &&
    !media.some(m => m.path === path || "output/" + m.path === path));
  const missing = other.some(path => /\.(?:mp4|png|jpe?g|glb|wav|ogg)$/iu.test(path) && !conversationArtifactLink(path));
  if (!playable && !media.length && !missing && (overview || !other.length)) return null;
  return <div className="phase-results">
    {playable && <PlayBuild review={review} game={!!(game || access?.game)} onOpenPreview={onOpenPreview} />}
    <ReviewMedia deliveries={deliveries} artifacts={review.artifacts} />
    {missing && <p className="phase-results__notice">Some media isn’t available here. Ask the Manager to attach the exported files before approval.</p>}
    {!overview && other.length > 0 && <p className="action-flyout__caption">Artifacts: {other.map((text, i) => {
      const open = opener(text, deliveries);
      return <span key={i}>{i > 0 && ", "}{open
        ? <button type="button" className="action-flyout__link" onClick={open}>{text}</button> : text}</span>;
    })}</p>}
  </div>;
}
