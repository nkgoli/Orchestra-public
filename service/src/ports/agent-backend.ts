/** Provider-neutral execution port shared by ACP and other admitted backends. Requests carry Orchestra authority; provider sessions remain execution state rather than Task ownership. */
import type {
  AgentCapability,
  AgentEvent,
  AgentInput,
  AgentSession,
  AgentTaskRequest,
  AgentTaskBinding,
  BackendHealth,
} from "../domain/index.js";

/**
 * Provider-neutral execution boundary owned by Orchestra (FR-RUNTIME-001).
 * Implementations keep provider and harness protocols behind this port.
 */
export interface AgentBackend {
  /** Observe transport availability without starting a Task. */
  health(): Promise<BackendHealth>;
  /** Advertise supported runtime operations and model capabilities for explicit selection. */
  capabilities(): Promise<readonly AgentCapability[]>;

  /** Start the exact bound request under its admitted manifest and receipt. */
  start(request: AgentTaskRequest): Promise<AgentSession>;
  /**
   * ADR-393: the native conversation this binding's turns run in, as a digest that changes exactly when the runtime replaces
   * the conversation. With `open`, the conversation is opened or reused first, without a model turn; otherwise the identity
   * last observed is returned. Backends without native conversations omit this, and their sessions keep sending context deltas.
   */
  conversationIdentity?(input: { readonly binding: AgentTaskBinding; readonly cwd: string; readonly open?: boolean }): Promise<string | undefined>;
  /** Reattach an already accepted turn; never sends a replacement prompt. */
  recover?(
    binding: AgentTaskBinding,
    expectedRequestId?: string,
  ): Promise<
    | {
        readonly session: AgentSession;
        readonly request: AgentTaskRequest;
        readonly input?: AgentInput;
      }
    | undefined
  >;
  /** Deliver a receipt-bound input to an existing execution session. */
  send(sessionId: string, input: AgentInput): Promise<void>;
  /** Native-only steering; false is a definite non-injection suitable for ordinary FIFO admission. */
  trySteer?(sessionId: string, input: AgentInput): Promise<boolean>;
  /** Stream provider-neutral observations for the identified execution. */
  events(sessionId: string): AsyncIterable<AgentEvent>;
  /** Explicit delivery observations exclude preparatory activity; absent support keeps legacy activity acknowledgement. */
  inputDeliveryMode?(sessionId: string): "explicit" | "activity";

  /** Request cancellation of execution without independently settling its durable Task. */
  cancel(sessionId: string): Promise<void>;
  /** Resume retained backend execution where supported, preserving its session identity. */
  resume(sessionId: string): Promise<AgentSession>;
  /** Release the backend session and its transport resources. */
  close(sessionId: string): Promise<void>;
}
