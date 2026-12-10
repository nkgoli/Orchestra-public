/** REQ-1/FR-COST-003: shared usage-dashboard wire types for the client. */
export type {
  UsageDashboardProjection,
  UsageSummary,
  UsageTrendBucket,
  UsageProviderBreakdown,
  UsageModelBreakdown,
  UsageProviderAccount,
  UsageComparison,
  UsageWorkBreakdown,
  UsagePhaseBreakdown,
  UsageProfileBreakdown,
  CostProvenance,
} from "@orchestra/schemas/wire/usage";

/** Dashboard time ranges exposed to the client. */
export type UsageRange = "24h" | "7d" | "30d" | "all";
