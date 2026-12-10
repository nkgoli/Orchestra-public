/** ADR-327/P10LIMITS-01: the human's adjustable limits. The main ones are edited here; the rest are listed with their limits.json status. */
import { useEffect, useMemo, useState } from "react";
import type { AdjustableLimitView, LimitSettingsView } from "@orchestra/schemas/wire/limits";
import type { LimitSettingsClientPort } from "../core/limit-settings-port.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import { SettingsTokenBudget } from "./SettingsTokenBudget.js";
import "./settings-limits.css";

/** What a skipped limits.json entry means, in words. */
const REJECTION_TEXT: Readonly<Record<LimitSettingsView["file"]["rejected"][number]["code"], string>> = {
  LIMIT_UNKNOWN: "not a limit Orchestra knows",
  LIMIT_SET_IN_SETTINGS: "set this one here in Settings",
  LIMIT_VALUE_INVALID: "not a whole number in its range",
  LIMIT_FORMER_DEFAULT: "an earlier default, so today's default applies",
};

/** Read a typed whole number, allowing spaces, commas and underscores as separators. */
const parsed = (text: string): number => Number(text.replaceAll(/[\s,_]/gu, ""));

/** Edit the Settings limits against the service's versioned record; a stale version reloads. */
export function SettingsLimits({ client, tokenBudget }: { readonly client: LimitSettingsClientPort;
  readonly tokenBudget?: Pick<TaskUsageClientPort, "loadSettings" | "saveSettings"> }) {
  const [view, setView] = useState<LimitSettingsView>();
  const [draft, setDraft] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  /** Mirror the saved values into the form. */
  const accept = (next: LimitSettingsView): void => {
    setView(next);
    setDraft(Object.fromEntries(next.limits.filter(({ source }) => source === "settings").map(({ key, value }) => [key, String(value)])));
  };

  useEffect(() => {
    const controller = new AbortController();
    client.load(controller.signal).then(accept).catch(() => { if (!controller.signal.aborted) setError("The limits could not be loaded."); });
    return () => controller.abort();
  }, [client]);

  const settingsLimits = useMemo(() => view?.limits.filter(({ source }) => source === "settings") ?? [], [view]);
  const fileLimits = useMemo(() => view?.limits.filter(({ source }) => source === "file") ?? [], [view]);
  /** A field is valid when it holds a whole number in its range. */
  const validValue = (limit: AdjustableLimitView): boolean => {
    const value = parsed(draft[limit.key] ?? "");
    return Number.isSafeInteger(value) && value >= limit.minimum && value <= limit.maximum;
  };
  const changes = settingsLimits.filter((limit) => validValue(limit) && parsed(draft[limit.key]!) !== limit.value);
  const valid = settingsLimits.every(validValue);

  /** Save every changed field at once; a value at its default clears the override. */
  const save = async (): Promise<void> => {
    if (view === undefined || !valid || changes.length === 0) return;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      accept(await client.save(view.version, Object.fromEntries(changes.map((limit) => {
        const value = parsed(draft[limit.key]!);
        return [limit.key, value === limit.default ? null : value];
      }))));
      setStatus(changes.length === 1 ? "Saved one limit." : `Saved ${changes.length} limits.`);
    } catch {
      setError("The limits could not be saved. They were reloaded, so check them and try again.");
      await client.load().then(accept).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  /** Put the template on the clipboard for the person to paste into limits.json. */
  const copyTemplate = async (): Promise<void> => {
    if (view === undefined) return;
    try {
      await navigator.clipboard.writeText(view.file.template);
      setStatus("Copied a limits.json template with every limit at its default.");
    } catch {
      setError("The template could not be copied.");
    }
  };

  return (
    <section className="factory-settings__providers settings-limits" aria-label="Limits">
      <header className="factory-settings__provider-header"><div>
        <p>Set token, model-request and other main limits here. More limits are in limits.json.</p>
      </div></header>
      {tokenBudget && <SettingsTokenBudget client={tokenBudget} />}
      {error && <p role="alert">{error}</p>}{status && <p role="status">{status}</p>}
      {!view && !error && <p role="status">Loading limits…</p>}
      {view && (
        <form className="settings-limits__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {view.groups.map((group) => {
            const limits = settingsLimits.filter((limit) => limit.group === group.id);
            return limits.length === 0 ? null : (
              <fieldset key={group.id} className="settings-limits__group">
                <legend>{group.label}</legend>
                {limits.map((limit) => {
                  const fieldValid = validValue(limit);
                  const atDefault = fieldValid && parsed(draft[limit.key]!) === limit.default;
                  return (
                    <div key={limit.key} className="settings-limits__row settings-row">
                      <div className="settings-row__text">
                        <label className="settings-row__label" htmlFor={`limit-${limit.key}`}>{limit.label}</label>
                        <p id={`limit-${limit.key}-about`} className="settings-limits__about">{limit.description} {limit.appliesLabel}</p>
                        <p id={`limit-${limit.key}-range`} className="settings-limits__range" {...(fieldValid ? {} : { role: "alert" })}>
                          {fieldValid ? `Default ${limit.default.toLocaleString()}. From ${limit.minimum.toLocaleString()} to ${limit.maximum.toLocaleString()}.`
                            : `Enter a whole number from ${limit.minimum.toLocaleString()} to ${limit.maximum.toLocaleString()}.`}
                        </p>
                      </div>
                      <div className="settings-limits__field">
                        <input id={`limit-${limit.key}`} className="settings-number" type="text" inputMode="numeric" value={draft[limit.key] ?? ""} disabled={busy}
                          aria-invalid={!fieldValid} aria-describedby={`limit-${limit.key}-about limit-${limit.key}-range`}
                          onChange={(event) => setDraft((current) => ({ ...current, [limit.key]: event.target.value }))} />
                        <span>{limit.unitLabel}</span>
                        <button type="button" className="settings-limits__default" disabled={busy || atDefault}
                          onClick={() => setDraft((current) => ({ ...current, [limit.key]: String(limit.default) }))}>
                          Use default
                        </button>
                      </div>
                    </div>
                  );
                })}
              </fieldset>
            );
          })}
          {/* P10SETTINGSDESIGN-01: Save stays in view while there are unsaved changes. */}
          <div className="settings-limits__actions" {...(changes.length > 0 ? { "data-pending": "true" } : {})}>
            {changes.length > 0 && <span>{changes.length === 1 ? "1 unsaved change" : `${changes.length} unsaved changes`}</span>}
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || !valid || changes.length === 0}>Save</button>
          </div>
        </form>
      )}
      {view && (
        <section className="settings-limits__file settings-card" aria-labelledby="limits-file-title">
          <h4 id="limits-file-title">More limits in {view.file.name}</h4>
          <p>Orchestra reads {view.file.name} from its data folder (%USERPROFILE%\.orchestra on Windows) when it starts, so a change applies after Orchestra restarts. Each entry names a limit and a whole number, such as {"\"toolCallSeconds\": 300"}. A limit left out keeps its default.</p>
          <p role="status">{view.file.status === "absent" ? `There is no ${view.file.name}, so these limits are at their defaults.`
            : view.file.status === "invalid" ? `${view.file.name} could not be read as a JSON object, so none of its entries apply. Fix it and restart Orchestra.`
              : `${view.file.name} is in use.`}</p>
          {view.file.rejected.length > 0 && <div role="alert">
            <p>These entries were skipped:</p>
            <ul>{view.file.rejected.map(({ key, code }) => <li key={`${key}:${code}`}><code>{key}</code>: {REJECTION_TEXT[code]}</li>)}</ul>
          </div>}
          <button type="button" onClick={() => void copyTemplate()}>Copy a {view.file.name} template</button>
          <details className="settings-limits__file-list">
            <summary>See the {fileLimits.length} limits {view.file.name} sets</summary>
            <table>
              <thead><tr><th scope="col">Limit</th><th scope="col">Name in {view.file.name}</th><th scope="col">File or default value</th><th scope="col">Range</th></tr></thead>
              <tbody>
                {view.groups.flatMap((group) => fileLimits.filter((limit) => limit.group === group.id)).map((limit) => (
                  <tr key={limit.key}>
                    <th scope="row"><span>{limit.label}</span><small>{limit.description}</small></th>
                    <td><code>{limit.key}</code></td>
                    <td>{limit.value.toLocaleString()} {limit.unitLabel}{limit.changed ? " (changed)" : ""}</td>
                    <td>{limit.minimum.toLocaleString()} to {limit.maximum.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </section>
      )}
    </section>
  );
}
