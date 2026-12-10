/**
 * ADR-419: sign the person in to, or out of, Codex or Claude Code through the agent's own ACP connector. The runtime
 * host's sign-in entry runs with the installed program discovery found and the same minimal environment as a turn;
 * the connector opens the system browser itself. Only bounded codes come back.
 *
 * The entry is not put in a kill-on-close Job Object as turns are: a browser the connector starts would be a child of
 * that job and close when the sign-in ends. The entry stops its own connector instead, when it ends, is cancelled or
 * loses this process.
 */
import { access, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  AGENT_SIGN_IN_FAILURE_CODES,
  AgentSignInError,
  type AgentSignInFailureCode,
  type AgentSignInPort,
  type AgentSignInRuntimeKind,
} from "../../ports/index.js";
import {
  AcpRuntimeHostClientError,
  StdioAcpRuntimeHostClient,
  type AcpRuntimeHostClientPort,
  type StdioAcpRuntimeHostClientOptions,
} from "./acp-runtime-host-client.js";
import { managedAcpRuntimeEnvironment } from "./managed-acp-runtime-host.js";

const AGENTS = {
  "codex-cli": { agent: "codex", connector: "codex-acp" },
  "claude-code-cli": { agent: "claude", connector: "claude-agent-acp" },
} as const;
const START_TIMEOUT_MS = 60_000;

export interface ManagedAcpAgentSignInOptions {
  readonly runtimeRoot: string;
  readonly nodeExecutable: string;
  readonly dataRoot: string;
  readonly parentEnvironment: Readonly<Record<string, string | undefined>>;
  /** The installed program discovery found for the agent, signed in or not, read when an operation starts; undefined is not installed. */
  readonly executable: (runtimeKind: AgentSignInRuntimeKind) => Promise<string | undefined> | string | undefined;
  readonly verifyPackage?: () => Promise<void> | void;
  readonly createClient?: (options: StdioAcpRuntimeHostClientOptions) => AcpRuntimeHostClientPort;
  readonly startTimeoutMs?: number;
}

/** Starts the sign-in entry for one operation per call and stops it, with its connector, afterwards. */
export class ManagedAcpAgentSignIn implements AgentSignInPort {
  readonly #options: ManagedAcpAgentSignInOptions;

  constructor(options: ManagedAcpAgentSignInOptions) {
    if (![options.runtimeRoot, options.nodeExecutable, options.dataRoot].every((path) => isAbsolute(path))) {
      throw new Error("AGENT_SIGN_IN_CONFIGURATION_INVALID");
    }
    this.#options = options;
  }

  async signIn(runtimeKind: AgentSignInRuntimeKind, signal: AbortSignal): Promise<void> {
    await this.#run(runtimeKind, "auth.signIn", signal);
  }

  async signOut(runtimeKind: AgentSignInRuntimeKind): Promise<void> {
    await this.#run(runtimeKind, "auth.signOut");
  }

  async #run(runtimeKind: AgentSignInRuntimeKind, method: "auth.signIn" | "auth.signOut", signal?: AbortSignal): Promise<void> {
    const binding = AGENTS[runtimeKind];
    if (binding === undefined) throw new AgentSignInError(method === "auth.signIn" ? "AGENT_SIGN_IN_UNAVAILABLE" : "AGENT_SIGN_OUT_UNAVAILABLE");
    const executable = await Promise.resolve(this.#options.executable(runtimeKind)).catch(() => undefined);
    if (executable === undefined || !isAbsolute(executable)) throw new AgentSignInError("AGENT_NOT_INSTALLED");
    // A function, so the checks after each await see the signal as it is then.
    const stopped = (): boolean => signal?.aborted === true;
    if (stopped()) throw abortError(signal);
    const runtimeEntry = join(this.#options.runtimeRoot, "orchestra-runtime-host", "sign-in.js");
    const adapterEntry = join(this.#options.runtimeRoot, "node_modules", "@agentclientprotocol", binding.connector, "dist", "index.js");
    const root = join(this.#options.dataRoot, "acp-runtime", "sign-in", binding.agent);
    try {
      await this.#options.verifyPackage?.();
      await Promise.all([this.#options.nodeExecutable, runtimeEntry, adapterEntry, executable].map((path) => access(path)));
      await mkdir(root, { recursive: true });
    } catch {
      throw new AgentSignInError("AGENT_CONNECTOR_FAILED");
    }
    const environment = {
      ...managedAcpRuntimeEnvironment(this.#options.parentEnvironment, false,
        binding.agent === "codex" ? { codexExecutable: executable } : { claudeCodeExecutable: executable }),
      ORCHESTRA_ACP_ADAPTER_ENTRY: adapterEntry,
    };
    const clientOptions: StdioAcpRuntimeHostClientOptions = {
      executable: this.#options.nodeExecutable,
      runtimeEntry,
      agent: binding.agent,
      stateDir: join(root, "state"),
      cwd: root,
      environment,
      workspaceAccess: "readOnly",
    };
    const client = this.#options.createClient?.(clientOptions) ?? new StdioAcpRuntimeHostClient(clientOptions);
    const stop = () => { void client.close().catch(() => undefined); };
    try {
      const health = await withTimeout(client.request<{ readonly ready?: unknown }>("health", {}),
        this.#options.startTimeoutMs ?? START_TIMEOUT_MS);
      if (health?.ready !== true) throw new AgentSignInError("AGENT_CONNECTOR_FAILED");
      if (stopped()) throw abortError(signal);
      signal?.addEventListener("abort", stop, { once: true });
      await client.request(method, {});
    } catch (error) {
      if (stopped()) throw abortError(signal);
      throw new AgentSignInError(failureCode(error, method));
    } finally {
      signal?.removeEventListener("abort", stop);
      await client.close().catch(() => undefined);
    }
  }
}

/** The bounded code a stopped sign-in reports: expired when the service's bound ended it, cancelled otherwise. */
function abortError(signal: AbortSignal | undefined): AgentSignInError {
  return new AgentSignInError(signal?.reason === "expired" ? "AGENT_SIGN_IN_EXPIRED" : "AGENT_SIGN_IN_CANCELLED");
}

/** Keep the entry's own code when it is one of the bounded codes; anything else is the operation's failure. */
function failureCode(error: unknown, method: "auth.signIn" | "auth.signOut"): AgentSignInFailureCode {
  if (error instanceof AgentSignInError) return error.code;
  const reason = error instanceof AcpRuntimeHostClientError ? error.reasonCode : undefined;
  if (reason === "ACP_RUNTIME_HOST_START_TIMEOUT") return "AGENT_CONNECTOR_TIMEOUT";
  if (reason === "AGENT_SIGN_IN_CONFIGURATION_INVALID" || reason === "METHOD_UNSUPPORTED") return "AGENT_CONNECTOR_FAILED";
  return (AGENT_SIGN_IN_FAILURE_CODES as readonly string[]).includes(reason ?? "")
    ? reason as AgentSignInFailureCode
    : reason === undefined || reason === "TRANSPORT_FAILURE" || reason === "PROTOCOL_FAILURE"
      ? "AGENT_CONNECTOR_FAILED"
      : method === "auth.signIn" ? "AGENT_SIGN_IN_FAILED" : "AGENT_SIGN_OUT_FAILED";
}

/** Bound the entry's start; the caller closes the client. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true, "ACP_RUNTIME_HOST_START_TIMEOUT")), timeoutMs);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
