/** Present the service delivery projection as an ordered Output file list with local disclosure controls; Git merge status belongs to the separate candidate view. */
import { useContext, useId, useMemo, useState } from "react";
import { studioRecipeForFile } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat } from "../client/artifact-review.js";
import { OpenAssetReview } from "./CanvasModePanes.js";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";

const COLLAPSED_FILE_LIMIT = 3;

/** A service-authored delivery and optional explicit navigation capabilities for files and Preview. */
export interface DeliveredFilesCardProps {
  readonly delivery: ProjectDeliverySummaryProjection;
  readonly onOpenPreview?: () => void;
  readonly returning?: { path: string; restore: (button: HTMLButtonElement | null) => void } | undefined;
  readonly onOpenFile?: (path: string) => void;
}

/** UI-121/133/157/159: bounded file disclosure and explicit contextual Preview. */
export function DeliveredFilesCard({
  delivery,
  onOpenPreview,
  onOpenFile,
  returning,
}: DeliveredFilesCardProps) {
  const review = useContext(OpenAssetReview);
  const source = delivery.output;
  const model = delivery.files.find(path => /\.glb$/iu.test(path) && !/(^|\/)godot\/model\.glb$/iu.test(path))
    ?? delivery.files.find(path => /\.glb$/iu.test(path));
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(() => returning !== undefined &&
    delivery.files.indexOf(returning.path) >= (delivery.filePreview?.collapsedFiles.length ?? COLLAPSED_FILE_LIMIT));
  const fileListId = useId();
  const names = useMemo(() => new Set(delivery.files), [delivery.files]);
  if (delivery.files.length === 0 && !delivery.filesUnavailable) return null;
  // Older services have the same authoritative ordered list, without card counts.
  // Slicing is presentation-only; never deduplicate, reorder or invent totals here.
  const collapsed = delivery.filePreview?.collapsedFiles ?? delivery.files.slice(0, COLLAPSED_FILE_LIMIT);
  const visible = expanded ? delivery.files : collapsed;
  const hasMore = delivery.files.length > collapsed.length;
  const moreFileCount = delivery.filePreview?.moreFileCount;
  const listIsPartial = delivery.filePreview === undefined
    ? delivery.fileCount > delivery.files.length
    : delivery.filePreview.omittedFileCount > 0;
  const countLabel = delivery.filesUnavailable ? "Output submitted" : `${delivery.fileCount} ${delivery.fileCount === 1 ? "file" : "files"} saved in Output`;

  return (
    <section
      className="delivered-files-card"
      aria-label={`Delivery summary for ${delivery.title}`}
    >
      <header>
        <button
          type="button"
          className="delivered-files-card__toggle"
          aria-expanded={open}
          aria-controls={fileListId}
          aria-label={`${countLabel}, ${open ? "collapse" : "expand"} file preview`}
          onClick={() => setOpen((current) => !current)}
        >
          <strong>{countLabel}</strong>
          <FactoryIcon name="chevronDown" size={16} />
        </button>
        {review && model && source && <button className="delivered-files-card__open" type="button"
          onClick={() => review({ ...source, path: model })}>Review in 3D</button>}
        {onOpenPreview !== undefined && <button
          type="button"
          className="delivered-files-card__open"
          aria-label="Open Preview"
          onClick={onOpenPreview}
        >
          <FactoryIcon name="preview" size={16} />
          <span>Preview</span>
        </button>}
      </header>
      <div id={fileListId} hidden={!open} className="delivered-files-card__files">
        {delivery.filesUnavailable && <p>The file list was not recorded for this submission.</p>}
        <ul>
          {visible.map((path) => {
            const label = displayOutputPath(path);
            const recipe = studioRecipeForFile(path);
            const root = recipe?.slice(0, recipe.lastIndexOf("/") + 1);
            const reviewPath = recipe ?? path;
            // A partial projection can omit companions. The service checks the complete sealed manifest.
            const bundle = root && names.has(reviewPath) && (listIsPartial || names.has(root + "index.html") ||
              (names.has(root + "model.stl") && names.has(root + "drawing.svg")));
            const format = !recipe || bundle ? reviewFormat(reviewPath) : undefined;
            // Audio and 3D are available only in the sealed review viewer. The general preview rejects them.
            const openFile = review && source && (format?.kind === "model3d" || format?.kind === "audio")
              ? () => review({ ...source, path }) : onOpenFile;
            const content = <>
              <FactoryIcon name="file" size={15} />
              <code dir="rtl"><bdi dir="auto">{label}</bdi></code>
            </>;
            return <li key={path} title={label}>
              {openFile === undefined ? <span>{content}</span> :
                <button type="button" ref={returning?.path === path ? returning.restore : undefined}
                  aria-label={`Open ${label}`} onClick={() => openFile(path)}>
                  {content}
                </button>}
              {review && source && format && format.kind !== "model3d" && <button type="button" className="delivered-files-card__review"
                aria-label={(recipe ? "Review recipe for " : "Review ") + label}
                onClick={() => review({ ...source, path: reviewPath })}>{recipe ? "Review recipe" : "Review"}</button>}
            </li>;
          })}
        </ul>
        {hasMore && (
          <button
            type="button"
            className="delivered-files-card__more"
            aria-expanded={expanded}
            aria-controls={fileListId}
            onClick={() => setExpanded((current) => !current)}
          >
            <span>{expanded ? "Show fewer files" : moreFileCount === undefined ? "View more files" :
              `View ${moreFileCount} more ${moreFileCount === 1 ? "file" : "files"}`}</span>
            <FactoryIcon name="chevronDown" size={16} />
          </button>
        )}
        {listIsPartial && <p className="delivered-files-card__limited">
          Additional files are not shown in this card.
        </p>}
      </div>
    </section>
  );
}

/** Shorten only the visible Output path; file-opening callbacks retain the original projected path. */
export function displayOutputPath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+/gu, "/");
  if (/^output\//iu.test(normalized)) return normalized.slice("output/".length);
  const outputBoundary = normalized.toLowerCase().lastIndexOf("/output/");
  if (outputBoundary >= 0) {
    return normalized.slice(outputBoundary + "/output/".length);
  }
  const segments = normalized.split("/").filter(Boolean);
  return segments.slice(-3).join("/") || path;
}
