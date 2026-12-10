/** Typed decision action vocabularies. Parsers and services enforce per-kind semantics, versions and execution grants (ADR-270: no structured-output schema remains). */
import type { ManagerConsultationAction, ManagerPlanAction } from "../../ports/index.js";

export const MANAGER_REQUIREMENT_ACTION_KINDS = [
  "create",
  "revise",
  "propose",
  "withdraw",
] as const;

export const MANAGER_CONSULTATION_ACTION_KINDS = [
  "startConsultation",
  // ADR-154: parser compatibility only; never advertise this retired action.
  "startPlanningStudio",
] as const satisfies readonly ManagerConsultationAction["action"][];

export const MANAGER_PLAN_ACTION_KINDS = [
  "propose",
  "revise",
  "materialize",
] as const satisfies readonly ManagerPlanAction["action"][];
