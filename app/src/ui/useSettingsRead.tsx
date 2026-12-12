/** A failed Settings read can be repeated independently of the panel's save actions. */
import { useEffect, useEffectEvent, useState } from "react";

/** Read once per client and project. Changing panels aborts the read, including an in-flight retry. */
export function useSettingsRead<Client extends object, Value>(
  client: Client | undefined,
  load: (client: Client, signal: AbortSignal) => Promise<Value>,
  accept: (value: Value) => void,
  failure: string,
  projectId?: string,
) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const read = useEffectEvent(async (source: Client, signal: AbortSignal) => {
    try {
      const value = await load(source, signal);
      if (!signal.aborted) accept(value);
    } catch {
      if (!signal.aborted) setFailed(true);
    }
  });

  useEffect(() => {
    setFailed(false);
    if (client === undefined) return;
    const controller = new AbortController();
    void read(client, controller.signal);
    return () => controller.abort();
  }, [client, projectId, attempt]);

  return failed ? (
    <div className="settings-read-error" role="alert">
      <p>{failure}</p>
      <button type="button" onClick={() => setAttempt(value => value + 1)}>Try again</button>
    </div>
  ) : null;
}
