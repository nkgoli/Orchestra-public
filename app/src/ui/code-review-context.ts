/** A session cache per authorized project. Only encrypted recovery records leave memory. */
import { createContext } from "react";
import type { GitChangeReference } from "../core/project-git-changes.js";
import type { ReviewDraft } from "./CodeFeedback.js";
import type { ReviewArchive } from "./review-archive.js";

export interface ReviewCache {
  readonly drafts: Map<string, ReviewDraft>;
  readonly archive?: ReviewArchive;
}
export const ReviewCacheContext = createContext<ReviewCache | undefined>(undefined);

export interface ReviewScope extends ReviewCache {
  readonly projectId: string;
  readonly changes: readonly GitChangeReference[] | undefined;
  readonly send: ((message: string) => Promise<boolean>) | undefined;
  readonly open: (change: GitChangeReference, path?: string) => void;
}

export const CodeReviewContext = createContext<ReviewScope | undefined>(undefined);
