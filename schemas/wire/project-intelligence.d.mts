/** PM-125/MEM-101. This view is descriptive only. No Task mutation or executable instructions. */
export interface KnowledgeFact {
  readonly topic: "architecture" | "decision" | "convention" | "issue";
  readonly source: string;
  readonly detail: string;
  readonly standing: "recorded" | "accepted" | "verified" | "unverified" | "disputed";
}
export interface PlanningItem {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly group: "active" | "together" | "after" | "inspect";
  readonly reason: string;
}
export interface ProjectIntelligenceView {
  readonly projectId: string;
  readonly observedAt: string;
  readonly facts: readonly KnowledgeFact[];
  readonly omittedFacts: number;
  readonly plan: {
    readonly active: boolean;
    readonly limit: number;
    readonly running: number;
    readonly queued: number;
    readonly items: readonly PlanningItem[];
    readonly omitted: number;
    readonly incomplete: boolean;
  };
}
export function parseProjectIntelligence(value: unknown, projectId: string): ProjectIntelligenceView;
