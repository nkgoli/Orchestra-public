// Drive the journey clock and browser visibility events without a display or real timers.
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { scenePosition, startPlayback } from "../journey-motion/playback.js";

function display() {
  const canvas = document.createElement("canvas");
  const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn() };
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  const getContext = vi.spyOn(canvas, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("devicePixelRatio", 3);
  const box = vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 150));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);

  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  function tick(now: number) {
    expect(frames.size).toBe(1);
    const [key, callback] = [...frames][0];
    frames.delete(key);
    callback(now);
  }

  let resize!: () => void, intersect!: (visible: boolean) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(report: () => void) { resize = report; }
    observe = vi.fn();
    disconnect = disconnect;
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(report: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = isIntersecting => report([{ isIntersecting }]);
    }
    observe = vi.fn();
    disconnect = disconnect;
  });
  return {
    canvas, ctx, getContext, frames, tick, disconnect,
    resize(width: number, height: number) { box.mockReturnValue(new DOMRect(0, 0, width, height)); resize(); },
    visible(value: boolean) { intersect(value); },
    hide(value: boolean) { hidden.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange")); },
    reduce(value: boolean) { media.matches = value; media.dispatchEvent(new Event("change")); },
  };
}

/** Check scene sizing, clock continuity, suspension, and release on unmount or failure. */
export async function verifyJourneyMotionPlayback(): Promise<void> {
  let playback: ReturnType<typeof startPlayback> | undefined;
  const fixtures = { before: [], after: [() => { playback?.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }] };

  await assertUICase("A single clock changes speed without a phase jump and redraws at rest on resize", () => {
    const d = display(), paint = vi.fn();
    playback = startPlayback(d.canvas, paint, "active", 0);
    d.visible(true);
    d.tick(0);
    expect([d.canvas.width, d.canvas.height]).toEqual([800, 300]);
    expect(d.ctx.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    expect(paint).toHaveBeenCalledExactlyOnceWith(d.ctx, 800, 300, 0, "active", 0);
    d.tick(16);
    expect(paint).toHaveBeenCalledTimes(1);
    d.tick(1000);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 800, 300, 0.78, "active", 0);
    playback.setState("tools");
    d.tick(2000);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 800, 300, 1.78, "tools", 0);
    playback.setState("rest");
    expect(d.frames.size).toBe(0);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 800, 300, 1.78, "rest", 0);
    d.resize(500, 300);
    expect([d.canvas.width, d.canvas.height]).toEqual([1000, 600]);
    expect(d.ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 500, 300, 1.78, "rest", 0);
    playback.setState("active");
    d.tick(50_000);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 500, 300, 1.78, "active", 0);
  }, fixtures);

  await assertUICase("Summit follows the reported step and phase even on long or extended plans", () => {
    const code = { state: "notStarted" } as const;
    expect(scenePosition(undefined)).toBe(0);
    expect(scenePosition({ current: "mindmap", code })).toBe(0);
    expect(scenePosition({ current: "design", code })).toBe(0.2);
    expect(scenePosition({ current: "plan", code })).toBe(0.4);
    expect(scenePosition({ current: "code", code: { state: "building" } })).toBe(0.6);
    expect(scenePosition({ current: "code", code: {
      state: "building", phase: { position: 14, of: 26, title: "Lighting" },
    } })).toBeCloseTo(0.8);
    expect(scenePosition({ current: "code", code: { state: "done" } })).toBe(1);
  }, fixtures);

  await assertUICase("Travel requires a new waypoint and stops immediately at rest or with reduced motion", () => {
    const d = display(), paint = vi.fn();
    const position = () => paint.mock.calls.at(-1)?.[5];
    playback = startPlayback(d.canvas, paint, "tools", 0.2);
    d.visible(true);
    d.tick(0);
    d.tick(90_000);
    expect(position()).toBe(0.2);
    playback.setState("tools", 0.4);
    d.tick(90_600);
    expect(position()).toBeCloseTo(0.3);
    playback.setState("active", 0.4);
    d.tick(91_600);
    expect(position()).toBe(0.4);
    playback.setState("rest", 0.6);
    expect(position()).toBe(0.6);
    expect(d.frames.size).toBe(0);
    d.reduce(true);
    playback.setState("active", 0.8);
    expect(position()).toBe(0.8);
    expect(d.frames.size).toBe(0);
    d.reduce(false);
    d.tick(95_600);
    expect(position()).toBe(0.8);
  }, fixtures);

  await assertUICase("Reduced motion, hidden documents and offscreen scenes suspend work until visible", () => {
    const d = display(), paint = vi.fn();
    d.reduce(true);
    playback = startPlayback(d.canvas, paint, "tools", 0);
    d.visible(true);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(d.frames.size).toBe(0);
    d.reduce(false);
    d.tick(0);
    d.tick(500);
    d.visible(false);
    expect(d.frames.size).toBe(0);
    d.hide(true);
    d.visible(true);
    expect(d.frames.size).toBe(0);
    d.hide(false);
    d.tick(20_000);
    expect(paint).toHaveBeenLastCalledWith(d.ctx, 800, 300, 0.5, "tools", 0);
    d.reduce(true);
    expect(d.frames.size).toBe(0);
    d.reduce(false);
    expect(d.frames.size).toBe(1);
    playback.dispose();
    expect(d.disconnect).toHaveBeenCalledTimes(2);
    d.visible(true);
    d.resize(300, 150);
    playback.setState("active");
    expect(d.frames.size).toBe(0);
  }, fixtures);

  await assertUICase("Missing contexts and failed paints leave the rest of the journey usable", () => {
    const d = display();
    vi.stubGlobal("CanvasRenderingContext2D", undefined);
    const failed = vi.fn();
    startPlayback(d.canvas, vi.fn(), "active", 0, failed).dispose();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(d.getContext).not.toHaveBeenCalled();
    vi.stubGlobal("CanvasRenderingContext2D", class {});
    d.getContext.mockReturnValueOnce(null);
    startPlayback(d.canvas, vi.fn(), "active", 0, failed).dispose();
    expect(failed).toHaveBeenCalledTimes(2);
    const paint = vi.fn(() => { throw new Error("Drawing failed"); });
    playback = startPlayback(d.canvas, paint, "active", 0, failed);
    d.visible(true);
    d.tick(0);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(3);
    expect(d.disconnect).toHaveBeenCalledTimes(2);
    expect(d.frames.size).toBe(0);
  }, fixtures);
}
