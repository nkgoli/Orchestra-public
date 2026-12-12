/** FR-COST-003/REQ-1: durable, content-free provider usage telemetry. Records are append-only measurements; aggregation is a read model over them. */
import type { UsageTelemetryRecord } from "../domain/index.js";

/** Append one normalized measurement. Duplicate ids are idempotent no-ops. */
export interface UsageTelemetryStorePort {
  append(record: UsageTelemetryRecord): void;
  /** All measured turns for this project since local accounting was installed. No task/assignment filter. */
  projectSpend(tenantId: string, projectId: string): { tokens: number; microUsd: number; unpriced: number };
  /** Read measurements for one project within an optional inclusive lower time bound. */
  read(request: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly since?: string;
  }): Promise<readonly UsageTelemetryRecord[]>;
  /** ADR-256: read every measurement attributed to one Task, oldest first. */
  readTask(request: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly taskId: string;
  }): Promise<readonly UsageTelemetryRecord[]>;
  /** Delete all measurements for a project, used when the project is removed. */
  deleteProject(tenantId: string, projectId: string): void;
  close(): void;
}
