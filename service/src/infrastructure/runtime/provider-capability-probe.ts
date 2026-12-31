/** Exercise one selected ACP model in a disposable workspace. Only verdicts leave this module. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

import type { CapabilityReport } from "../../ports/index.js";
import type { ManagedAcpRuntimeHostLease } from "./managed-acp-runtime-host.js";

type Start = (cwd: string, access: "readOnly" | "readWrite") => Promise<ManagedAcpRuntimeHostLease>;
type Session = { cwd: string; sessionKey: string; sessionMode: string; requireExisting?: boolean };
const timeoutMs = 120_000;

// A random binary picture keeps the answer out of filenames, metadata and instructions.
// PNG grayscale with no filtering. Gray gutters separate adjacent cells of the same color.
function picture() {
  function chunk(type: string, data: Buffer) {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const answer = randomBytes(2).readUInt16BE().toString(2).padStart(16, "0");
  const side = 320;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  const pixels = Buffer.alloc((side + 1) * side, 128);
  for (let row = 0; row < side; row++) {
    const start = row * (side + 1);
    pixels[start] = 0;
    if (row % 80 < 4 || row % 80 >= 76) continue;
    for (let column = 0; column < 4; column++) {
      const x = start + 1 + column * 80;
      pixels.fill(answer[Math.floor(row / 80) * 4 + column] === "1" ? 255 : 0, x + 4, x + 76);
    }
  }
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return {
    answer,
    bytes,
    attachment: {
      relativePath: "grid.png",
      mediaType: "image/png",
      byteLength: bytes.length,
      contentDigest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

function failure(code: string | undefined) {
  return Object.assign(new Error("Provider check incomplete"), { code });
}

// Never copy exception messages, adapter payloads, filenames or arbitrary codes to the report.
function reason(value: unknown): NonNullable<CapabilityReport["reason"]> {
  const error = value as { code?: unknown; reasonCode?: unknown } | undefined;
  if (error?.code === "AUTHENTICATION_REQUIRED") return "signInRequired";
  if (error?.reasonCode === "TASK_RETRY_CONTEXT_UNAVAILABLE") return "sessionUnavailable";
  if (error?.reasonCode === "CONFIGURATION_INVALID") return "modelConfiguration";
  if (error?.code === "PROVIDER_QUOTA_EXHAUSTED") return "quotaExhausted";
  if (error?.code === "PERMISSION_DENIED") return "permissionDenied";
  if (error?.code === "TURN_TIMEOUT") return "timeout";
  if (error?.code === "TIMEOUT") return "timeout";
  if (error?.code === "DISCONNECTED") return "disconnected";
  if (error?.code === "TURN_FAILED") return "turnFailed";
  if (error?.code === "OUT_OF_SCOPE") return "fixtureChanged";
  return "checkFailed";
}

/** A turn must finish successfully on this exact request. Ignore reasoning, status and stale observations. */
async function observe(client: ManagedAcpRuntimeHostLease["client"], sessionKey: string, requestId: string) {
  let output = "",
    usedTools = false,
    completedTool = false;
  for await (const frame of client.events()) {
    if (frame.kind === "failure") throw frame;
    if (frame.kind !== "event") throw failure("DISCONNECTED");
    const p = frame.payload;
    if (p.sessionKey !== sessionKey || p.requestId !== requestId || p.replayed) continue;
    if (p.kind === "turn.failure") throw failure(p.code);
    if (p.kind === "turn.result") {
      const result = p.result as { status?: string; error?: { code?: string } } | undefined;
      if (result?.status !== "completed") throw failure(result?.error?.code ?? "TURN_FAILED");
      return { output: output.trim(), completedTool, usedTools };
    }
    const event = p.event as { type?: string; stream?: string; text?: string; status?: string; toolCallId?: string } | undefined;
    if (event?.type === "text_delta" && event.stream === "output" && typeof event.text === "string") {
      if (output.length + event.text.length > 4096) throw failure("TURN_FAILED");
      output += event.text;
    }
    if (event?.type === "tool_call") {
      usedTools = true;
      if (event.status === "completed" && typeof event.toolCallId === "string" && event.toolCallId.length) {
        completedTool = true;
      }
    }
  }
  throw failure("DISCONNECTED");
}

/** Reopen the host on each turn. A second prompt in an already open conversation cannot prove resume. */
async function runTurn(start: Start, session: Session, prompt: Record<string, unknown>, report: CapabilityReport) {
  const lease = await start(session.cwd, session.sessionMode === "oneshot" ? "readOnly" : "readWrite");
  let timer: ReturnType<typeof setTimeout> | undefined,
    timedOut = false;
  const sessionKey = session.sessionKey;
  async function run() {
    const opened = await lease.client.request<{ sessionKey: string; backend: string }>("session.start", session);
    if (opened?.sessionKey !== sessionKey || opened.backend !== "acpx") throw failure("DISCONNECTED");
    const requestId = randomUUID();
    if (timedOut) throw failure("TIMEOUT");
    report.turnsRequested++;
    const receipt = await lease.client.request<{ requestId: string; status: string }>("turn.start", {
      sessionKey,
      requestId,
      mode: "prompt",
      timeoutMs,
      ...prompt,
    });
    if (receipt?.requestId !== requestId || receipt.status !== "accepted") throw failure("TURN_FAILED");
    const result = await observe(lease.client, sessionKey, requestId);
    const closed = await lease.client.request<{ sessionKey: string; closed: boolean }>("session.close", {
      sessionKey,
      discardPersistentState: session.requireExisting === true || session.sessionMode === "oneshot",
    });
    if (closed?.sessionKey !== sessionKey || closed.closed !== true) throw failure("DISCONNECTED");
    return result;
  }
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(failure("TIMEOUT"));
        }, timeoutMs + 15_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await lease.close();
  }
}

async function exactEdit(cwd: string, expected: string) {
  const path = join(cwd, "result.txt");
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 128 || (await realpath(path)) !== path) return false;
  return (await readFile(path, "utf8")).trim() === expected;
}

/**
 * Run at most three serial turns in a fresh, caller-owned temp root. The caller supplies an exact
 * managed host factory and tears down the root. Abort on failed or uncertain execution, never replay.
 * A completed but incorrect response is evidence only for the checks it actually passed.
 */
export async function checkCapabilities({ root, start, modelPreference, imageInput = true }: {
  root: string; start: Start; modelPreference?: string; imageInput?: boolean;
}): Promise<CapabilityReport> {
  const report: CapabilityReport = { turnsRequested: 0, tools: "untested", editing: "untested", resume: "untested", vision: "untested" };
  const verdict = (passed: boolean) => (passed ? "verified" : "unproven");
  const session = {
    sessionKey: randomUUID(),
    sessionMode: "persistent",
    cwd: join(root, "workspace"),
    ...(modelPreference === undefined ? {} : { model: modelPreference }),
  };
  const token = randomBytes(16).toString("hex");
  const memory = randomBytes(16).toString("hex");
  let stage: "workspace" | "resume" | "vision" = "workspace";
  try {
    await mkdir(session.cwd);
    await writeFile(join(session.cwd, "challenge.txt"), token, { flag: "wx" });
    await writeFile(join(session.cwd, "result.txt"), "pending", { flag: "wx" });
    const first = await runTurn(
      start,
      session,
      {
        text:
          "This is a private capability check. Use your file tools or equivalent local file commands in this folder. Read challenge.txt and replace the contents of result.txt with the exact token from that file. Return only the file token. " +
          "Remember the separate session code " +
          memory +
          " for the next turn. Do not print or save that code. Do not use the network, external servers, other files or any commands except the two file operations.",
      },
      report,
    );
    if ((await realpath(session.cwd)) !== session.cwd) throw failure("OUT_OF_SCOPE");
    const edited = await exactEdit(session.cwd, token);
    report.tools = verdict(first.completedTool && (first.output === token || edited));
    report.editing = verdict(edited);
    stage = "resume";
    const second = await runTurn(
      start,
      { ...session, requireExisting: true },
      {
        text: "Return only the session code I asked you to remember in the previous turn. Do not use tools or files.",
      },
      report,
    );
    report.resume = verdict(!second.usedTools && second.output === memory);
    if (!imageInput) return { ...report, vision: "notAdvertised" };
    stage = "vision";
    const grid = picture();
    const cwd = join(root, "vision");
    await mkdir(cwd);
    await writeFile(join(cwd, grid.attachment.relativePath), grid.bytes, { flag: "wx" });
    const third = await runTurn(
      start,
      { ...session, cwd, sessionKey: randomUUID(), sessionMode: "oneshot" },
      {
        text: "Read this 4 by 4 picture directly. Black is 0, white is 1. Ignore gray borders. Read each row left to right, from top to bottom. Reply with just the 16 digits. Do not use tools or files.",
        attachments: [grid.attachment],
      },
      report,
    );
    report.vision = verdict(!third.usedTools && third.output.replace(/\s/gu, "") === grid.answer);
    return report;
  } catch (error) {
    return { ...report, stoppedAt: stage, reason: reason(error) };
  }
}
