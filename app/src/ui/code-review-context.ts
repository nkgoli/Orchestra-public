/** A fresh in-memory draft collection per authenticated project view. No source or notes in browser storage. */
import { createContext } from "react";
import type { GitChangeReference } from "../core/project-git-changes.js";
import type { ReviewDraft } from "./CodeFeedback.js";

export interface ReviewScope {
  readonly projectId: string;
  readonly changes: readonly GitChangeReference[] | undefined;
  readonly drafts: Map<string, ReviewDraft>;
  readonly send: ((message: string) => Promise<boolean>) | undefined;
  readonly open: (change: GitChangeReference, path?: string) => void;
}

export const CodeReviewContext = createContext<ReviewScope | undefined>(undefined);
