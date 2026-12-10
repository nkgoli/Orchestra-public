/**
 * ADR-366: the render page's entry. It reads the design revision its URL was granted for from its
 * own origin, checks it against the design wire contract, and draws one screen (`?screen=<id>`) or
 * every screen. It marks the document ready once its fonts have loaded, its pictures have loaded or
 * failed (ADR-389 stage B) and the screens are painted, or marks why it could not draw them, so a
 * renderer knows when to capture. ADR-403: the bundled fonts the screens use, and the pictures behind
 * Stacks and Cards, count too.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { parseProjectDesignView, type ProjectDesignView } from "@orchestra/schemas/wire/design";
import { DesignRenderPage } from "./DesignRenderPage.js";
import "./design-render.css";

const root = document.getElementById("root");
if (root === null) throw new Error("DESIGN_RENDER_ROOT_MISSING");

/** Marks why the page could not draw, and says so in words. */
function fail(code: string): void {
  document.documentElement.dataset["designError"] = code;
  root!.textContent = "";
  const message = document.createElement("p");
  message.className = "design-render__error";
  message.textContent = "This design could not be drawn.";
  root!.append(message);
}

/** ADR-389 stage B: how long the page waits for its pictures before it draws without the slow ones. */
const PICTURE_WAIT_MS = 10_000;

/** ADR-403: the pictures drawn behind Stacks' and Cards' blocks, from the variable their surface sets. */
function backdrops(): string[] {
  const sources = [...document.querySelectorAll<HTMLElement>(".design-picture")].flatMap((element) => {
    const match = /^url\("(.+)"\)$/u.exec(element.style.getPropertyValue("--design-picture-layer").trim());
    return match === null ? [] : [match[1]!];
  });
  return [...new Set(sources)];
}

/** Every picture loaded or failed, within the wait; a failed one has drawn its placeholder by then. */
async function pictures(): Promise<void> {
  const settle = [...document.images].map((image) => image.complete ? Promise.resolve()
    : new Promise<void>((resolve) => { image.addEventListener("load", () => resolve(), { once: true }); image.addEventListener("error", () => resolve(), { once: true }); }));
  // A picture behind blocks is a background, so it is loaded alongside to know when it can be drawn; the browser keeps it for the screen.
  const behind = backdrops().map((source) => new Promise<void>((resolve) => {
    const probe = new Image();
    probe.onload = () => resolve();
    probe.onerror = () => resolve();
    probe.src = source;
  }));
  await Promise.race([Promise.all([...settle, ...behind]), new Promise<void>((resolve) => setTimeout(resolve, PICTURE_WAIT_MS))]);
}

/** Two painted frames after the fonts and pictures are ready: the screens are on screen. */
async function painted(): Promise<void> {
  // ADR-403: laying the screens out first starts the bundled fonts they use loading, so fonts.ready waits for them.
  void document.body.offsetHeight;
  await document.fonts.ready;
  await pictures();
  for (let frame = 0; frame < 2; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

try {
  const response = await fetch("./document.json", { cache: "no-store", credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error("DESIGN_RENDER_DOCUMENT_UNAVAILABLE");
  const view: ProjectDesignView = parseProjectDesignView(await response.json());
  const screenId = new URLSearchParams(location.search).get("screen");
  const screens = screenId === null ? view.screens : view.screens.filter((screen) => screen.id === screenId);
  if (screens.length === 0) throw new Error("DESIGN_RENDER_SCREEN_UNKNOWN");
  document.title = `${view.title} · Orchestra`;
  const drawn = () => {
    void painted().then(() => { document.documentElement.dataset["designReady"] = "true"; }, () => fail("DESIGN_RENDER_PAINT_FAILED"));
  };
  createRoot(root).render(<StrictMode><DesignRenderPage view={view} screens={screens} single={screenId !== null} onDrawn={drawn} /></StrictMode>);
} catch (error) {
  fail(error instanceof Error && /^DESIGN_RENDER_[A-Z_]+$/u.test(error.message) ? error.message : "DESIGN_RENDER_DOCUMENT_INVALID");
}
