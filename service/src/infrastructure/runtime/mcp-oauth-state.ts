/** Private OAuth adapter state. Only ciphertext leaves this process; native custody supplies its endpoint-bound key. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";

export interface McpOAuthPrivateState {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  expiresAt?: number;
  redirectPort?: number;
}
export interface McpOAuthStateStore {
  read(): Promise<McpOAuthPrivateState>;
  save(state: McpOAuthPrivateState): Promise<void>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

// A private storage/protocol bound, not an agent context or Task budget.
const MAX_STATE_BYTES = 512 * 1024;
const MAGIC = Buffer.from("OMOA1");

/** One writer owns the native directory/file lease for the entire account-adapter lifetime. */
export class EncryptedMcpOAuthStateStore implements McpOAuthStateStore {
  private readonly file: string;
  private readonly aad: Buffer;
  private closed = false;
  private closing = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(root: string, accountId: string, private readonly key: Buffer, endpoint: string,
    private readonly release: () => Promise<void>) {
    if (!isAbsolute(root) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(accountId) || key.length !== 32) throw new Error("MCP_OAUTH_STORE_INVALID");
    this.file = join(root, `${accountId}.bin`);
    this.aad = Buffer.from(`orchestra.mcp-oauth.v1:${accountId}:${createHash("sha256").update(endpoint).digest("hex")}`);
  }

  async read(): Promise<McpOAuthPrivateState> {
    this.assertOpen();
    await this.writes;
    const expected = await safeFile(this.file);
    if (!expected) return {};
    const handle = await open(this.file, "r");
    let sealed: Buffer;
    try {
      const actual = await handle.stat();
      if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.nlink !== 1 || actual.size > MAX_STATE_BYTES + 33) throw new Error("MCP_OAUTH_STORE_INVALID");
      const bounded = Buffer.alloc(MAX_STATE_BYTES + 34);
      let count = 0;
      while (count < bounded.length) { const read = await handle.read(bounded, count, bounded.length - count, null); if (!read.bytesRead) break; count += read.bytesRead; }
      sealed = Buffer.from(bounded.subarray(0, count)); bounded.fill(0);
    } finally { await handle.close(); }
    if (sealed.length > MAX_STATE_BYTES + 33 || sealed.length < 33 || !sealed.subarray(0, 5).equals(MAGIC)) throw new Error("MCP_OAUTH_STORE_INVALID");
    let bytes: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, sealed.subarray(5, 17));
      decipher.setAAD(this.aad); decipher.setAuthTag(sealed.subarray(17, 33));
      bytes = Buffer.concat([decipher.update(sealed.subarray(33)), decipher.final()]);
      const state: unknown = JSON.parse(bytes.toString("utf8"));
      if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error();
      return state as McpOAuthPrivateState;
    } catch { throw new Error("MCP_OAUTH_STORE_INVALID"); }
    finally { bytes?.fill(0); sealed.fill(0); }
  }

  async save(state: McpOAuthPrivateState): Promise<void> {
    this.assertOpen();
    const bytes = Buffer.from(JSON.stringify(state));
    if (bytes.length > MAX_STATE_BYTES) { bytes.fill(0); throw new Error("MCP_OAUTH_STORE_LIMIT"); }
    const write = this.writes.then(async () => {
      await safeFile(this.file);
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, nonce);
      cipher.setAAD(this.aad);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), encrypted])); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, this.file);
      } finally { encrypted.fill(0); await unlink(temporary).catch(() => undefined); }
    }).finally(() => bytes.fill(0));
    this.writes = write.catch(() => undefined);
    return await write;
  }

  async clear(): Promise<void> {
    this.assertOpen();
    const clear = this.writes.then(async () => { await safeFile(this.file); await unlink(this.file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw new Error("MCP_OAUTH_STORE_UNAVAILABLE"); }); });
    this.writes = clear.catch(() => undefined); await clear;
  }
  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true; await this.writes; this.closed = true; this.key.fill(0); await this.release();
  }
  private assertOpen(): void { if (this.closed || this.closing) throw new Error("MCP_OAUTH_STORE_CLOSED"); }
}

/** Called before native lease acquisition; the native owner then pins the directory against substitution. */
export async function prepareMcpOAuthDirectory(root: string): Promise<void> {
  if (!isAbsolute(root)) throw new Error("MCP_OAUTH_STORE_INVALID");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw new Error("MCP_OAUTH_STORE_INVALID");
}
async function safeFile(file: string) {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_STATE_BYTES + 33)) throw new Error("MCP_OAUTH_STORE_INVALID");
  return info;
}
