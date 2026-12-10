/** Observe browser suspension and restored connectivity without touching Tasks or commands. */
export function observeWorkspaceWake(onWake: (reason: "APP_WAKE_SUSPENSION" | "APP_WAKE_ONLINE" | "APP_WAKE_PAGE_RESTORED") => void): () => void {
  let lastSample = Date.now();
  let lastWake = -Infinity;
  let pending: Parameters<typeof onWake>[0] | undefined;
  const notify = (reason: Parameters<typeof onWake>[0]): void => {
    const now = Date.now();
    if (now - lastWake >= 1_000 || now < lastWake) { lastWake = now; onWake(reason); }
  };
  /** A delayed timer or foreground event after suspension needs fresh authenticated reads. */
  const sample = (): void => {
    const now = Date.now();
    const elapsed = now - lastSample;
    lastSample = now;
    if (elapsed >= 20_000 || elapsed < 0) pending = "APP_WAKE_SUSPENSION";
    // Background WebViews throttle timers too. Remember the gap, then recover
    // once when shown, rather than reloading a minimized app every minute.
    if (document.visibilityState === "visible" && pending !== undefined) {
      const reason = pending;
      pending = undefined;
      notify(reason);
    }
  };
  const foreground = (): void => { if (document.visibilityState === "visible") sample(); };
  const online = (): void => { lastSample = Date.now(); pending = "APP_WAKE_ONLINE"; foreground(); };
  const pageshow = (event: PageTransitionEvent): void => { if (event.persisted) { lastSample = Date.now(); pending = "APP_WAKE_PAGE_RESTORED"; } sample(); };
  const timer = setInterval(sample, 5_000);
  document.addEventListener("visibilitychange", foreground);
  window.addEventListener("focus", sample);
  window.addEventListener("online", online);
  window.addEventListener("pageshow", pageshow);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", foreground);
    window.removeEventListener("focus", sample);
    window.removeEventListener("online", online);
    window.removeEventListener("pageshow", pageshow);
  };
}
