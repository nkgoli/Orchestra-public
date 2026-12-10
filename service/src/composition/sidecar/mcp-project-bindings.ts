/** Keep initial direct MCP descriptors stable; live MCP tools independently read current Settings (ADR-456). */
import type { McpConnectionService } from "../../application/index.js";
import type { McpConfiguration } from "../../domain/index.js";
import type { OperationalDiagnosticsPort } from "../../ports/index.js";

/** A resumed process binds once before preparing any runtime; edits apply next start. */
export class McpProjectBindings {
  private readonly snapshots = new Map<string, Promise<McpConfiguration>>();
  /** Bind snapshots to the Settings owner and optional content-free diagnostic sink. */
  constructor(
    private readonly settings: McpConnectionService,
    private readonly authority: { tenantId: string; subjectId: string },
    private readonly diagnostics?: OperationalDiagnosticsPort,
  ) {}
  /** Share an in-flight load across starts; evict failed loads so a later activation can retry. */
  async start(projectId: string): Promise<void> {
    if (!this.snapshots.has(projectId)) {
      const pending = this.settings
        .load({ ...this.authority, correlationId: projectId })
        .then(async (configuration) => {
          await this.diagnostics
            ?.record({
              severity: "info",
              subsystem: "toolGateway",
              code: "MCP_PROJECT_CONFIGURATION_APPLIED",
              stage: "configuration",
              outcome: "succeeded",
              projectId,
              correlationId: projectId,
              counters: {
                configurationVersion: configuration.version,
                connections:
                  configuration.connections.filter((entry) => entry.enabled).length +
                  (configuration.bundledServers ?? []).filter((entry) => entry.enabled).length,
              },
            })
            .catch(() => undefined);
          return configuration;
        });
      this.snapshots.set(projectId, pending);
      void pending.catch(() => {
        if (this.snapshots.get(projectId) === pending) this.snapshots.delete(projectId);
      });
    }
    await this.snapshots.get(projectId);
  }
  /** Invalidate the project snapshot at its explicit lifecycle boundary. */
  forget(projectId: string): void {
    this.snapshots.delete(projectId);
  }
  /** Return a copy of an activated snapshot; reads must not implicitly activate a project. */
  async get(projectId: string): Promise<McpConfiguration> {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) throw Object.assign(new Error("MCP_PROJECT_NOT_STARTED"), { statusCode: 409 });
    return structuredClone(await snapshot);
  }
}
