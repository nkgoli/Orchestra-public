/** UI-163/UI-123/UI-157: shared native/remote chat gallery behavior belongs to the existing workspace-chat scenario. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ChatImageGalleryEntry, ChatImageGalleryProjection } from "@orchestra/schemas/wire";
import { ChatImageGallery } from "../ChatImageGallery.js";
import { assertUICase } from "../../tests/scenario-case.js";
import styles from "../chat-image-gallery.css?raw";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let createUrl: ReturnType<typeof vi.fn<(blob: Blob) => string>>;
let revokeUrl: ReturnType<typeof vi.fn<(url: string) => void>>;

/** Keep URL ownership and mounts isolated from the surrounding chat scenario. */
const mount = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let serial = 0;
  createUrl = vi.fn(() => `blob:gallery-${++serial}`);
  revokeUrl = vi.fn();
  const BrowserURL = URL;
  vi.stubGlobal("URL", class extends BrowserURL {
    static createObjectURL = createUrl;
    static revokeObjectURL = revokeUrl;
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};
const unmount = async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};
const fixtures = { before: [mount], after: [unmount] };
const blob = () => new Blob(["png"], { type: "image/png" });
const entry = (imageId: string, position: number): ChatImageGalleryEntry => ({ imageId, position,
  safeName: `${imageId}.png`, mediaType: "image/png", byteLength: 3, contentDigest: "a".repeat(64) });
const gallery = (): ChatImageGalleryProjection => ({ galleryId: "gallery-1", totalCount: 3,
  images: [entry("first", 1), entry("second", 2), entry("third", 3)] });
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const click = async (name: string) => { await act(async () => button(name).click()); };
const key = async (value: string) => { await act(async () => container.querySelector("section")!
  .dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }))); };
const position = () => container.querySelector(".chat-image-gallery__position")?.textContent;

/** Simulate horizontal touch input without acquiring native capture or blocking page scroll. */
const pointer = (type: string, x: number, y: number) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { pointerType: { value: "touch" }, pointerId: { value: 1 }, clientX: { value: x }, clientY: { value: y } });
  container.querySelector(".chat-image-gallery__canvas")!.dispatchEvent(event);
  return event;
};

/** These lifecycle/interaction checks register inside the owning scenario, not as independent tests. */
export async function verifyChatImageGalleryContract(): Promise<void> {
  await assertUICase("UI-163/UI-123: service order/count render one selected image without prefetch and selection survives polling", async () => {
    const load = vi.fn<(image: ChatImageGalleryEntry, signal?: AbortSignal) => Promise<Blob | undefined>>(async () => blob());
    await act(async () => root.render(<ChatImageGallery gallery={gallery()} loadImage={load} />));
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("Generated image: first.png");
    expect(position()).toBe("1 / 3");
    expect(load).toHaveBeenCalledTimes(1);
    await click("Previous image");
    expect(position()).toBe("3 / 3");
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("Generated image: third.png");
    expect(revokeUrl).toHaveBeenCalledWith("blob:gallery-1");
    await click("Next image");
    await click("Next image");
    expect(position()).toBe("2 / 3");
    const currentUrl = container.querySelector("img")?.getAttribute("src");
    const loadCount = load.mock.calls.length;
    const updated: ChatImageGalleryProjection = { ...gallery(), totalCount: 4,
      images: [...gallery().images, entry("fourth", 4)] };
    await act(async () => root.render(<ChatImageGallery gallery={updated} loadImage={(image, signal) => load(image, signal)} />));
    expect(position()).toBe("2 / 4");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(currentUrl);
    expect(load).toHaveBeenCalledTimes(loadCount);
    await key("End");
    expect(position()).toBe("4 / 4");
    await key("Home");
    expect(position()).toBe("1 / 4");
    await key("ArrowRight");
    expect(position()).toBe("2 / 4");
    await key("ArrowLeft");
    expect(position()).toBe("1 / 4");
    expect(container.querySelector('[aria-roledescription="carousel"]')?.getAttribute("aria-keyshortcuts")).toBe("ArrowLeft ArrowRight Home End");
    expect(container.textContent).toContain("Generated image");
    expect(container.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/u);
  }, fixtures);

  await assertUICase("UI-163/NFR-REL-001: navigation/offline/unmount fence late image reads and revoke selected bytes", async () => {
    const reads: { image: ChatImageGalleryEntry; signal?: AbortSignal; resolve: (value: Blob) => void }[] = [];
    const load = (image: ChatImageGalleryEntry, signal?: AbortSignal) => new Promise<Blob>((resolve) => reads.push({ image, signal, resolve }));
    await act(async () => root.render(<ChatImageGallery gallery={gallery()} loadImage={load} />));
    expect(reads.map((read) => read.image.imageId)).toEqual(["first"]);
    await click("Next image");
    expect(reads[0]?.signal?.aborted).toBe(true);
    await act(async () => reads[0]!.resolve(blob()));
    expect(createUrl).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
    await act(async () => reads[1]!.resolve(blob()));
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("Generated image: second.png");
    await act(async () => root.render(<ChatImageGallery gallery={gallery()} loadImage={load} disabled />));
    expect(revokeUrl).toHaveBeenCalledWith("blob:gallery-1");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("disconnected");
    expect(reads).toHaveLength(2);
    await act(async () => root.render(<ChatImageGallery gallery={gallery()} loadImage={load} />));
    await act(async () => root.render(null));
    expect(reads[2]?.signal?.aborted).toBe(true);
    await act(async () => reads[2]!.resolve(blob()));
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledTimes(1);
  }, fixtures);

  await assertUICase("UI-123/UI-163: unavailable or mismatched bytes retain metadata, retry explicitly and revoke decode failures", async () => {
    const load = vi.fn<(image: ChatImageGalleryEntry, signal?: AbortSignal) => Promise<Blob | undefined>>()
      .mockRejectedValueOnce(new Error("private host path must never be rendered"))
      .mockResolvedValueOnce(new Blob(["png"], { type: "image/svg+xml" }))
      .mockResolvedValueOnce(new Blob(["too big"], { type: "image/png" }))
      .mockResolvedValueOnce(blob()).mockResolvedValueOnce(blob());
    const projected = { ...gallery(), images: [{ ...entry("first", 1), safeName: "<script>alert(1)</script>.png" }, ...gallery().images.slice(1)] };
    await act(async () => root.render(<ChatImageGallery gallery={projected} loadImage={load} />));
    expect(container.textContent).toContain("Image preview unavailable.");
    expect(container.textContent).toContain("<script>alert(1)</script>.png");
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).not.toContain("private host path");
    const retry = async () => { await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((candidate) => candidate.textContent === "Retry preview")!.click()); };
    await retry();
    await retry();
    expect(createUrl).not.toHaveBeenCalled();
    await retry();
    expect(container.querySelector("img")).not.toBeNull();
    await act(async () => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();
    expect(revokeUrl).toHaveBeenCalledTimes(1);
    await retry();
    await act(async () => root.render(null));
    expect(createUrl).toHaveBeenCalledTimes(2);
    expect(revokeUrl).toHaveBeenCalledTimes(2);
  }, fixtures);

  await assertUICase("UI-157/NFR-UX-001/UI-163: touch browsing preserves vertical scroll and expanded view restores focus", async () => {
    await act(async () => root.render(<ChatImageGallery gallery={gallery()} loadImage={async () => blob()} />));
    await act(async () => { pointer("pointerdown", 200, 100); const end = pointer("pointerup", 50, 105); expect(end.defaultPrevented).toBe(false); });
    expect(position()).toBe("2 / 3");
    await act(async () => { pointer("pointerdown", 200, 100); pointer("pointerup", 180, 250); });
    expect(position()).toBe("2 / 3");
    expect(styles).toContain("touch-action: pan-y pinch-zoom");
    expect(styles).toContain("min-width: 44px");
    expect(styles).toContain("min-height: 44px");
    expect(styles).toContain("var(--o-focus)");
    button("Expand image").focus();
    const current = container.querySelector("img")?.getAttribute("src");
    await click("Expand image");
    expect(container.querySelector("dialog")?.open).toBe(true);
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("dialog img")?.getAttribute("src")).toBe(current);
    expect(document.activeElement).toBe(button("Close expanded image"));
    await key("Escape");
    expect(container.querySelector("dialog")?.open).toBe(false);
    expect(document.activeElement).toBe(button("Expand image"));
    await click("Expand image");
    await click("Close expanded image");
    expect(document.activeElement).toBe(button("Expand image"));
    expect(createUrl).toHaveBeenCalledTimes(2);
  }, fixtures);
}
