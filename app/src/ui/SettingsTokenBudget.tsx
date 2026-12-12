/** ADR-256/P10TOKENS-01: the user's per-Task token limit. Only the human sets it; agents never raise it. */
import { useSettingsRead } from "./useSettingsRead.js";
import { useId, useState } from "react";
import type { TaskTokenBudgetSettingsView } from "@orchestra/schemas/wire/task-usage";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";

/** Edit the limit against the service's versioned settings. */
export function SettingsTokenBudget({ client }: { readonly client: Pick<TaskUsageClientPort, "loadSettings" | "saveSettings"> }) {
  const [settings, setSettings] = useState<TaskTokenBudgetSettingsView>();
  const [enabled, setEnabled] = useState(true);
  const [limit, setLimit] = useState("");
  const [requestsEnabled, setRequestsEnabled] = useState(true);
  const [requestLimit, setRequestLimit] = useState("");
  const [useRequestDefault, setUseRequestDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const id = useId();

  /** Mirror saved settings into the form. */
  const accept = (next: TaskTokenBudgetSettingsView): void => {
    setSettings(next);
    setEnabled(next.taskTokenLimit !== null);
    setLimit(String(next.taskTokenLimit ?? next.defaultTaskTokenLimit));
    setRequestsEnabled(next.executionRequestLimit !== null);
    setRequestLimit(String(next.executionRequestLimit ?? next.defaultExecutionRequestLimit ?? ""));
    setUseRequestDefault(next.useDefaultExecutionRequestLimit === true);
  };

  const readError = useSettingsRead(client, (source, signal) => source.loadSettings(signal),
    accept, "The token budget could not be loaded.");

  const parsed = Number(limit.replaceAll(/[\s,_]/gu, ""));
  const tokensValid = settings !== undefined && (!enabled || (Number.isSafeInteger(parsed) &&
    parsed >= settings.minimumTaskTokenLimit && parsed <= settings.maximumTaskTokenLimit));
  const hasRequestSettings = settings?.executionRequestLimit !== undefined && settings.minimumExecutionRequestLimit !== undefined &&
    settings.maximumExecutionRequestLimit !== undefined && settings.defaultExecutionRequestLimit !== undefined;
  const parsedRequests = Number(requestLimit.replaceAll(/[\s,_]/gu, ""));
  const requestsValid = !hasRequestSettings || useRequestDefault || !requestsEnabled || (Number.isSafeInteger(parsedRequests) &&
    parsedRequests >= settings!.minimumExecutionRequestLimit! && parsedRequests <= settings!.maximumExecutionRequestLimit!);
  const valid = tokensValid && requestsValid;

  /** Save the limit; a stale version reloads the current settings. */
  const save = async (): Promise<void> => {
    if (settings === undefined || !valid) return;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      accept(await (hasRequestSettings
        ? useRequestDefault
          ? client.saveSettings(settings.version, enabled ? parsed : null, undefined, true)
          : client.saveSettings(settings.version, enabled ? parsed : null, requestsEnabled ? parsedRequests : null)
        : client.saveSettings(settings.version, enabled ? parsed : null)));
      setStatus(enabled ? "Saved. Tasks pause when they reach this limit." : "Saved. The per-execution token limit is off.");
    } catch {
      setError("The token budget could not be saved.");
      await client.loadSettings().then(accept).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  // P10SETTINGSDESIGN-01: each choice is one row, its words on the left and its control on the right.
  return (
    <section className="factory-settings__providers settings-token-budget" aria-label="Token budget">
      <header className="factory-settings__provider-header"><div>
        <p>These per-execution limits apply across projects. Retrying renews the Task allowance and keeps its usage history. Project limits still apply.</p>
      </div></header>
      {error && <p role="alert">{error}</p>}{status && <p role="status">{status}</p>}
      {!settings && (readError ?? <p role="status">Loading token budget…</p>)}
      {settings && (
        <form className="factory-settings__provider-form settings-card" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <div className="settings-row">
            <div className="settings-row__text">
              <label className="settings-row__label" htmlFor={`${id}-tokens-on`}>Limit tokens per Task execution</label>
              <p className="settings-row__help" id={`${id}-tokens-on-help`}>Cache reads count at {Math.round(settings.cacheReadWeight * 100)}%. Default {settings.defaultTaskTokenLimit.toLocaleString()}.</p>
            </div>
            <input id={`${id}-tokens-on`} className="settings-switch" type="checkbox" checked={enabled} disabled={busy}
              aria-describedby={`${id}-tokens-on-help`} onChange={(event) => setEnabled(event.target.checked)} />
          </div>
          <div className="settings-row">
            <div className="settings-row__text">
              <label className="settings-row__label" htmlFor={`${id}-tokens`}>Tokens per execution</label>
              {!tokensValid && <p className="settings-row__help" role="alert">Enter a whole number from {settings.minimumTaskTokenLimit.toLocaleString()} to {settings.maximumTaskTokenLimit.toLocaleString()}.</p>}
            </div>
            <input id={`${id}-tokens`} className="settings-number" type="text" inputMode="numeric" value={limit} disabled={busy || !enabled} aria-invalid={!tokensValid}
              onChange={(event) => setLimit(event.target.value)} />
          </div>
          {hasRequestSettings && <fieldset className="settings-subsection">
            <legend>Model request limit</legend>
            <p>For OpenRouter, Ollama, NVIDIA and custom APIs. Default {settings.defaultExecutionRequestLimit?.toLocaleString()} requests per execution.</p>
            <details>
              <summary>How requests are counted</summary>
              <p>Each response after a tool result counts as a new request. With a token budget, only requests without reported token usage count toward this limit. With the budget off, every request counts.</p>
              <p>Changes apply to new executions without restarting the app. To resume paused work, save your changes, then retry the Task or start a new Agent turn. Token limits still apply.</p>
            </details>
            {settings.useDefaultExecutionRequestLimit !== undefined && <div className="settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor={`${id}-requests-default`}>Use limits.json or default for model requests</label>
                <p className="settings-row__help" id={`${id}-requests-default-help`}>In limits.json use <code>executionRequestLimit</code>. File edits apply after an app restart. Turn this off to use the value you set here.</p>
              </div>
              <input id={`${id}-requests-default`} className="settings-switch" type="checkbox" checked={useRequestDefault} disabled={busy}
                aria-describedby={`${id}-requests-default-help`} onChange={(event) => setUseRequestDefault(event.target.checked)} />
            </div>}
            <div className="settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor={`${id}-requests-on`}>Limit model requests per execution</label>
              </div>
              <input id={`${id}-requests-on`} className="settings-switch" type="checkbox" checked={requestsEnabled} disabled={busy || useRequestDefault}
                onChange={(event) => setRequestsEnabled(event.target.checked)} />
            </div>
            <div className="settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor={`${id}-requests`}>Model requests per execution</label>
                {!requestsValid && <p className="settings-row__help" role="alert">Enter a whole number from {settings.minimumExecutionRequestLimit?.toLocaleString()} to {settings.maximumExecutionRequestLimit?.toLocaleString()}.</p>}
              </div>
              <input id={`${id}-requests`} className="settings-number" type="text" inputMode="numeric" value={requestLimit}
                disabled={busy || useRequestDefault || !requestsEnabled} aria-invalid={!requestsValid} onChange={(event) => setRequestLimit(event.target.value)} />
            </div>
          </fieldset>}
          <div className="settings-card__actions">
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || !valid}>Save</button>
          </div>
        </form>
      )}
    </section>
  );
}
