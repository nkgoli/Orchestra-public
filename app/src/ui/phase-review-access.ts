/** Workspace navigation available to the same phase review in Progress and Chat. */
import { createContext } from "react";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import type { DeliveryPreviewClientPort } from "../core/delivery-preview.js";
import type { SubmittedOutputReference } from "../core/project-output.js";
import type { ProjectArtifactCitation } from "../core/workspace-tabs.js";

export const PhaseReviewAccess = createContext<{
  readonly projectId: string;
  readonly game: boolean;
  readonly client?: DeliveryPreviewClientPort | undefined;
  readonly openPreview: () => void;
  readonly deliveries: readonly ProjectDeliverySummaryProjection[];
  readonly openFile: (path: string, attempt?: string, output?: SubmittedOutputReference) => void;
  readonly openArtifact?: ((citation: ProjectArtifactCitation) => void) | undefined;
} | undefined>(undefined);
