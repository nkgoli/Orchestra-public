/** UI-174/NFR-SEC-001/NFR-REL-001: authenticated media transport checks inside the existing live-cockpit scenario. */
import { webcrypto } from "node:crypto";
import { expect, vi } from "vitest";
import type { ChatImageChunk, ChatImageGalleryEntry } from "@orchestra/schemas/wire";
import { assertUICase } from "../../tests/scenario-case.js";
import { assembleChatImage } from "../chat-images.js";
import { LiveCockpitClient } from "../live-cockpit.js";
import { RemoteChatClient } from "../../remote-chat/client.js";

const bytes = new Uint8Array(800_000);
bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
const bootstrap = { serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "image-fixture-session-token", instanceId: "instance-one", contractVersion: "1", serviceVersion: "fixture" };

async function imageFixture(): Promise<ChatImageGalleryEntry> {
  const contentDigest = Array.from(new Uint8Array(await webcrypto.subtle.digest("SHA-256", bytes)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return { imageId: "image-one", safeName: "generated.png", position: 1, mediaType: "image/png", byteLength: bytes.byteLength, contentDigest };
}

function chunk(image: ChatImageGalleryEntry, offset: number): ChatImageChunk {
  const part = bytes.slice(offset, offset + 786_432);
  const nextOffset = offset + part.byteLength;
  return { imageId: image.imageId, mediaType: image.mediaType, byteLength: image.byteLength, contentDigest: image.contentDigest,
    offset, nextOffset, complete: nextOffset === image.byteLength, base64: Buffer.from(part).toString("base64") };
}

/** Media has no effects to replay; content substitution and stale ownership never create a Blob. */
export async function verifyChatImageTransport(): Promise<void> {
  await assertUICase("UI-174/NFR-SEC-001: generated images verify exact metadata, progressing chunks, signatures and full SHA-256", async () => {
    const image = await imageFixture(), offsets: number[] = [];
    const blob = await assembleChatImage(image, async offset => { offsets.push(offset); return chunk(image, offset); });
    expect(offsets).toEqual([0, 786_432]);
    expect(blob.size).toBe(bytes.byteLength); expect(blob.type).toBe("image/png");
    for (const mutate of [
      (value: ChatImageChunk) => ({ ...value, imageId: "different-image" }),
      (value: ChatImageChunk) => ({ ...value, mediaType: "image/jpeg" }),
      (value: ChatImageChunk) => ({ ...value, byteLength: value.byteLength + 1 }),
      (value: ChatImageChunk) => ({ ...value, contentDigest: "f".repeat(64) }),
      (value: ChatImageChunk) => ({ ...value, offset: value.offset + 1 }),
      (value: ChatImageChunk) => ({ ...value, nextOffset: value.offset }),
      (value: ChatImageChunk) => ({ ...value, complete: true }),
      (value: ChatImageChunk) => ({ ...value, base64: "%%%" }),
      (value: ChatImageChunk) => ({ ...value, base64: "AAAA" + value.base64.slice(4) }),
    ]) await expect(assembleChatImage(image, async offset => mutate(chunk(image, offset)))).rejects.toThrow();
    const refuse = vi.fn();
    await expect(assembleChatImage({ ...image, byteLength: 64 * 1024 * 1024 + 1 }, refuse)).rejects.toThrow("CHAT_IMAGE_INVALID");
    await expect(assembleChatImage({ ...image, mediaType: "image/svg+xml" } as unknown as ChatImageGalleryEntry, refuse)).rejects.toThrow("CHAT_IMAGE_INVALID");
    expect(refuse).not.toHaveBeenCalled();
    const markup = new TextEncoder().encode("<svg>untrusted markup</svg>");
    const digest = Array.from(new Uint8Array(await webcrypto.subtle.digest("SHA-256", markup)), byte => byte.toString(16).padStart(2, "0")).join("");
    const falseImage = { ...image, byteLength: markup.byteLength, contentDigest: digest };
    await expect(assembleChatImage(falseImage, async () => ({ imageId: falseImage.imageId, mediaType: falseImage.mediaType,
      byteLength: falseImage.byteLength, contentDigest: falseImage.contentDigest, offset: 0, nextOffset: markup.byteLength, complete: true,
      base64: btoa(String.fromCharCode(...markup)) }))).rejects.toThrow("CHAT_IMAGE_CONTENT_INVALID");
    const abort = new AbortController(), reads: number[] = [];
    await expect(assembleChatImage(image, async offset => { reads.push(offset); abort.abort(); return chunk(image, offset); }, abort.signal)).rejects.toThrow();
    expect(reads).toEqual([0]);
  }, { before: [() => vi.stubGlobal("crypto", webcrypto)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174/NFR-SEC-001: native image reads use only fixed authenticated loopback routes without provider or file access", async () => {
    const image = await imageFixture(), calls: { url: URL; init?: RequestInit }[] = [];
    const client = new LiveCockpitClient(bootstrap,
      async (input, init) => { const url = new URL(String(input)); calls.push({ url, init }); return Response.json(chunk(image, Number(url.searchParams.get("offset")))); },
      { read: () => undefined, write: () => undefined, clear: () => undefined });
    const abort = new AbortController();
    expect((await client.loadChatImage("project-one", image, abort.signal)).size).toBe(image.byteLength);
    expect(calls.map(call => call.url.pathname + call.url.search)).toEqual([
      "/projects/project-one/chat-images/image-one?offset=0", "/projects/project-one/chat-images/image-one?offset=786432",
    ]);
    for (const call of calls) expect(call.init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store", redirect: "error",
      signal: abort.signal, headers: { "X-Orchestra-Session": "image-fixture-session-token" } });
    const refused = new LiveCockpitClient(bootstrap,
      async () => new Response("", { status: 403 }), { read: () => undefined, write: () => undefined, clear: () => undefined });
    await expect(refused.loadChatImage("project-one", image)).rejects.toThrow("COCKPIT_CHAT_IMAGE_REFUSED");
  }, { before: [() => vi.stubGlobal("crypto", webcrypto)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174/NFR-REL-001: remote image read failures stay certain and never become mutations or retained offline work", async () => {
    const image = await imageFixture(), requests: Record<string, unknown>[] = [];
    let sequence = 0;
    const client = new RemoteChatClient(async (input, init) => {
      if (String(input).endsWith("/sessions")) return Response.json({ sessionToken: "session_" + "s".repeat(40), sessionId: "session-one",
        computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000 });
      if (String(input).endsWith("/connection")) return Response.json({ computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000, online: true });
      const request = JSON.parse(String(init?.body)) as { requestId: string; operation: string; payload: { offset: number } };
      requests.push(request);
      return Response.json({ requestId: request.requestId, status: 200, body: chunk(image, request.payload.offset) });
    }, () => `request-${++sequence}`, () => 1);
    await client.pair("pairing_" + "p".repeat(40)); await client.connection();
    expect((await client.loadImage(image)).size).toBe(image.byteLength);
    expect(requests.map(request => request.operation)).toEqual(["image", "image"]);
    expect(requests.map(request => request.payload)).toEqual([{ imageId: image.imageId, offset: 0 }, { imageId: image.imageId, offset: 786_432 }]);
    const lost = new RemoteChatClient(async (input) => String(input).endsWith("/sessions")
      ? Response.json({ sessionToken: "session_" + "s".repeat(40), sessionId: "session-one", computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000 })
      : String(input).endsWith("/connection") ? Response.json({ computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000, online: true })
      : Promise.reject(new TypeError("lost read")), () => "lost-read", () => 1);
    await lost.pair("pairing_" + "p".repeat(40)); await lost.connection();
    await expect(lost.loadImage(image)).rejects.toMatchObject({ code: "CONNECTION_UNAVAILABLE", uncertain: false });
    await expect(lost.loadImage(image)).rejects.toMatchObject({ code: "COMPUTER_OFFLINE", uncertain: false });
    let reading: (() => void) | undefined;
    const started = new Promise<void>(resolve => { reading = resolve; });
    let held = false;
    const cancellable = new RemoteChatClient(async (input, init) => {
      if (String(input).endsWith("/sessions")) return Response.json({ sessionToken: "session_" + "s".repeat(40), sessionId: "session-one",
        computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000 });
      if (String(input).endsWith("/connection")) return Response.json({ computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt: 100_000, online: true });
      if (!held) {
        held = true; reading?.();
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
      }
      const request = JSON.parse(String(init?.body)) as { requestId: string; payload: { imageId: string; offset: number } };
      return Response.json({ requestId: request.requestId, status: 200, body: chunk({ ...image, imageId: request.payload.imageId }, request.payload.offset) });
    }, () => `cancellable-${++sequence}`, () => 1);
    await cancellable.pair("pairing_" + "p".repeat(40)); await cancellable.connection();
    const abort = new AbortController();
    const previous = cancellable.loadImage(image, abort.signal);
    const cancelled = expect(previous).rejects.toMatchObject({ name: "AbortError" });
    await started; abort.abort(); await cancelled;
    expect((await cancellable.loadImage({ ...image, imageId: "next-image" })).size).toBe(image.byteLength);
  }, { before: [() => vi.stubGlobal("crypto", webcrypto)], after: [() => vi.unstubAllGlobals()] });
}
