/** Delay transient recovery warnings until thirty visible, awake seconds have elapsed. */
import { useEffect, useState } from "react";

export function useConnectionRecoveryDelay(active: boolean, generation: unknown): boolean {
  const [timeout, setTimeoutState] = useState<{ generation: unknown; expired: boolean }>();
  useEffect(() => {
    setTimeoutState(undefined);
    if (!active) return;
    let previous = Date.now();
    let elapsed = 0;
    let expired = false;
    const timer = window.setInterval(() => {
      const now = Date.now();
      const delta = now - previous;
      previous = now;
      // Suspension and hidden timer throttling do not consume the warning allowance.
      if (document.visibilityState !== "visible" || delta < 0 || delta >= 20_000) {
        elapsed = 0;
        if (expired) setTimeoutState(undefined);
        expired = false;
        return;
      }
      elapsed += delta;
      if (!expired && elapsed >= 30_000) {
        expired = true;
        setTimeoutState({ generation, expired: true });
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [active, generation]);
  return active && timeout?.generation === generation && timeout?.expired === true;
}
