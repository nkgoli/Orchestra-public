/** Defines revision-bound static and supervised Node previews. Lifecycle observations and ephemeral browser capabilities stay separate from process-launch declarations. */
/** Names preparation, process startup, readiness probing and terminal preview states. */
export type DeliveryPreviewLifecycle =
  | "absent"
  | "preparing"
  | "starting"
  | "probing"
  | "ready"
  | "stopped"
  | "failed";

/** Carries ordered preview lifecycle or stderr entries for its dedicated view, not operational diagnostics. */
export interface DeliveryPreviewLog {
  readonly sequence: number;
  readonly observedAt: string;
  readonly stream: "lifecycle" | "stderr";
  readonly message: string;
}

/** Selects an existing package script and readiness route without accepting an arbitrary launch command. */
export interface NodeWebDeliveryPreviewDeclaration {
  readonly kind: "nodeWeb";
  /** Root-relative package directory; `.` selects the accepted output root. */
  readonly packageRoot: string;
  /** Name of one script already declared by the accepted package manifest. */
  readonly packageScript: string;
  readonly initialRoute: string;
  readonly readinessPath: string;
  readonly expectedStatusClass: 2 | 3;
}

/** Identifies the generated static output directory and its direct HTML entry point. */
export interface StaticWebDeliveryPreviewDeclaration {
  readonly kind: "staticWeb";
  /** Root-relative directory containing the generated static application. */
  readonly outputRoot: string;
  /** A bounded HTML filename directly beneath the declared output root. */
  readonly entryPoint: string;
}

/** Binds the published preview to an output revision and, for Node, its effective strong isolation. */
export type DeliveryPreviewDescriptor =
  | {
      readonly kind: "staticWeb";
      readonly entryPoint: string;
      readonly outputRevision: string;
    }
  | (NodeWebDeliveryPreviewDeclaration & {
      readonly outputRevision: string;
      readonly effectiveIsolationProfile:
        | "containerStrong"
        | "microvmHardened";
      readonly isolationMechanism: string;
    });

/** Reports one project preview generation with its current descriptor, files and optional capability URL. */
export interface DeliveryPreviewProjection {
  readonly projectId: string;
  readonly state: DeliveryPreviewLifecycle;
  readonly sessionGeneration: number;
  readonly descriptor?: DeliveryPreviewDescriptor;
  /** Ephemeral capability URL, returned only over authenticated loopback. */
  readonly url?: string;
  readonly files: readonly string[];
  readonly logs: readonly DeliveryPreviewLog[];
  readonly reasonCode?: string;
  readonly diagnosticId?: string;
}

/** Retains the supervised preview port, isolation evidence and eventual exit outcome. */
export interface NodeWebPreviewRuntimeSession {
  readonly port: number;
  readonly effectiveIsolationProfile:
    | "containerStrong"
    | "microvmHardened";
  readonly isolationMechanism: string;
  readonly exited: Promise<{
    readonly reasonCode: string;
    readonly statusCode?: number;
  }>;
  /** Stops the supervised process belonging to this preview session. */
  stop(): Promise<void>;
}

/**
 * Strong, release-owned process boundary for one admitted Node preview.
 *
 * Implementations select the packaged private Node runtime and enforce isolation;
 * the descriptor never supplies an executable, argv, port, or environment map.
 */
export interface NodeWebPreviewRuntimePort {
  /** Starts the admitted package script using the release-owned runtime and requested readiness path. */
  start(input: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly outputRoot: string;
    readonly packageRoot: string;
    readonly packageScript: string;
    readonly readinessPath: string;
  }): Promise<NodeWebPreviewRuntimeSession>;
}

/**
 * ADR-482: a Task's own Preview, beside the project's. It belongs to the attempt that published it, never replaces the
 * project Preview or another Task's, and stops when that attempt ends. Both identities come from the bridge grant.
 */
export interface DeliveryPreviewTaskScope {
  /** Optional service-only identity of a verified feature build. Never supplied by the agent. */
  readonly featureBuild?: { readonly sharedCheckout: string; readonly revision: string };
  readonly workItemId: string;
  readonly attemptId: string;
}

/** Consumer-owned lifecycle boundary implemented by managed preview adapters. */
export interface DeliveryPreviewSupervisorPort {
  /** Reads the current preview projection, or a Task's own (ADR-482), without starting or changing the session. */
  observe(projectId: string, task?: DeliveryPreviewTaskScope): DeliveryPreviewProjection;
  /** Publishes the declared static output from the service-selected source workspace. */
  publishStaticWeb(
    projectId: string,
    declaration: StaticWebDeliveryPreviewDeclaration,
    /** Trusted attempt workspace selected by Orchestra, never agent input. */
    sourceRoot?: string,
    /** ADR-482: publish as this Task's own Preview instead of the project's. */
    task?: DeliveryPreviewTaskScope,
  ): Promise<DeliveryPreviewProjection>;
  /** Publishes a Node preview declaration from the service-selected source workspace. */
  publishNodeWeb(
    projectId: string,
    declaration: NodeWebDeliveryPreviewDeclaration,
    /** Trusted attempt workspace selected by Orchestra, never agent input. */
    sourceRoot?: string,
    /** ADR-482: publish as this Task's own Preview instead of the project's. */
    task?: DeliveryPreviewTaskScope,
  ): Promise<DeliveryPreviewProjection>;
  /** ADR-482: stop and forget every Task Preview the attempt published, when its bridge grant ends. */
  stopAttempt(attemptId: string): Promise<void>;
  /** ADR-482: stop and forget every Task Preview of a project being deleted; the project Preview keeps `stop`. */
  stopProjectTasks(projectId: string): Promise<void>;
  /** Starts the project's published preview and returns its lifecycle projection. */
  start(projectId: string): Promise<DeliveryPreviewProjection>;
  /** Replaces the running preview session using the published declaration. */
  restart(projectId: string): Promise<DeliveryPreviewProjection>;
  /** Stops the project preview while retaining a projection of the stopped state. */
  stop(projectId: string): Promise<DeliveryPreviewProjection>;
  /** Releases supervisor-owned preview sessions during shutdown. */
  close(): Promise<void>;
}
