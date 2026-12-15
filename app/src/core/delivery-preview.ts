/** Describe the service-owned Preview session, descriptor and lifecycle command port; ready server state is separate from native document readiness. */
export type DeliveryPreviewState =
  | "absent"
  | "preparing"
  | "starting"
  | "probing"
  | "ready"
  | "stopped"
  | "failed";

/** Bind Preview data to a project and session generation, with output provenance and optional failure coordinates. */
export interface DeliveryPreviewProjection {
  readonly projectId: string;
  readonly state: DeliveryPreviewState;
  readonly sessionGeneration: number;
  readonly descriptor?:
    | {
        readonly kind: "staticWeb";
        readonly entryPoint: string;
        readonly outputRevision: string;
      }
    | {
        readonly kind: "nodeWeb";
        readonly packageRoot: string;
        readonly packageScript: string;
        readonly initialRoute: string;
        readonly readinessPath: string;
        readonly expectedStatusClass: 2 | 3;
        readonly outputRevision: string;
        readonly effectiveIsolationProfile:
          | "containerStrong"
          | "microvmHardened";
        readonly isolationMechanism: string;
      };
  readonly url?: string;
  readonly files: readonly string[];
  readonly logs: readonly {
    readonly sequence: number;
    readonly observedAt: string;
    readonly stream: "lifecycle" | "stderr";
    readonly message: string;
  }[];
  readonly reasonCode?: string;
  readonly diagnosticId?: string;
}

/** Client-side use-case boundary for the service-owned preview lifecycle. */
export interface DeliveryPreviewClientPort {
  observe(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<DeliveryPreviewProjection>;
  /** Reconcile the newest verified submission when opening an already running Preview. */
  latest?(projectId: string): Promise<DeliveryPreviewProjection>;
  start(projectId: string): Promise<DeliveryPreviewProjection>;
  /** Open only the submitted web bundle of the named pending phase review. */
  review?(projectId: string, approvalId: string): Promise<DeliveryPreviewProjection>;
  restart(projectId: string): Promise<DeliveryPreviewProjection>;
  stop(projectId: string): Promise<DeliveryPreviewProjection>;
  /** ADR-498: the running page at the pane's size and the path the WebView shows, drawn once with the elements a person can point at. */
  snapshot?(projectId: string, request: { readonly width: number; readonly height: number; readonly path?: string }, signal?: AbortSignal):
    Promise<import("./pointing.js").PreviewSnapshot>;
}
