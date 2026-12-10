/** Remote worker control transport using authenticated pairing handshakes and ordered AES-GCM frames. It carries provider-neutral commands, events and package bytes; current route authority is checked independently of peer authentication. */
// P9-12 — encrypted, mutually authenticated provider-neutral AgentBackend transport.

import {
  createHash,
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";

import {
  AgentBackendError,
  type AgentEvent,
  type AgentTaskRequest,
  type AgentTaskBinding,
  type RemoteProjectContextGrant,
  type RemoteProjectPackageManifest,
  type RemoteResultPackageManifest,
  type RemoteResultPackageSubmission,
} from "../../domain/index.js";
import type {
  AgentBackend,
  RemoteAgentBackendCommand,
  RemoteAgentBackendResponse,
  RemoteAgentBackendRoute,
  RemoteAgentBackendTransportPort,
  RemoteWorkerMaterializedFile,
  RemoteWorkerResultWorkspacePort,
} from "../../ports/index.js";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const BRIDGE_POLL_WAIT_MS = 1_000;
import type {
  RemoteBridgeRequest,
  RemoteBridgeResponse,
} from "./remote-worker-bridge-proxy.js";
import type {
  RemoteWorkerResultCollectionRequest,
  RemoteWorkerResultCollector,
} from "./remote-worker-result-sealer.js";

const PROTOCOL = "orchestra.remote-agent.secure-tcp.v2";
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_PREAUTH_FRAME_BYTES = 64 * 1024;
const MAX_PREAUTH_CONNECTIONS = 32;
const HANDSHAKE_WINDOW_MS = 60_000;

export interface SecureRemoteAgentEndpoint {
  readonly host: string;
  readonly port: number;
  readonly originPeerId: string;
  readonly workerPeerId: string;
  readonly credentialId?: string;
  readonly sharedSecret: Uint8Array;
}

export interface SecureRemoteAgentEndpointResolver {
  resolve(route: RemoteAgentBackendRoute): Promise<SecureRemoteAgentEndpoint>;
}

/** Authenticated connection identity; credentials rotate within one stable origin identity. */
export interface SecureRemoteAgentPrincipal {
  readonly originPeerId: string;
  readonly credentialId: string | null;
}

export interface SecureRemoteAgentWorkerServerOptions {
  readonly host: string;
  readonly port: number;
  /** Fixed credential retained for deterministic and compatibility compositions. */
  readonly originPeerId?: string;
  readonly workerPeerId: string;
  readonly sharedSecret?: Uint8Array;
  /** Installed composition resolves one native-vault credential per pairing ID. */
  readonly resolveCredential?: (
    originPeerId: string,
    credentialId: string,
  ) => Promise<Uint8Array | null>;
  readonly credentialAuthenticated?: (
    originPeerId: string,
    credentialId: string,
  ) => Promise<void>;
  readonly backend:
    | AgentBackend
    | ((route: RemoteAgentBackendRoute) => AgentBackend);
  readonly workspace?: Pick<RemoteWorkerResultWorkspacePort, "materializeProjectPackage">;
  readonly bridge?: {
    poll(
      route: RemoteAgentBackendRoute,
      waitMs: number,
    ): Promise<RemoteBridgeRequest | null>;
    complete(input: {
      readonly route: RemoteAgentBackendRoute;
      readonly requestId: string;
      readonly response: RemoteBridgeResponse;
    }): "completed" | "absent";
  };
  readonly result?: RemoteWorkerResultCollector;
  readonly releaseWorkspace?: (
    route: RemoteAgentBackendRoute,
  ) => Promise<void>;
  readonly digest?: (bytes: Uint8Array) => string;
  readonly verifyWorkspace?: (input: {
    readonly principal: SecureRemoteAgentPrincipal;
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly originSigningPublicKeyPem: string;
  }) => Promise<boolean>;
  readonly authorize: (input: {
    readonly principal: SecureRemoteAgentPrincipal;
    readonly route: RemoteAgentBackendRoute;
    readonly action:
      | RemoteAgentBackendCommand["kind"]
      | "events"
      | "workspaceProvision"
      | "workspaceRelease"
      | "bridge"
      | "resultCollect";
    readonly sessionId?: string;
    readonly request?: AgentTaskRequest;
  }) => Promise<"authorized" | "revoked">;
  readonly nowUnixMs?: () => number;
}

export interface SecureRemoteAgentWorkerServer {
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface SecureRemoteWorkspaceProvisionRequest {
  readonly route: RemoteAgentBackendRoute;
  readonly grant: RemoteProjectContextGrant;
  readonly projectPackage: RemoteProjectPackageManifest;
  readonly files: readonly RemoteWorkerMaterializedFile[];
  readonly originSigningPublicKeyPem: string;
}

export interface SecureRemoteWorkspaceProvisionResult {
  readonly workspaceId: string;
  readonly workspaceManifestSha256: string;
  readonly workspacePath: string;
}

export interface SecureRemoteBridgeRelayOptions {
  readonly route: RemoteAgentBackendRoute;
  readonly signal: AbortSignal;
  readonly handle: (request: RemoteBridgeRequest) => Promise<RemoteBridgeResponse>;
}

export interface SecureRemoteResultCollection {
  readonly manifest: RemoteResultPackageManifest;
  readonly submission: RemoteResultPackageSubmission;
  readonly chunks: ReadonlyMap<string, Uint8Array>;
}

/** Expose stable handshake, framing and remote protocol failures without peer payloads. */
export class SecureRemoteAgentTransportError extends Error {
  override readonly name = "SecureRemoteAgentTransportError";
  readonly code: string;

  /** Preserve the stable transport failure code on the typed error. */
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Open authenticated remote control connections for commands, event replay, workspace transfer and bridge relay. */
export class SecureTcpRemoteAgentBackendTransport implements RemoteAgentBackendTransportPort {
  readonly #endpoints: SecureRemoteAgentEndpointResolver;
  readonly #nowUnixMs: () => number;

  /** Inject endpoint credential resolution and the clock used to timestamp client handshakes. */
  constructor(
    endpoints: SecureRemoteAgentEndpointResolver,
    options: { readonly nowUnixMs?: () => number } = {},
  ) {
    this.#endpoints = endpoints;
    this.#nowUnixMs = options.nowUnixMs ?? Date.now;
  }

  /** Send one command envelope and require exactly one response; this layer does not automatically replay a failed invocation. */
  async invoke(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly commandId: string;
    readonly idempotencyKey: string;
    readonly command: RemoteAgentBackendCommand;
  }): Promise<RemoteAgentBackendResponse> {
    let response: RemoteAgentBackendResponse | null = null;
    await this.#exchange(input.route, {
      type: "invoke",
      route: input.route,
      commandId: input.commandId,
      idempotencyKey: input.idempotencyKey,
      command: input.command,
    }, async (message) => {
      if (message.type !== "response" || response !== null) fail("REMOTE_AGENT_RESPONSE_INVALID");
      response = message.response;
      return true;
    });
    if (response === null) fail("REMOTE_AGENT_RESPONSE_MISSING");
    return response;
  }

  /** Validate the package, send its declared chunks over one channel, and require a materialization receipt before closing the connection. */
  async provisionWorkspace(
    input: SecureRemoteWorkspaceProvisionRequest,
  ): Promise<SecureRemoteWorkspaceProvisionResult> {
    validateWorkspaceProvisionRequest(input);
    const connection = await this.#open(input.route);
    try {
      await writeFrame(connection.socket, encrypt(connection.channel, "origin", 1, {
        type: "workspaceBegin",
        route: input.route,
        grant: input.grant,
        projectPackage: input.projectPackage,
        originSigningPublicKeyPem: input.originSigningPublicKeyPem,
      } satisfies ClientRequest));
      // Listen during upload so an admission refusal stops the transfer at once.
      const receive = connection.reader.read().then((bytes) => {
        const response = decrypt<ServerMessage>(connection.channel, "worker", 1, parseEncrypted(bytes));
        if (response.type === "error") throw new AgentBackendError(response.error);
        if (response.type !== "workspaceProvisioned") fail("REMOTE_AGENT_WORKSPACE_RESPONSE_INVALID");
        return structuredClone(response.workspace);
      });
      // Transfer the declared content while the authenticated reply is being read.
      const send = async () => {
        let sequence = 2;
        const chunks = workspaceChunks(input);
        for (const [chunkSha256, bytes] of chunks) {
          await writeFrame(connection.socket, encrypt(connection.channel, "origin", sequence++, {
            type: "workspaceChunk",
            chunkSha256,
            bytes: Buffer.from(bytes).toString("base64"),
          } satisfies WorkspaceClientFrame));
        }
        await writeFrame(connection.socket, encrypt(connection.channel, "origin", sequence, {
          type: "workspaceEnd",
        } satisfies WorkspaceClientFrame));
      };
      const [, workspace] = await Promise.all([send(), receive]);
      return workspace;
    } finally {
      connection.socket.destroy();
    }
  }

  /** Read a result manifest and exactly its declared chunks, checking canonical encoding, size and digests; signature/policy validation occurs at origin reconstruction. */
  async collectResult(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly request: RemoteWorkerResultCollectionRequest;
  }): Promise<SecureRemoteResultCollection> {
    const connection = await this.#open(input.route);
    try {
      await writeFrame(connection.socket, encrypt(connection.channel, "origin", 1, {
        type: "resultCollect",
        route: input.route,
        request: input.request,
      } satisfies ClientRequest));
      let sequence = 1;
      const first = decrypt<ServerMessage>(
        connection.channel,
        "worker",
        sequence++,
        parseEncrypted(await connection.reader.read()),
      );
      if (first.type === "error") throw new AgentBackendError(first.error);
      if (first.type !== "resultBegin") fail("REMOTE_RESULT_RESPONSE_INVALID");
      const expected = new Set(
        first.manifest.entries.flatMap(({ chunkSha256 }) => chunkSha256),
      );
      const chunks = new Map<string, Uint8Array>();
      while (true) {
        const frame = decrypt<ServerMessage>(
          connection.channel,
          "worker",
          sequence++,
          parseEncrypted(await connection.reader.read()),
        );
        if (frame.type === "resultEnd") break;
        if (
          frame.type !== "resultChunk" ||
          !expected.has(frame.chunkSha256) ||
          chunks.has(frame.chunkSha256)
        ) fail("REMOTE_RESULT_CHUNK_INVALID");
        const bytes = decodeCanonicalBase64(frame.bytes);
        if (
          bytes.byteLength > first.manifest.chunkByteLimit ||
          sha256(bytes) !== frame.chunkSha256
        ) fail("REMOTE_RESULT_CHUNK_INVALID");
        chunks.set(frame.chunkSha256, bytes);
      }
      if (chunks.size !== expected.size) fail("REMOTE_RESULT_CONTENT_INCOMPLETE");
      return {
        manifest: structuredClone(first.manifest),
        submission: structuredClone(first.submission),
        chunks,
      };
    } finally {
      connection.socket.destroy();
    }
  }

  /** Revokes one exact worker-side Attempt workspace and its bridge capability. */
  async releaseWorkspace(route: RemoteAgentBackendRoute): Promise<void> {
    let released = false;
    await this.#exchange(route, {
      type: "workspaceRelease",
      route,
    }, async (message) => {
      if (message.type === "error") throw new AgentBackendError(message.error);
      if (message.type !== "workspaceReleased") {
        fail("REMOTE_AGENT_WORKSPACE_RELEASE_RESPONSE_INVALID");
      }
      released = true;
      return true;
    });
    if (!released) fail("REMOTE_AGENT_WORKSPACE_RELEASE_RESPONSE_MISSING");
  }

  /**
   * Origin-pumped bridge relay. The worker never learns the origin service URL
   * or bearer capability; it receives only the response to its exact queued
   * request over the authenticated encrypted lane.
   */
  async relayBridge(input: SecureRemoteBridgeRelayOptions): Promise<void> {
    while (!input.signal.aborted) {
      const request = await this.#pollBridge(input.route, BRIDGE_POLL_WAIT_MS, input.signal).catch((error) => {
        if (input.signal.aborted) return null;
        throw error;
      });
      if (request === null) continue;
      let response: RemoteBridgeResponse;
      try {
        response = await input.handle(request);
      } catch (error) {
        response = {
          statusCode: 503,
          contentType: "application/json",
          bodyBase64: Buffer.from(
            JSON.stringify({ error: { code: safeBridgeErrorCode(error) } }),
            "utf8",
          ).toString("base64"),
        };
      }
      await this.#completeBridge(input.route, request.requestId, response);
    }
  }

  /** Request one queued worker bridge call or idle result, binding cancellation to the open exchange. */
  async #pollBridge(
    route: RemoteAgentBackendRoute,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<RemoteBridgeRequest | null> {
    let result: RemoteBridgeRequest | null | undefined;
    await this.#exchange(route, {
      type: "bridgePoll",
      route,
      waitMs,
    }, async (message) => {
      if (message.type === "bridgeIdle") {
        result = null;
        return true;
      }
      if (message.type !== "bridgeRequest") {
        fail("REMOTE_AGENT_BRIDGE_RESPONSE_INVALID");
      }
      result = structuredClone(message.request);
      return true;
    }, signal);
    if (result === undefined) fail("REMOTE_AGENT_BRIDGE_RESPONSE_MISSING");
    return result;
  }

  /** Return the origin’s response for one worker request and require explicit bridge-completion acknowledgement. */
  async #completeBridge(
    route: RemoteAgentBackendRoute,
    requestId: string,
    response: RemoteBridgeResponse,
  ): Promise<void> {
    let accepted = false;
    await this.#exchange(route, {
      type: "bridgeComplete",
      route,
      requestId,
      response,
    }, async (message) => {
      if (message.type !== "bridgeCompleted") {
        fail("REMOTE_AGENT_BRIDGE_RESPONSE_INVALID");
      }
      accepted = true;
      return true;
    });
    if (!accepted) fail("REMOTE_AGENT_BRIDGE_RESPONSE_MISSING");
  }

  /** Stream encrypted event frames after the requested backend cursor and close the socket when iteration ends or fails. */
  async *events(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly sessionId: string;
    readonly afterSequence: number;
  }): AsyncIterable<AgentEvent> {
    const connection = await this.#open(input.route);
    try {
      await writeFrame(connection.socket, encrypt(connection.channel, "origin", 1, {
        type: "events",
        route: input.route,
        sessionId: input.sessionId,
        afterSequence: input.afterSequence,
      } satisfies ClientRequest));
      let sequence = 1;
      while (true) {
        const message = decrypt<ServerMessage>(
          connection.channel,
          "worker",
          sequence++,
          parseEncrypted(await connection.reader.read()),
        );
        if (message.type === "event") {
          yield structuredClone(message.event);
          continue;
        }
        if (message.type === "error") throw new AgentBackendError(message.error);
        if (message.type !== "end") fail("REMOTE_AGENT_EVENT_FRAME_INVALID");
        return;
      }
    } finally {
      connection.socket.destroy();
    }
  }

  /** Send one request, consume ordered encrypted responses until the callback finishes, and destroy the connection on completion or cancellation. */
  async #exchange(
    route: RemoteAgentBackendRoute,
    request: ClientRequest,
    receive: (message: ServerMessage) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted === true) fail("REMOTE_AGENT_BRIDGE_ABORTED");
    const connection = await this.#open(route);

    const abort = () => connection.socket.destroy(
      new SecureRemoteAgentTransportError("REMOTE_AGENT_BRIDGE_ABORTED"),
    );
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await writeFrame(connection.socket, encrypt(connection.channel, "origin", 1, request));
      let sequence = 1;
      while (true) {
        const message = decrypt<ServerMessage>(connection.channel, "worker", sequence, parseEncrypted(await connection.reader.read()));
        sequence += 1;
        if (await receive(message)) return;
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      connection.socket.destroy();
    }
  }

  /** Resolve the selected peer credential, prove both handshake identities, derive the channel key and lift the preauthentication frame limit. */
  async #open(route: RemoteAgentBackendRoute): Promise<{
    readonly socket: Socket;
    readonly reader: SocketFrameReader;
    readonly channel: Channel;
  }> {
    const endpoint = await this.#endpoints.resolve(route);
    validateEndpoint(endpoint, route);
    const socket = await openSocket(endpoint);
    const reader = new SocketFrameReader(socket, MAX_PREAUTH_FRAME_BYTES);
    try {
      const clientNonce = randomBytes(32);
      const issuedAtUnixMs = this.#nowUnixMs();
      const nonce = clientNonce.toString("base64");
      const credentialId = endpoint.credentialId ?? null;
      const hello: ClientHello = {
        protocol: PROTOCOL,
        originPeerId: endpoint.originPeerId,
        workerPeerId: endpoint.workerPeerId,
        credentialId,
        issuedAtUnixMs,
        nonce,
        proof: proof(endpoint.sharedSecret, ["client", endpoint.originPeerId, endpoint.workerPeerId, credentialId ?? "", String(issuedAtUnixMs), nonce]),
      };
      await writeFrame(socket, hello);
      const ack = parseServerHello(await reader.read());
      verifyServerHello(ack, endpoint, clientNonce);
      reader.setMaximumFrameBytes(MAX_FRAME_BYTES);
      socket.setTimeout(0);
      return {
        socket,
        reader,
        channel: secureChannel(endpoint.sharedSecret, clientNonce, decodeNonce(ack.nonce)),
      };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
}

/** Validate credential mode and bind a TCP listener with separate total and preauthentication connection ceilings. */
export async function startSecureRemoteAgentWorkerServer(
  options: SecureRemoteAgentWorkerServerOptions,
): Promise<SecureRemoteAgentWorkerServer> {
  validateServerOptions(options);
  let preauthConnections = 0;
  let closing: Promise<void> | undefined;
  const sockets = new Set<Socket>();
  const sessions = new Map<string, { readonly originPeerId: string; readonly route: string }>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (preauthConnections >= MAX_PREAUTH_CONNECTIONS) {
      socket.destroy();
      return;
    }
    preauthConnections += 1;
    let released = false;

    // Count each socket once until authentication finishes or setup fails.
    const releasePreauth = (): void => {
      if (released) return;
      released = true;
      preauthConnections -= 1;
    };
    void serve(socket, options, releasePreauth, sessions, () => closing !== undefined)
      .catch(() => undefined)
      .finally(() => { releasePreauth(); socket.destroy(); });
  });
  server.maxConnections = 128;
  await new Promise<void>((resolve, reject) => {

    const error = (cause: Error) => { server.off("listening", listening); reject(cause); };

    const listening = () => { server.off("error", error); resolve(); };
    server.once("error", error);
    server.once("listening", listening);
    server.listen(options.port, options.host);
  });
  const address = server.address();
  if (address === null || typeof address === "string") fail("REMOTE_AGENT_LISTENER_INVALID");
  return {
    host: options.host,
    port: address.port,
    close: () => closing ??= closeServer(server, sockets),
  };
}

/** Authenticate the peer, validate and authorize the first routed action, then dispatch one command, stream or transfer through configured worker ports. */
async function serve(
  socket: Socket,
  options: SecureRemoteAgentWorkerServerOptions,
  releasePreauth: () => void,
  sessions: Map<string, { readonly originPeerId: string; readonly route: string }>,
  isClosing: () => boolean,
): Promise<void> {
  socket.setNoDelay(true);
  socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy(
    new SecureRemoteAgentTransportError("REMOTE_AGENT_HANDSHAKE_TIMEOUT"),
  ));
  const reader = new SocketFrameReader(socket, MAX_PREAUTH_FRAME_BYTES);
  const hello = parseClientHello(await reader.read());
  validateClientHelloEnvelope(hello, options);
  const sharedSecret = await resolveWorkerCredential(
    options,
    hello.originPeerId,
    hello.credentialId,
  );
  let channel: Channel;
  try {
    verifyClientHello(hello, sharedSecret);
    await options.credentialAuthenticated?.(
      hello.originPeerId,
      hello.credentialId ?? "",
    );
    reader.setMaximumFrameBytes(MAX_FRAME_BYTES);
    releasePreauth();
    const clientNonce = decodeNonce(hello.nonce);
    const serverNonce = randomBytes(32);
    const ack: ServerHello = {
      protocol: PROTOCOL,
      originPeerId: hello.originPeerId,
      workerPeerId: options.workerPeerId,
      nonce: serverNonce.toString("base64"),
      clientNonce: hello.nonce,
      proof: proof(sharedSecret, ["server", hello.originPeerId, options.workerPeerId, hello.credentialId ?? "", hello.nonce, serverNonce.toString("base64")]),
    };
    await writeFrame(socket, ack);
    channel = secureChannel(sharedSecret, clientNonce, serverNonce);
  } finally {
    sharedSecret.fill(0);
  }
  const principal = { originPeerId: hello.originPeerId, credentialId: hello.credentialId };
  // Peer authentication identifies the connection; the routed action still needs current authority.
  const request = decrypt<ClientRequest>(channel, "origin", 1, parseEncrypted(await reader.read()));
  validateRoute(request.route, options);
  socket.setTimeout(0);
  const action = request.type === "invoke"
    ? request.command.kind
    : request.type === "events"
      ? "events"
      : request.type === "workspaceBegin"
        ? "workspaceProvision"
        : request.type === "workspaceRelease"
          ? "workspaceRelease"
          : request.type === "resultCollect"
            ? "resultCollect"
            : "bridge";
  const sessionId = request.type === "events"
    ? request.sessionId
    : request.type === "invoke"
      ? sessionIdForCommand(request.command)
      : undefined;
  let workspaceVerified = true;
  if (request.type === "workspaceBegin") {
    validateWorkspaceAuthority(request);
    workspaceVerified = options.verifyWorkspace !== undefined &&
      await options.verifyWorkspace({
      principal,
      route: request.route,
      grant: request.grant,
      projectPackage: request.projectPackage,
      originSigningPublicKeyPem: request.originSigningPublicKeyPem,
    });
  }
  // Workspace signature/policy admission precedes the same action-authority gate used by other requests.
  const sessionKey = (id: string) => JSON.stringify([request.route.workerNodeId, request.route.capabilityId, id]);
  const owned = sessionId === undefined ? undefined : sessions.get(sessionKey(sessionId));
  const sessionAuthorized = sessionId === undefined || (owned?.originPeerId === principal.originPeerId && owned.route === remoteAgentRouteKey(request.route));
  const startRequest = request.type === "invoke" && request.command.kind === "start" ? request.command.request : undefined;
  const startAuthorized = startRequest === undefined || (startRequest.binding?.projectId === request.route.projectId && startRequest.capabilityId === request.route.capabilityId);
  const authorization: Parameters<SecureRemoteAgentWorkerServerOptions["authorize"]>[0] = { principal, route: request.route, action,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(startRequest === undefined ? {} : { request: startRequest }) };
  const authorized = workspaceVerified && sessionAuthorized && startAuthorized && !isClosing()
    ? await options.authorize(authorization) : "revoked";
  if (authorized !== "authorized" || isClosing() || socket.destroyed) {
    const message: ServerMessage = request.type === "invoke"
      ? {
        type: "response",
        response: {
          kind: "error",
          code: "SESSION_CLOSED",
          retryable: false,
          correlationId: "remote-authorization",
        },
      }
      : {
        type: "error",
        error: { code: "SESSION_CLOSED", operation: operation(action), retryable: false },
      };
    reader.discard();
    await writeFrame(socket, encrypt(channel, "worker", 1, message));
    // Let the authenticated refusal reach a sender with outstanding upload bytes.
    // Abrupt destruction with unread bytes can replace it with a TCP reset.
    await new Promise<void>((resolve) => {
      socket.once("close", resolve);
      socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy());
      socket.end();
    });
    return;
  }
  if (request.type === "invoke") {
    const backend = resolveBackend(options, request.route);
    const response = await invokeBackend(backend, request.command);
    const stillAuthorized = await options.authorize(authorization);
    if (stillAuthorized !== "authorized" || isClosing() || socket.destroyed) {
      if (response.kind === "session" && startRequest !== undefined) await backend.close(response.session.sessionId).catch(() => undefined);
      return;
    }
    if (response.kind === "session" && startRequest !== undefined) {
      const prior = sessions.get(sessionKey(response.session.sessionId));
      if (response.session.capabilityId !== startRequest.capabilityId ||
          !sameTaskBinding(response.session.binding, startRequest.binding) ||
          (prior !== undefined && (prior.originPeerId !== principal.originPeerId || prior.route !== remoteAgentRouteKey(request.route))))
        fail("REMOTE_AGENT_SESSION_AUTHORITY_INVALID");
      sessions.set(sessionKey(response.session.sessionId), { originPeerId: principal.originPeerId, route: remoteAgentRouteKey(request.route) });
    }
    if (request.command.kind === "close" && response.kind === "accepted") sessions.delete(sessionKey(request.command.sessionId));
    await writeFrame(socket, encrypt(channel, "worker", 1, { type: "response", response } satisfies ServerMessage));
    return;
  }
  if (request.type === "workspaceBegin") {
    await serveWorkspaceProvision(socket, reader, channel, request, options, async () =>
      await options.authorize(authorization) === "authorized" && !isClosing() && !socket.destroyed);
    return;
  }
  if (request.type === "workspaceRelease") {
    if (options.releaseWorkspace === undefined) {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: { code: "CAPABILITY_UNSUPPORTED", operation: "close", retryable: false },
      } satisfies ServerMessage));
      return;
    }
    await options.releaseWorkspace(request.route);
    await writeFrame(socket, encrypt(channel, "worker", 1, {
      type: "workspaceReleased",
    } satisfies ServerMessage));
    return;
  }
  if (request.type === "bridgePoll") {
    if (options.bridge === undefined) {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: { code: "CAPABILITY_UNSUPPORTED", operation: "events", retryable: false },
      } satisfies ServerMessage));
      return;
    }
    validateBridgePoll(request);
    const queued = await options.bridge.poll(request.route, request.waitMs);
    await writeFrame(socket, encrypt(channel, "worker", 1, queued === null
      ? { type: "bridgeIdle" } satisfies ServerMessage
      : { type: "bridgeRequest", request: validateBridgeRequest(queued) } satisfies ServerMessage));
    return;
  }
  if (request.type === "bridgeComplete") {
    if (options.bridge === undefined) {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: { code: "CAPABILITY_UNSUPPORTED", operation: "send", retryable: false },
      } satisfies ServerMessage));
      return;
    }
    validateBridgeResponse(request.response);
    const completed = options.bridge.complete({
      route: request.route,
      requestId: validateBridgeRequestId(request.requestId),
      response: request.response,
    });
    if (completed !== "completed") {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: { code: "SESSION_NOT_FOUND", operation: "send", retryable: false },
      } satisfies ServerMessage));
      return;
    }
    await writeFrame(socket, encrypt(channel, "worker", 1, {
      type: "bridgeCompleted",
    } satisfies ServerMessage));
    return;
  }
  if (request.type === "resultCollect") {
    if (options.result === undefined) {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: { code: "CAPABILITY_UNSUPPORTED", operation: "send", retryable: false },
      } satisfies ServerMessage));
      return;
    }
    try {
      const sealed = await options.result.collect({
        route: request.route,
        request: request.request,
      });
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "resultBegin",
        manifest: sealed.manifest,
        submission: sealed.submission,
      } satisfies ServerMessage));
      let sequence = 2;
      for (const [chunkSha256, bytes] of sealed.chunks) {
        await writeFrame(socket, encrypt(channel, "worker", sequence++, {
          type: "resultChunk",
          chunkSha256,
          bytes: Buffer.from(bytes).toString("base64"),
        } satisfies ServerMessage));
      }
      await writeFrame(socket, encrypt(channel, "worker", sequence, {
        type: "resultEnd",
      } satisfies ServerMessage));
    } catch (error) {
      await writeFrame(socket, encrypt(channel, "worker", 1, {
        type: "error",
        error: {
          code: "INVALID_REQUEST",
          operation: "send",
          retryable: false,
          correlationId: safeRemoteResultFailureCode(error),
        },
      } satisfies ServerMessage));
    }
    return;
  }
  let sequence = 1;
  try {
    for await (const event of resolveBackend(options, request.route).events(request.sessionId)) {
      if (isClosing() || socket.destroyed || await options.authorize(authorization) !== "authorized") break;
      if (event.sequence <= request.afterSequence) continue;
      await writeFrame(socket, encrypt(channel, "worker", sequence++, { type: "event", event } satisfies ServerMessage));
    }
    await writeFrame(socket, encrypt(channel, "worker", sequence, { type: "end" } satisfies ServerMessage));
  } catch (error) {
    await writeFrame(socket, encrypt(channel, "worker", sequence, {
      type: "error",
      error: backendError(error, "events"),
    } satisfies ServerMessage));
  }
}

/** Require workspace support, verify the declared chunk set and assembled files, materialize the package and register result authority before acknowledgement. */
async function serveWorkspaceProvision(
  socket: Socket,
  reader: SocketFrameReader,
  channel: Channel,
  request: Extract<ClientRequest, { readonly type: "workspaceBegin" }>,
  options: SecureRemoteAgentWorkerServerOptions,
  authorized: () => Promise<boolean>,
): Promise<void> {
  if (
    options.workspace === undefined ||
    options.digest === undefined
  ) {
    await writeFrame(socket, encrypt(channel, "worker", 1, {
      type: "error",
      error: { code: "CAPABILITY_UNSUPPORTED", operation: "start", retryable: false },
    } satisfies ServerMessage));
    return;
  }
  try {
    const digest = options.digest;
    const workspace = options.workspace;
    if (digest === undefined || workspace === undefined) {
      fail("REMOTE_AGENT_WORKSPACE_CAPABILITY_UNAVAILABLE");
    }
    // Materialization starts only after every declared chunk and assembled file has been verified.
    const expectedChunks = new Set(
      request.projectPackage.entries.flatMap(({ chunkSha256 }) => chunkSha256),
    );
    const chunks = new Map<string, Uint8Array>();
    let observedBytes = 0;
    let sequence = 2;
    while (true) {
      const frame = decrypt<WorkspaceClientFrame>(
        channel,
        "origin",
        sequence++,
        parseEncrypted(await reader.read()),
      );
      if (frame.type === "workspaceEnd") break;
      if (frame.type !== "workspaceChunk" || !expectedChunks.has(frame.chunkSha256)) {
        fail("REMOTE_AGENT_WORKSPACE_CHUNK_UNDECLARED");
      }
      const bytes = decodeCanonicalBase64(frame.bytes);
      if (
        bytes.byteLength > request.projectPackage.chunkByteLimit ||
        digest(bytes) !== frame.chunkSha256
      ) fail("REMOTE_AGENT_WORKSPACE_CHUNK_INVALID");
      const prior = chunks.get(frame.chunkSha256);
      if (prior !== undefined && !timingSafeEqual(Buffer.from(prior), Buffer.from(bytes))) {
        fail("REMOTE_AGENT_WORKSPACE_CHUNK_COLLISION");
      }
      if (prior === undefined) {
        chunks.set(frame.chunkSha256, bytes);
        observedBytes += bytes.byteLength;
        if (observedBytes > request.projectPackage.totalByteLength) {
          fail("REMOTE_AGENT_WORKSPACE_BOUNDS");
        }
      }
    }
    if (chunks.size !== expectedChunks.size) fail("REMOTE_AGENT_WORKSPACE_INCOMPLETE");
    const files = request.projectPackage.entries.map((entry) => {
      const bytes = Buffer.concat(entry.chunkSha256.map((digest) => Buffer.from(chunks.get(digest)!)));
      if (
        bytes.byteLength !== entry.byteLength ||
        digest(bytes) !== entry.contentSha256
      ) fail("REMOTE_AGENT_WORKSPACE_FILE_INVALID");
      return {
        normalizedRelativePath: entry.normalizedRelativePath,
        bytes: new Uint8Array(bytes),
        executable: entry.executable,
        classification: entry.classification,
      } satisfies RemoteWorkerMaterializedFile;
    });
    if (!await authorized()) fail("REMOTE_AGENT_WORKSPACE_AUTHORITY_REVOKED");
    const materialized = await workspace.materializeProjectPackage({
      organizationId: request.route.organizationId,
      projectId: request.route.projectId,
      attemptId: request.grant.attemptId,
      grant: request.grant,
      projectPackage: request.projectPackage,
      files,
    });
    if (!await authorized()) fail("REMOTE_AGENT_WORKSPACE_AUTHORITY_REVOKED");
    await options.result?.registerWorkspace({
      route: request.route,
      grant: request.grant,
      projectPackage: request.projectPackage,
    });
    await writeFrame(socket, encrypt(channel, "worker", 1, {
      type: "workspaceProvisioned",
      workspace: materialized,
    } satisfies ServerMessage));
  } catch (error) {
    await writeFrame(socket, encrypt(channel, "worker", 1, {
      type: "error",
      error: {
        code: "INVALID_REQUEST",
        operation: "start",
        retryable: false,
        correlationId: safeRemoteWorkspaceFailureCode(error),
      },
    } satisfies ServerMessage));
  }
}

/** Dispatch the command to the selected backend and translate thrown failures into bounded typed responses. */
async function invokeBackend(backend: AgentBackend, command: RemoteAgentBackendCommand): Promise<RemoteAgentBackendResponse> {
  try {
    switch (command.kind) {
      case "health": return { kind: "health", health: await backend.health() };
      case "capabilities": return { kind: "capabilities", capabilities: await backend.capabilities() };
      case "start": return { kind: "session", session: await backend.start(command.request) };
      case "send": await backend.send(command.sessionId, command.input); return { kind: "accepted" };
      case "cancel": await backend.cancel(command.sessionId); return { kind: "accepted" };
      case "resume": return { kind: "session", session: await backend.resume(command.sessionId) };
      case "close": await backend.close(command.sessionId); return { kind: "accepted" };
    }
  } catch (error) {
    const normalized = backendError(error, command.kind);
    return {
      kind: "error",
      code: normalized.code,
      retryable: normalized.retryable,
      correlationId: normalized.correlationId ?? "remote-worker",
    };
  }
}

/** Select the configured backend instance or ask the injected route resolver; no capability ranking occurs here. */
function resolveBackend(
  options: SecureRemoteAgentWorkerServerOptions,
  route: RemoteAgentBackendRoute,
): AgentBackend {
  return typeof options.backend === "function"
    ? options.backend(route)
    : options.backend;
}

type ClientRequest =
  | { readonly type: "invoke"; readonly route: RemoteAgentBackendRoute; readonly commandId: string; readonly idempotencyKey: string; readonly command: RemoteAgentBackendCommand }
  | { readonly type: "events"; readonly route: RemoteAgentBackendRoute; readonly sessionId: string; readonly afterSequence: number }
  | {
    readonly type: "bridgePoll";
    readonly route: RemoteAgentBackendRoute;
    readonly waitMs: number;
  }
  | {
    readonly type: "bridgeComplete";
    readonly route: RemoteAgentBackendRoute;
    readonly requestId: string;
    readonly response: RemoteBridgeResponse;
  }
  | {
    readonly type: "resultCollect";
    readonly route: RemoteAgentBackendRoute;
    readonly request: RemoteWorkerResultCollectionRequest;
  }
  | {
    readonly type: "workspaceBegin";
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly originSigningPublicKeyPem: string;
  }
  | {
    readonly type: "workspaceRelease";
    readonly route: RemoteAgentBackendRoute;
  };
type WorkspaceClientFrame =
  | { readonly type: "workspaceChunk"; readonly chunkSha256: string; readonly bytes: string }
  | { readonly type: "workspaceEnd" };
type ServerMessage =
  | { readonly type: "response"; readonly response: RemoteAgentBackendResponse }
  | { readonly type: "event"; readonly event: AgentEvent }
  | { readonly type: "end" }
  | { readonly type: "bridgeIdle" }
  | { readonly type: "bridgeRequest"; readonly request: RemoteBridgeRequest }
  | { readonly type: "bridgeCompleted" }
  | {
    readonly type: "resultBegin";
    readonly manifest: RemoteResultPackageManifest;
    readonly submission: RemoteResultPackageSubmission;
  }
  | { readonly type: "resultChunk"; readonly chunkSha256: string; readonly bytes: string }
  | { readonly type: "resultEnd" }
  | { readonly type: "workspaceProvisioned"; readonly workspace: SecureRemoteWorkspaceProvisionResult }
  | { readonly type: "workspaceReleased" }
  | { readonly type: "error"; readonly error: ConstructorParameters<typeof AgentBackendError>[0] };
interface ClientHello { readonly protocol: string; readonly originPeerId: string; readonly workerPeerId: string; readonly credentialId: string | null; readonly issuedAtUnixMs: number; readonly nonce: string; readonly proof: string }
interface ServerHello { readonly protocol: string; readonly originPeerId: string; readonly workerPeerId: string; readonly nonce: string; readonly clientNonce: string; readonly proof: string }
interface EncryptedFrame { readonly sequence: number; readonly iv: string; readonly ciphertext: string; readonly tag: string }
interface Channel { readonly key: Buffer; readonly salt: Buffer }

/** Decode length-prefixed TCP frames into pending reads or a process-local queue, enforcing the current per-frame byte limit. */
class SocketFrameReader {
  #chunks: Buffer[] = [];
  #bufferedBytes = 0;
  #expectedLength: number | null = null;
  #maximumFrameBytes: number;
  #frames: Buffer[] = [];
  #waiters: { resolve: (value: Buffer) => void; reject: (error: Error) => void }[] = [];
  #closed: Error | null = null;
  #discarding = false;

  /** Attach socket data/error/close handlers and set the initial frame-size ceiling. */
  constructor(socket: Socket, maximumFrameBytes = MAX_FRAME_BYTES) {
    this.#maximumFrameBytes = maximumFrameBytes;
    socket.on("data", (chunk) => this.#onData(Buffer.from(chunk)));
    socket.on("error", (error) => this.#close(error));
    socket.on("close", () => this.#close(new SecureRemoteAgentTransportError("REMOTE_AGENT_CONNECTION_CLOSED")));
  }

  /** Change the per-frame ceiling after authentication succeeds. */
  setMaximumFrameBytes(maximumFrameBytes: number): void {
    this.#maximumFrameBytes = maximumFrameBytes;
  }

  /** Drain a refused connection during graceful closure without retaining untrusted upload bytes. */
  discard(): void {
    this.#discarding = true;
    this.#chunks.length = 0;
    this.#frames.length = 0;
    this.#bufferedBytes = 0;
    this.#expectedLength = null;
    this.#close(new SecureRemoteAgentTransportError("REMOTE_AGENT_CONNECTION_CLOSED"));
  }

  /** Return a buffered frame, reject a closed stream or wait for the next complete frame. */
  read(): Promise<Buffer> {
    const frame = this.#frames.shift();
    if (frame !== undefined) return Promise.resolve(frame);
    if (this.#closed !== null) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  /** Accumulate TCP fragments, validate each length prefix and deliver complete frames in arrival order. */
  #onData(chunk: Buffer): void {
    if (this.#discarding) return;
    this.#chunks.push(chunk);
    this.#bufferedBytes += chunk.length;
    while (true) {
      if (this.#expectedLength === null) {
        if (this.#bufferedBytes < 4) return;
        const length = this.#take(4).readUInt32BE(0);
        if (length < 2 || length > this.#maximumFrameBytes) {
          this.#close(new SecureRemoteAgentTransportError("REMOTE_AGENT_FRAME_BOUNDS"));
          return;
        }
        this.#expectedLength = length;
      }
      if (this.#bufferedBytes < this.#expectedLength) return;
      const frame = this.#take(this.#expectedLength);
      this.#expectedLength = null;
      const waiter = this.#waiters.shift();
      if (waiter === undefined) this.#frames.push(frame);
      else waiter.resolve(frame);
    }
  }

  /** Consume exactly the requested buffered bytes, avoiding copies when the first chunk already contains them. */
  #take(length: number): Buffer {
    this.#bufferedBytes -= length;
    const first = this.#chunks[0];
    if (first !== undefined && first.length === length) {
      this.#chunks.shift();
      return first;
    }
    if (first !== undefined && first.length > length) {
      const value = first.subarray(0, length);
      this.#chunks[0] = first.subarray(length);
      return value;
    }
    const value = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const current = this.#chunks[0];
      if (current === undefined) throw new Error("REMOTE_AGENT_FRAME_READER_UNDERFLOW");
      const copied = Math.min(current.length, length - offset);
      current.copy(value, offset, 0, copied);
      offset += copied;
      if (copied === current.length) this.#chunks.shift();
      else this.#chunks[0] = current.subarray(copied);
    }
    return value;
  }

  /** Record the first stream failure and reject pending reads; already queued frames remain readable. */
  #close(error: Error): void {
    if (this.#closed !== null) return;
    this.#closed = error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

/** Encrypt a JSON frame with AES-GCM and a fresh IV, authenticating the channel, direction and expected sequence as associated data. */
function encrypt(channel: Channel, direction: "origin" | "worker", sequence: number, value: unknown): EncryptedFrame {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", channel.key, iv);
  cipher.setAAD(aad(channel, direction, sequence));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { sequence, iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

/** Require the next sequence, authenticate the encrypted frame and decode its JSON payload; domain-shape validation belongs to the receiving operation. */
function decrypt<T>(channel: Channel, direction: "origin" | "worker", sequence: number, frame: EncryptedFrame): T {
  if (frame.sequence !== sequence) fail("REMOTE_AGENT_SEQUENCE_INVALID");
  try {
    const decipher = createDecipheriv("aes-256-gcm", channel.key, Buffer.from(frame.iv, "base64"));
    decipher.setAAD(aad(channel, direction, sequence));
    decipher.setAuthTag(Buffer.from(frame.tag, "base64"));
    const bytes = Buffer.concat([decipher.update(Buffer.from(frame.ciphertext, "base64")), decipher.final()]);
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch { return fail("REMOTE_AGENT_FRAME_AUTHENTICATION_FAILED"); }
}

/** Derive a 256-bit channel key from the pairing secret and both fresh handshake nonces using HKDF-SHA256. */
function secureChannel(secret: Uint8Array, clientNonce: Buffer, serverNonce: Buffer): Channel {
  const salt = Buffer.concat([clientNonce, serverNonce]);
  return { key: Buffer.from(hkdfSync("sha256", secret, salt, PROTOCOL, 32)), salt };
}

/** Bind each encrypted frame to the protocol, handshake salt, traffic direction and sequence. */
function aad(channel: Channel, direction: string, sequence: number): Buffer { return Buffer.from(`${PROTOCOL}\0${channel.salt.toString("base64")}\0${direction}\0${sequence}`, "utf8"); }

/** Authenticate the ordered handshake fields with the pairing secret using HMAC-SHA256. */
function proof(secret: Uint8Array, fields: readonly string[]): string { return createHmac("sha256", secret).update(fields.join("\0"), "utf8").digest("base64"); }

/** Verify the client proof over both peer identities, credential reference, timestamp and nonce. */
function verifyClientHello(
  hello: ClientHello,
  sharedSecret: Uint8Array,
): void {
  verifyProof(hello.proof, proof(sharedSecret, ["client", hello.originPeerId, hello.workerPeerId, hello.credentialId ?? "", String(hello.issuedAtUnixMs), hello.nonce]));
}

/** Check peer/credential mode, nonce shape and timestamp window before resolving or accepting a client credential. */
function validateClientHelloEnvelope(
  hello: ClientHello,
  options: SecureRemoteAgentWorkerServerOptions,
): void {
  if (
    hello.protocol !== PROTOCOL ||
    typeof hello.originPeerId !== "string" ||
    !hello.originPeerId.trim() ||
    typeof hello.workerPeerId !== "string" ||
    typeof hello.proof !== "string" ||
    typeof hello.nonce !== "string" ||
    (options.resolveCredential === undefined && hello.originPeerId !== options.originPeerId) ||
    (options.resolveCredential === undefined && hello.credentialId !== null) ||
    (options.resolveCredential !== undefined && !validCredentialId(hello.credentialId)) ||
    hello.workerPeerId !== options.workerPeerId
  ) fail("REMOTE_AGENT_PEER_MISMATCH");
  if (
    !Number.isSafeInteger(hello.issuedAtUnixMs) ||
    Math.abs((options.nowUnixMs ?? Date.now)() - hello.issuedAtUnixMs) >
      HANDSHAKE_WINDOW_MS
  ) fail("REMOTE_AGENT_HANDSHAKE_EXPIRED");
  decodeNonce(hello.nonce);
}

/** Resolve the pairing-specific or fixed secret, require 32 bytes and return a copy for handshake-local cleanup. */
async function resolveWorkerCredential(
  options: SecureRemoteAgentWorkerServerOptions,
  originPeerId: string,
  credentialId: string | null,
): Promise<Uint8Array> {
  const resolved = options.resolveCredential === undefined
    ? options.sharedSecret
    : credentialId === null
      ? null
      : await options.resolveCredential(originPeerId, credentialId);
  if (resolved === undefined || resolved === null) {
    fail("REMOTE_AGENT_AUTHENTICATION_FAILED");
  }
  validateSecret(resolved);
  return new Uint8Array(resolved);
}

/** Require the expected peers and echoed client nonce, then verify the worker’s proof and fresh nonce. */
function verifyServerHello(hello: ServerHello, endpoint: SecureRemoteAgentEndpoint, clientNonce: Buffer): void {
  if (
    hello.protocol !== PROTOCOL ||
    hello.originPeerId !== endpoint.originPeerId ||
    hello.workerPeerId !== endpoint.workerPeerId ||
    hello.clientNonce !== clientNonce.toString("base64") ||
    typeof hello.proof !== "string" ||
    typeof hello.nonce !== "string"
  ) fail("REMOTE_AGENT_PEER_MISMATCH");
  verifyProof(hello.proof, proof(endpoint.sharedSecret, ["server", endpoint.originPeerId, endpoint.workerPeerId, endpoint.credentialId ?? "", hello.clientNonce, hello.nonce]));
  decodeNonce(hello.nonce);
}

/** Require canonical proof encoding and compare equal-length MAC bytes with the timing-safe primitive. */
function verifyProof(actual: string, expected: string): void { const a = Buffer.from(actual, "base64"); const e = Buffer.from(expected, "base64"); if (a.toString("base64") !== actual || a.length !== e.length || !timingSafeEqual(a, e)) fail("REMOTE_AGENT_AUTHENTICATION_FAILED"); }

/** Require a canonical base64 encoding of exactly 32 nonce bytes. */
function decodeNonce(value: string): Buffer { const bytes = Buffer.from(value, "base64"); if (bytes.length !== 32 || bytes.toString("base64") !== value) fail("REMOTE_AGENT_NONCE_INVALID"); return bytes; }

/** Decode a record-shaped client hello; envelope and proof validation run separately. */
function parseClientHello(bytes: Buffer): ClientHello { return parseObject<ClientHello>(bytes); }

/** Decode a record-shaped server hello before peer/proof validation. */
function parseServerHello(bytes: Buffer): ServerHello { return parseObject<ServerHello>(bytes); }

/** Decode an encrypted-frame record before sequence and GCM authentication checks. */
function parseEncrypted(bytes: Buffer): EncryptedFrame { return parseObject<EncryptedFrame>(bytes); }

/** Accept only object-shaped JSON frames and normalize decoding failures to a stable transport error. */
function parseObject<T>(bytes: Buffer): T { try { const value = JSON.parse(bytes.toString("utf8")); if (value === null || typeof value !== "object" || Array.isArray(value)) fail("REMOTE_AGENT_FRAME_INVALID"); return value as T; } catch (error) { if (error instanceof SecureRemoteAgentTransportError) throw error; return fail("REMOTE_AGENT_FRAME_INVALID"); } }

/** Prefix bounded JSON bytes with their four-byte network-order length and await the socket write callback. */
async function writeFrame(socket: Socket, value: unknown): Promise<void> { const bytes = Buffer.from(JSON.stringify(value), "utf8"); if (bytes.length > MAX_FRAME_BYTES) fail("REMOTE_AGENT_FRAME_BOUNDS"); const header = Buffer.alloc(4); header.writeUInt32BE(bytes.length); await new Promise<void>((resolve, reject) => socket.write(Buffer.concat([header, bytes]), (error) => error === null || error === undefined ? resolve() : reject(error))); }

/** Connect to the resolved peer with no-delay enabled and a bounded socket inactivity timeout during setup. */
function openSocket(endpoint: SecureRemoteAgentEndpoint): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: endpoint.host, port: endpoint.port });

    const failed = (error: Error) => {
      socket.off("connect", connected);
      reject(error);
    };

    const connected = () => {
      socket.off("error", failed);
      resolve(socket);
    };
    socket.setNoDelay(true);
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy(
      new SecureRemoteAgentTransportError("REMOTE_AGENT_CONNECTION_TIMEOUT"),
    ));
    socket.once("connect", connected);
    socket.once("error", failed);
  });
}

/** Stop accepting connections and destroy every owned TCP socket, including stalled peers and event streams. */
function closeServer(server: Server, sockets: ReadonlySet<Socket>): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => error === undefined ? resolve() : reject(error)),
  );
  for (const socket of sockets) socket.destroy();
  return closed;
}

/** Preserve only bounded REMOTE_* bridge error codes, replacing other exception messages with a fixed unavailable code. */
function safeBridgeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return /^REMOTE_[A-Z0-9_]{1,96}$/u.test(code)
    ? code
    : "REMOTE_BRIDGE_ORIGIN_UNAVAILABLE";
}

/** Translate result invariant, workspace and known remote failures into content-free result codes. */
function safeRemoteResultFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return "REMOTE_RESULT_COLLECTION_FAILED";
  if (/^REMOTE_[A-Z0-9_]{1,96}$/u.test(error.message)) return error.message;
  if (error.name === "RemoteResultPackageInvariantError") {
    return "REMOTE_RESULT_PACKAGE_INVARIANT";
  }
  if (error.name === "FilesystemRemoteWorkerWorkspaceError") {
    if (error.message === "exact materialized Attempt workspace not found") {
      return "REMOTE_RESULT_WORKSPACE_NOT_FOUND";
    }
    if (error.message.includes("write fence")) return "REMOTE_RESULT_WRITE_FENCE_EXCEEDED";
    if (error.message.includes("budget") || error.message.includes("bound")) {
      return "REMOTE_RESULT_WORKSPACE_BOUNDS_EXCEEDED";
    }
    return "REMOTE_RESULT_WORKSPACE_INVALID";
  }
  return "REMOTE_RESULT_COLLECTION_FAILED";
}

/** Classify workspace provisioning failures without forwarding arbitrary exception messages. */
function safeRemoteWorkspaceFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return "REMOTE_WORKSPACE_PROVISION_FAILED";
  if (/^REMOTE_[A-Z0-9_]{1,96}$/u.test(error.message)) return error.message;
  if (error.name === "FilesystemRemoteWorkerWorkspaceError") {
    if (error.message.includes("bound") || error.message.includes("budget")) {
      return "REMOTE_WORKSPACE_BOUNDS_EXCEEDED";
    }
    return "REMOTE_WORKSPACE_PACKAGE_INVALID";
  }
  return "REMOTE_WORKSPACE_PROVISION_FAILED";
}

/** Match every supplied file to its declared metadata and digest, rejecting missing or duplicate paths. */
function validateWorkspaceProvisionRequest(input: SecureRemoteWorkspaceProvisionRequest): void {
  validateWorkspaceAuthority({
    type: "workspaceBegin",
    route: input.route,
    grant: input.grant,
    projectPackage: input.projectPackage,
    originSigningPublicKeyPem: input.originSigningPublicKeyPem,
  });
  if (input.files.length !== input.projectPackage.entries.length) {
    fail("REMOTE_AGENT_WORKSPACE_INCOMPLETE");
  }
  const files = new Map(input.files.map((file) => [file.normalizedRelativePath, file]));
  if (files.size !== input.files.length) fail("REMOTE_AGENT_WORKSPACE_FILE_INVALID");
  for (const entry of input.projectPackage.entries) {
    const file = files.get(entry.normalizedRelativePath);
    if (
      file === undefined ||
      file.bytes.byteLength !== entry.byteLength ||
      file.executable !== entry.executable ||
      file.classification !== entry.classification ||
      sha256(file.bytes) !== entry.contentSha256
    ) fail("REMOTE_AGENT_WORKSPACE_FILE_INVALID");
  }
}

/** Match route, grant and package coordinates/counts and bound the supplied signing-key text; cryptographic verification is injected separately. */
function validateWorkspaceAuthority(
  request: Extract<ClientRequest, { readonly type: "workspaceBegin" }>,
): void {
  const { route, grant, projectPackage } = request;
  if (
    grant.organizationId !== route.organizationId ||
    grant.projectId !== route.projectId ||
    grant.workerNodeId !== route.workerNodeId ||
    grant.workerPeerId !== route.workerPeerId ||
    grant.runtimeId !== route.runtimeId ||
    grant.leaseId !== route.leaseId ||
    grant.leaseGeneration !== route.leaseGeneration ||
    grant.grantSha256 !== route.contextGrantSha256 ||
    projectPackage.organizationId !== route.organizationId ||
    projectPackage.projectId !== route.projectId ||
    projectPackage.attemptId !== grant.attemptId ||
    projectPackage.workerPeerId !== route.workerPeerId ||
    projectPackage.runtimeId !== route.runtimeId ||
    projectPackage.leaseId !== route.leaseId ||
    projectPackage.leaseGeneration !== route.leaseGeneration ||
    projectPackage.contextGrantId !== grant.grantId ||
    projectPackage.contextGrantVersion !== grant.grantVersion ||
    projectPackage.manifestSha256 !== grant.projectPackageManifestSha256 ||
    projectPackage.entries.length !== projectPackage.totalFileCount ||
    projectPackage.entries.reduce((sum, entry) => sum + entry.byteLength, 0) !==
      projectPackage.totalByteLength ||
    !request.originSigningPublicKeyPem.includes("PUBLIC KEY") ||
    request.originSigningPublicKeyPem.length > 8_192
  ) fail("REMOTE_AGENT_WORKSPACE_AUTHORITY_INVALID");
}

/** Rebuild the declared chunk sequence from admitted file bytes and deduplicate identical chunks by digest. */
function workspaceChunks(
  input: SecureRemoteWorkspaceProvisionRequest,
): ReadonlyMap<string, Uint8Array> {
  const files = new Map(input.files.map((file) => [file.normalizedRelativePath, file]));
  const chunks = new Map<string, Uint8Array>();
  for (const entry of input.projectPackage.entries) {
    const file = files.get(entry.normalizedRelativePath)!;
    let offset = 0;
    for (const expected of entry.chunkSha256) {
      const end = Math.min(offset + input.projectPackage.chunkByteLimit, file.bytes.byteLength);
      const bytes = file.bytes.slice(offset, end);
      if (bytes.byteLength === 0 || sha256(bytes) !== expected) {
        fail("REMOTE_AGENT_WORKSPACE_CHUNK_INVALID");
      }
      const prior = chunks.get(expected);
      if (prior !== undefined && !timingSafeEqual(Buffer.from(prior), Buffer.from(bytes))) {
        fail("REMOTE_AGENT_WORKSPACE_CHUNK_COLLISION");
      }
      chunks.set(expected, bytes);
      offset = end;
    }
    if (offset !== file.bytes.byteLength) fail("REMOTE_AGENT_WORKSPACE_CHUNK_INVALID");
  }
  return chunks;
}

/** Require canonical chunk encoding before returning decoded bytes. */
function decodeCanonicalBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    fail("REMOTE_AGENT_WORKSPACE_CHUNK_INVALID");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) fail("REMOTE_AGENT_WORKSPACE_CHUNK_INVALID");
  return new Uint8Array(bytes);
}

/** Hash transfer content using the prefixed SHA-256 spelling shared by manifests. */
function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Require the selected worker peer, valid endpoint coordinates and a 32-byte pairing secret. */
function validateEndpoint(endpoint: SecureRemoteAgentEndpoint, route: RemoteAgentBackendRoute): void {
  if (endpoint.workerPeerId !== route.workerPeerId) fail("REMOTE_AGENT_PEER_MISMATCH");
  validateSecret(endpoint.sharedSecret);
  if (
    !Number.isSafeInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65535 ||
    typeof endpoint.host !== "string" ||
    endpoint.host.trim().length === 0 ||
    typeof endpoint.originPeerId !== "string" ||
    endpoint.originPeerId.trim().length === 0 ||
    typeof endpoint.workerPeerId !== "string" ||
    endpoint.workerPeerId.trim().length === 0 ||
    (endpoint.credentialId !== undefined &&
      !validCredentialId(endpoint.credentialId))
  ) fail("REMOTE_AGENT_ENDPOINT_INVALID");
}

/** Require exactly one fixed or resolver-based credential mode and valid worker listener coordinates. */
function validateServerOptions(options: SecureRemoteAgentWorkerServerOptions): void {
  const fixed = options.originPeerId !== undefined && options.sharedSecret !== undefined;
  const resolved = options.resolveCredential !== undefined;
  if (
    fixed === resolved ||
    (options.credentialAuthenticated !== undefined && !resolved)
  ) fail("REMOTE_AGENT_PEER_INVALID");
  if (fixed) {
    validateSecret(options.sharedSecret!);
    if (
      options.originPeerId!.trim().length === 0 ||
      options.originPeerId === options.workerPeerId
    ) fail("REMOTE_AGENT_PEER_INVALID");
  }
  if (
    options.workerPeerId.trim().length === 0 ||
    !Number.isSafeInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535 ||
    options.host.trim().length === 0
  ) fail("REMOTE_AGENT_ENDPOINT_INVALID");
}

/** Admit only the fixed 32-byte pairing-secret format. */
function validateSecret(secret: Uint8Array): void { if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) fail("REMOTE_AGENT_SECRET_INVALID"); }

/** Recognize the UUID reference used to select an enrolled pairing credential. */
function validCredentialId(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value); }

/** Require this worker peer and nonempty organization/runtime coordinates before injected action authorization. */
function validateRoute(route: RemoteAgentBackendRoute, options: SecureRemoteAgentWorkerServerOptions): void { if (route.workerPeerId !== options.workerPeerId || route.organizationId.trim().length === 0 || route.runtimeId.trim().length === 0) fail("REMOTE_AGENT_ROUTE_INVALID"); }

/** Preserve typed backend codes and coordinates; map untyped exceptions to nonretryable protocol failures. */
function backendError(error: unknown, action: RemoteAgentBackendCommand["kind"] | "events"): ConstructorParameters<typeof AgentBackendError>[0] { if (error instanceof AgentBackendError) return { code: error.code, operation: error.operation, retryable: error.retryable, ...(error.sessionId === undefined ? {} : { sessionId: error.sessionId }), ...(error.correlationId === undefined ? {} : { correlationId: error.correlationId }) }; return { code: "PROTOCOL_FAILURE", operation: operation(action), retryable: false }; }

/** Map workspace and bridge actions onto the backend operation vocabulary used by error receipts. */
function operation(
  action: RemoteAgentBackendCommand["kind"] | "events" | "workspaceProvision" |
    "workspaceRelease" | "bridge" | "resultCollect",
) {
  if (action === "workspaceProvision") return "start";
  if (action === "workspaceRelease") return "close";
  if (action === "bridge" || action === "resultCollect") return "send";
  return action;
}

/** Bound the requested worker queue wait to a nonnegative integer of at most 30 seconds. */
function validateBridgePoll(
  request: Extract<ClientRequest, { readonly type: "bridgePoll" }>,
): void {
  if (
    !Number.isSafeInteger(request.waitMs) ||
    request.waitMs < 0 ||
    request.waitMs > 30_000
  ) fail("REMOTE_AGENT_BRIDGE_REQUEST_INVALID");
}

/** Validate bridge request identity, method, agent-path prefix and bounded content metadata before relaying it to the origin. */
function validateBridgeRequest(request: RemoteBridgeRequest): RemoteBridgeRequest {
  validateBridgeRequestId(request.requestId);
  if (
    (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") ||
    !request.path.startsWith("/agent/v1/") ||
    request.path.includes("?") ||
    request.path.length > 512 ||
    (request.contentType !== null && request.contentType.length > 128) ||
    Buffer.byteLength(request.bodyBase64, "utf8") > 3 * 1024 * 1024
  ) fail("REMOTE_AGENT_BRIDGE_REQUEST_INVALID");
  decodeBridgeBody(request.bodyBase64);
  return structuredClone(request);
}

/** Require the worker bridge’s UUID-based request identifier spelling. */
function validateBridgeRequestId(requestId: string): string {
  if (!/^remote-bridge:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(requestId)) {
    fail("REMOTE_AGENT_BRIDGE_REQUEST_INVALID");
  }
  return requestId;
}

/** Validate HTTP status, content-type length and encoded/decoded body bounds before returning an origin response. */
function validateBridgeResponse(response: RemoteBridgeResponse): void {
  if (
    !Number.isSafeInteger(response.statusCode) ||
    response.statusCode < 100 ||
    response.statusCode > 599 ||
    response.contentType.length > 128 ||
    Buffer.byteLength(response.bodyBase64, "utf8") > 3 * 1024 * 1024
  ) fail("REMOTE_AGENT_BRIDGE_RESPONSE_INVALID");
  decodeBridgeBody(response.bodyBase64);
}

/** Require canonical base64 and at most two MiB of decoded bridge content. */
function decodeBridgeBody(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    fail("REMOTE_AGENT_BRIDGE_REQUEST_INVALID");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || bytes.byteLength > 2 * 1024 * 1024) {
    fail("REMOTE_AGENT_BRIDGE_REQUEST_INVALID");
  }
  return new Uint8Array(bytes);
}

/** Extract the session coordinate only for commands that carry one. */
function sessionIdForCommand(command: RemoteAgentBackendCommand): string | undefined { return "sessionId" in command ? command.sessionId : undefined; }

/** Throw a typed transport failure with a stable code. */
function fail(code: string): never { throw new SecureRemoteAgentTransportError(code); }

/** Compare immutable route coordinates independently of serialized object property order. */
export function remoteAgentRouteKey(route: RemoteAgentBackendRoute): string {
  return JSON.stringify([route.organizationId, route.projectId, route.workerNodeId, route.workerPeerId,
    route.runtimeId, route.leaseId, route.leaseGeneration, route.contextGrantSha256,
    route.capabilityId, route.runtimeConfigurationSha256]);
}

/** A backend session must retain the exact Task and attempt supplied by its authorized start. */
function sameTaskBinding(left: AgentTaskBinding, right: AgentTaskBinding): boolean {
  return left.tenantId === right.tenantId && left.projectId === right.projectId && left.taskId === right.taskId &&
    left.attemptId === right.attemptId && left.workReceiptId === right.workReceiptId;
}
