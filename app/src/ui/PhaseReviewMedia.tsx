/** Phase reviews select sealed Task outputs. Studio owns decoding, inspection and feedback. */
import { useContext, useState } from "react";
import { studioRecipeForFile, type ReviewKind } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat } from "../client/artifact-review.js";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import type { SubmittedOutputReference } from "../core/project-output.js";
import { OpenAssetReview } from "./CanvasModePanes.js";
import { conversationArtifactLink } from "./conversation-artifact-link.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./review-media.css";

type Props = {
  readonly deliveries: readonly ProjectDeliverySummaryProjection[];
  readonly artifacts: readonly string[];
};
type Media = { path: string; output: SubmittedOutputReference; kind: ReviewKind; title: string };

const pageSize = 3;
const actions = {
  video: ["Watch video", "play"], image: ["View image", "image"], audio: ["Listen", "activity"],
  model3d: ["View in 3D", "preview"], studio: ["Open in Studio", "palette"],
} as const;

function relative(path: string) {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/)?(?:output\/)?/u, "");
}

/** Match whole paths in the phase's latest submissions. A citation selects a file but never supplies its read coordinates. */
export function reviewedMedia(deliveries: Props["deliveries"], artifacts: Props["artifacts"]): Media[] {
  const paths = new Set<string>();
  const scoped = new Set<string>();
  let namesMedia = false;
  for (const citation of artifacts) {
    const catalog = conversationArtifactLink(citation);
    const path = relative(catalog?.path ?? citation);
    if (reviewFormat(path) || studioRecipeForFile(path)) namesMedia = true;
    if (catalog?.path) scoped.add(catalog.id + "/" + path);
    else paths.add(path);
  }

  const cited: Media[] = [], available: Media[] = [];
  for (const { output, title, files, filesUnavailable, fileCount } of deliveries) {
    if (!output || filesUnavailable) continue;
    const names = new Set(files);
    const selected = new Set<string>();
    for (const path of names) {
      const key = relative(path);
      if (paths.has(key) || scoped.has("deliverable:" + output.workItemId + "/" + key)) {
        selected.add(studioRecipeForFile(path) ?? path);
      }
    }
    for (const path of names) {
      const format = reviewFormat(path);
      if (!format) continue;
      if (format.kind === "studio" && fileCount <= files.length) {
        // Studio exports need companions. For partial inventories the service checks the complete manifest.
        const root = path.slice(0, path.lastIndexOf("/") + 1);
        if (!names.has(root + "index.html") && !(names.has(root + "model.stl") && names.has(root + "drawing.svg"))) continue;
      }
      const media = { path, output, kind: format.kind, title };
      if (selected.has(path)) cited.push(media);
      else available.push(media);
    }
  }
  // Explicit review targets take precedence over screenshots and other supporting material.
  return namesMedia ? cited : available;
}

/** Open only the selected revision. Keep the approval controls close even for large deliveries. */
export function ReviewMedia({ deliveries, artifacts }: Props) {
  const open = useContext(OpenAssetReview);
  const [offset, setOffset] = useState(0);
  if (!open) return null;
  const media = reviewedMedia(deliveries, artifacts);
  if (!media.length) return null;
  const start = offset < media.length ? offset : 0;
  return <section className="phase-media" aria-label="Media for review">
    {media.slice(start, start + pageSize).map(({ path, output, kind, title }) => {
      const [action, icon] = actions[kind];
      const duplicate = media.some(item => item.path === path && item.output !== output);
      const label = duplicate ? title + " · " + path : path;
      return <button className="phase-media__file" type="button" key={JSON.stringify([output, path])}
        aria-label={action + " " + label} title={label} onClick={() => open({ ...output, path })}>
        <FactoryIcon name={icon} size={18} />
        <span>{action}</span>
        <span className="phase-media__path" dir="rtl"><bdi dir="auto">{label}</bdi></span>
        <FactoryIcon name="arrowRight" />
      </button>;
    })}
    {media.length > pageSize && <div className="phase-media__pages">
      <button type="button" aria-label="Previous media" disabled={!start} onClick={() => setOffset(start - pageSize)}>
        <FactoryIcon name="arrowLeft" />
      </button>
      <span aria-live="polite">{start + 1}–{Math.min(start + pageSize, media.length)} of {media.length}</span>
      <button type="button" aria-label="Next media" disabled={start + pageSize >= media.length} onClick={() => setOffset(start + pageSize)}>
        <FactoryIcon name="arrowRight" />
      </button>
    </div>}
  </section>;
}
