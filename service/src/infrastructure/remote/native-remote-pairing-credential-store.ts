/** Access remote-pairing secrets through the authenticated native loopback broker. Persisted callers hold vault references; secret materialization is explicit and never falls back to file storage. */
// P9-19 — authenticated native keychain boundary for remote pairing credentials.

import { connect } from "node:net";

import type {
  RemoteChatKeyPort,
  RemotePairingCredentialHandle,
  RemotePairingCredentialStorePort,
} from "../../ports/index.js";

const MAX_RESPONSE_BYTES = 8 * 1024;
const MAX_REQUEST_BYTES = 8 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{64,128}$/u;
const CREDENTIAL_REF_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface NativeBrokerOk {
  readonly status: "ok";
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly secretBase64?: string;
}

interface NativeBrokerError {
  readonly status: "error";
  readonly code: string;
}

/** Expose stable native-vault protocol and availability failures without secret-bearing response details. */
export class NativeRemotePairingCredentialStoreError extends Error {
  override readonly name = "NativeRemotePairingCredentialStoreError";
  readonly code: string;

  /** Retain the broker failure code in a typed error and its message. */
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Platform-neutral client for the shell-owned native keychain broker. The endpoint and
 * bearer are process-scoped startup capabilities and are never persisted or forwarded
 * into managed agent environments.
 */
export class NativeRemotePairingCredentialStore
  implements RemotePairingCredentialStorePort
{
  readonly #broker: { readonly port: number; readonly token: string };

  /** Validate the broker port and process-scoped bearer before allowing credential operations. */
  constructor(input: { readonly port: number; readonly token: string }) {
    if (
      !Number.isSafeInteger(input.port) ||
      input.port < 1 ||
      input.port > 65_535 ||
      !TOKEN_PATTERN.test(input.token)
    ) {
      fail("NATIVE_CREDENTIAL_BROKER_CONFIGURATION_INVALID");
    }
    this.#broker = input;
  }

  /** Send exactly one 32-byte secret to the native vault and accept only a handle-shaped success response. */
  async create(secret: Uint8Array): Promise<RemotePairingCredentialHandle> {
    validateSecret(secret);
    const response = await this.#exchange({
      operation: "create",
      secretBase64: Buffer.from(secret).toString("base64"),
    });
    if (response.secretBase64 !== undefined) {
      fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    }
    return parseHandle(response);
  }

  /** Resolve a validated vault handle and return exactly 32 canonically encoded secret bytes; reject mixed handle/secret responses. */
  async materialize(
    handle: RemotePairingCredentialHandle,
  ): Promise<Uint8Array> {
    validateHandle(handle);
    const response = await this.#exchange({
      operation: "materialize",
      ...handle,
    });
    if (typeof response.secretBase64 !== "string") {
      fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    }
    if (
      response.credentialRef !== undefined ||
      response.vaultVersion !== undefined
    ) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    const secret = Buffer.from(response.secretBase64, "base64");
    if (
      secret.byteLength !== 32 ||
      secret.toString("base64") !== response.secretBase64
    ) {
      secret.fill(0);
      fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    }
    return new Uint8Array(secret);
  }

  /** ADR-368: return a human-entered gateway key by its exact reference and version, as ADR-122 reads human-entered keys; only a key the gateway accepts is returned. */
  async readGatewayKey(handle: RemotePairingCredentialHandle): Promise<string> {
    validateHandle(handle);
    const response = await this.#exchange({ operation: "materialize", ...handle });
    if (typeof response.secretBase64 !== "string" || response.credentialRef !== undefined || response.vaultVersion !== undefined) {
      fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    }
    const secret = Buffer.from(response.secretBase64, "base64");
    try {
      if (secret.toString("base64") !== response.secretBase64) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
      // A pasted key may carry surrounding spaces; the gateway's key never contains any.
      const key = secret.toString("utf8").trim();
      if (!/^[!-~]{32,256}$/u.test(key)) fail("REMOTE_CHAT_KEY_INVALID");
      return key;
    } finally {
      secret.fill(0);
    }
  }

  /** Delete the exact vault handle, mapping only CREDENTIAL_UNAVAILABLE to an already-missing result. */
  async delete(
    handle: RemotePairingCredentialHandle,
  ): Promise<"deleted" | "missing"> {
    validateHandle(handle);
    try {
      const response = await this.#exchange({ operation: "delete", ...handle });
      if (
        response.credentialRef !== undefined ||
        response.vaultVersion !== undefined ||
        response.secretBase64 !== undefined
      ) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
      return "deleted";
    } catch (error) {
      if (
        error instanceof NativeRemotePairingCredentialStoreError &&
        error.code === "CREDENTIAL_UNAVAILABLE"
      ) {
        return "missing";
      }
      throw error;
    }
  }

  /** Send one authenticated newline-delimited request over loopback with request/response bounds and a socket inactivity timeout; settle once and wipe owned wire buffers. */
  async #exchange(
    request: Readonly<Record<string, unknown>>,
  ): Promise<NativeBrokerOk> {
    const broker = { ...this.#broker };
    const bytes = Buffer.from(JSON.stringify({ token: broker.token, ...request }) + "\n", "utf8");
    if (bytes.byteLength > MAX_REQUEST_BYTES) {
      fail("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID");
    }
    return new Promise<NativeBrokerOk>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: broker.port });
      const chunks: Buffer[] = [];
      let byteLength = 0;
      let settled = false;

      const finish = (operation: () => void): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        bytes.fill(0);
        try {
          operation();
        } finally {
          for (const chunk of chunks) chunk.fill(0);
        }
      };
      socket.setTimeout(REQUEST_TIMEOUT_MS, () => {

        finish(() => reject(new NativeRemotePairingCredentialStoreError(
          "NATIVE_CREDENTIAL_BROKER_TIMEOUT",
        )));
      });
      socket.once("error", () => {

        finish(() => reject(new NativeRemotePairingCredentialStoreError(
          "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE",
        )));
      });
      socket.on("data", (chunk: Buffer) => {
        byteLength += chunk.byteLength;
        if (byteLength > MAX_RESPONSE_BYTES) {

          finish(() => reject(new NativeRemotePairingCredentialStoreError(
            "NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID",
          )));
          return;
        }
        chunks.push(Buffer.from(chunk));
        if (!chunk.includes(0x0a)) return;

        finish(() => {
          const responseBytes = Buffer.concat(chunks, byteLength);
          try {
            const response = parseResponse(responseBytes);
            if (response.status === "error") {
              reject(new NativeRemotePairingCredentialStoreError(response.code));
            } else {
              resolve(response);
            }
          } catch (error) {
            reject(error);
          } finally {
            responseBytes.fill(0);
          }
        });
      });
      socket.once("end", () => {

        finish(() => reject(new NativeRemotePairingCredentialStoreError(
          "NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID",
        )));
      });
      socket.once("connect", () => socket.end(bytes));
    });
  }
}

/** Construct the broker client from startup capabilities, or return an unavailable implementation when those capabilities are missing. */
export function nativeRemotePairingCredentialStoreFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): RemotePairingCredentialStorePort {
  const port = Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]);
  const token = environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"];
  if (token === undefined || !Number.isSafeInteger(port)) {
    return new UnavailableRemotePairingCredentialStore();
  }
  return new NativeRemotePairingCredentialStore({ get port() { return Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]); }, get token() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"]!; } });
}

/** ADR-368: the gateway key reader over the native broker, absent when the shell supplied no broker capabilities. */
export function nativeRemoteChatKeysFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): RemoteChatKeyPort | undefined {
  const port = Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]);
  const token = environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"];
  if (token === undefined || !Number.isSafeInteger(port)) return undefined;
  const store = new NativeRemotePairingCredentialStore({ get port() { return Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]); }, get token() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"]!; } });
  return { read: (handle) => store.readGatewayKey(handle) };
}

/** Refuse every credential operation when native broker capabilities were not supplied. */
class UnavailableRemotePairingCredentialStore
  implements RemotePairingCredentialStorePort
{
  /** Reject credential creation without native vault access. */
  create(_secret: Uint8Array): Promise<RemotePairingCredentialHandle> {
    return Promise.reject(new NativeRemotePairingCredentialStoreError(
      "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE",
    ));
  }

  /** Reject secret retrieval without native vault access. */
  materialize(
    _handle: RemotePairingCredentialHandle,
  ): Promise<Uint8Array> {
    return Promise.reject(new NativeRemotePairingCredentialStoreError(
      "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE",
    ));
  }

  /** Reject deletion rather than claiming a vault record is absent when the broker is unavailable. */
  delete(
    _handle: RemotePairingCredentialHandle,
  ): Promise<"deleted" | "missing"> {
    return Promise.reject(new NativeRemotePairingCredentialStoreError(
      "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE",
    ));
  }
}

/** Require exactly one newline-terminated JSON response with the supported status fields and stable error-code spelling. */
function parseResponse(bytes: Buffer): NativeBrokerOk | NativeBrokerError {
  const newline = bytes.indexOf(0x0a);
  if (newline < 1 || newline !== bytes.byteLength - 1) {
    fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
  } catch {
    fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
  }
  if (!isRecord(value)) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
  if (value["status"] === "error") {
    if (
      !hasOnlyKeys(value, ["status", "code"]) ||
      typeof value["code"] !== "string" ||
      !/^[A-Z][A-Z0-9_]{1,127}$/u.test(value["code"])
    ) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
    return { status: "error", code: value["code"] };
  }
  if (value["status"] !== "ok") {
    fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
  }
  if (!hasOnlyKeys(value, [
    "status",
    "credentialRef",
    "vaultVersion",
    "secretBase64",
  ])) fail("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID");
  return {
    status: "ok",
    ...(typeof value["credentialRef"] === "string"
      ? { credentialRef: value["credentialRef"] }
      : {}),
    ...(typeof value["vaultVersion"] === "number"
      ? { vaultVersion: value["vaultVersion"] }
      : {}),
    ...(typeof value["secretBase64"] === "string"
      ? { secretBase64: value["secretBase64"] }
      : {}),
  };
}

/** Extract and validate the opaque vault reference/version from a create response. */
function parseHandle(response: NativeBrokerOk): RemotePairingCredentialHandle {
  const handle = {
    credentialRef: response.credentialRef,
    vaultVersion: response.vaultVersion,
  };
  validateHandle(handle);
  return handle as RemotePairingCredentialHandle;
}

/** Require a UUID vault reference and positive safe-integer vault version. */
function validateHandle(input: {
  readonly credentialRef?: unknown;
  readonly vaultVersion?: unknown;
}): void {
  if (
    typeof input.credentialRef !== "string" ||
    !CREDENTIAL_REF_PATTERN.test(input.credentialRef) ||
    !Number.isSafeInteger(input.vaultVersion) ||
    (input.vaultVersion as number) < 1
  ) fail("NATIVE_CREDENTIAL_HANDLE_INVALID");
}

/** Admit only the 32-byte pairing secret shape expected by the native broker. */
function validateSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) {
    fail("NATIVE_CREDENTIAL_SECRET_INVALID");
  }
}

/** Require an object response before reading broker status fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject undeclared broker fields before operation-specific response validation. */
function hasOnlyKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): boolean {
  const names = new Set(allowed);
  return Object.keys(value).every((key) => names.has(key));
}

/** Raise a typed broker refusal using only a stable code. */
function fail(code: string): never {
  throw new NativeRemotePairingCredentialStoreError(code);
}
