/** Wake detection coalesces browser signals and leaves no work after disposal. */
import { expect, vi } from "vitest";
import { observeWorkspaceWake } from "../workspace-wake.js";
import { assertUICase } from "../../tests/scenario-case.js";

/** P10WAKERECONNECT-01/UI-106: wake signals belong to the existing service-startup scenario. */
export async function verifyWorkspaceWakeContract(): Promise<void> {
  await assertUICase("ordinary clock samples are passive; a wake reconnects once across timer, foreground and online signals", async () => {
    vi.useFakeTimers();
    const wake = vi.fn();
    const dispose = observeWorkspaceWake(wake);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wake).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 120_000);
      await vi.advanceTimersByTimeAsync(5_000);
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      expect(wake.mock.calls).toEqual([["APP_WAKE_SUSPENSION"]]);
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      expect(wake.mock.calls.at(-1)).toEqual(["APP_WAKE_PAGE_RESTORED"]);
      dispose();
      expect(vi.getTimerCount()).toBe(0);
      window.dispatchEvent(new Event("online"));
      vi.setSystemTime(Date.now() + 120_000);
      window.dispatchEvent(new Event("focus"));
      expect(wake).toHaveBeenCalledTimes(2);
    } finally { dispose(); vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("background timer throttling does not reload a minimized app; foreground consumes its pending wake once", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const wake = vi.fn();
    const dispose = observeWorkspaceWake(wake);
    try {
      for (let sample = 0; sample < 3; sample++) {
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(wake).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      expect(wake.mock.calls).toEqual([["APP_WAKE_SUSPENSION"]]);
    } finally { dispose(); visibility.mockRestore(); vi.useRealTimers(); }
  }, { before: [], after: [] });
}
