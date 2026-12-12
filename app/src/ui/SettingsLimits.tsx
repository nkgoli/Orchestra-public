/** ADR-327/P10LIMITS-01: the human's adjustable limits. The main ones are edited here; the rest are listed with their limits.json status. */
import { useSettingsRead } from "./useSettingsRead.js";
import { useEffect, useMemo, useRef, useState } from "react";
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
  const [filter, setFilter] = useState("");
  const [budgetOpened, setBudgetOpened] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string>();
  const revealEdit = useRef<string | undefined>(undefined);

  /** Mirror the saved values into the form. */
  const accept = (next: LimitSettingsView): void => {
    setView(next);
    setDraft(Object.fromEntries(next.limits.filter(({ source }) => source === "settings").map(({ key, value }) => [key, String(value)])));
  };

  const readError = useSettingsRead(client, (source, signal) => source.load(signal),
    accept, "The limits could not be loaded.");

  const settingsLimits = useMemo(() => view?.limits.filter(({ source }) => source === "settings") ?? [], [view]);
  const fileLimits = useMemo(() => view?.limits.filter(({ source }) => source === "file") ?? [], [view]);
  /** A field is valid when it holds a whole number in its range. */
  const validValue = (limit: AdjustableLimitView): boolean => {
    const value = parsed(draft[limit.key] ?? "");
    return Number.isSafeInteger(value) && value >= limit.minimum && value <= limit.maximum;
  };
  const changes = settingsLimits.filter((limit) => !validValue(limit) || parsed(draft[limit.key]!) !== limit.value);
  const valid = changes.every(validValue);
  const words = filter.toLocaleLowerCase().trim().split(/\s+/u);
  const visible = settingsLimits.filter((limit) => {
    const group = view?.groups.find(({ id }) => id === limit.group);
    const text = [group?.label, limit.label, limit.key, limit.unitLabel, limit.description].join(" ").toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
  const hiddenChanges = changes.filter((limit) => !visible.includes(limit));
  // Clearing a filter can reveal a field several screens away. Take focus there after the rows return.
  useEffect(() => {
    if (revealEdit.current !== undefined) {
      document.getElementById(`limit-${revealEdit.current}`)?.focus();
      revealEdit.current = undefined;
    }
  }, [filter]);
  const edit = (key: string, value: string) => {
    setError(undefined);
    setStatus(undefined);
    setDraft((current) => ({ ...current, [key]: value }));
  };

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
      setCopyNotice("Copied a limits.json template with every limit at its default.");
    } catch {
      setCopyNotice("The template could not be copied.");
    }
  };

  return (
    <section className="factory-settings__providers settings-limits" aria-label="Limits">
      {tokenBudget && <details className="settings-limits__budget" onToggle={event => {
        if (event.currentTarget.open) setBudgetOpened(true);
      }}>
        <summary>Token budget and model requests</summary>
        {/* Defer the independent read until requested, then keep unsaved input on collapse. */}
        {budgetOpened && <SettingsTokenBudget client={tokenBudget} />}
      </details>}
      {!view && (readError ?? <p role="status">Loading limits…</p>)}
      {view && <>
        <div className="settings-limits__filter">
          <input type="search" data-settings-find aria-label="Filter editable limits" placeholder="Filter limits by keyword" value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filter) {
                event.preventDefault();
                event.stopPropagation();
                setFilter("");
              }
            }} />
          <span role="status">{visible.length} of {settingsLimits.length} limits</span>
        </div>
        {visible.length === 0 && <p>No editable limits match. Try a different keyword or clear the filter.</p>}
        <form className="settings-limits__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {view.groups.map((group) => {
            const limits = visible.filter((limit) => limit.group === group.id);
            return limits.length === 0 ? null : (
              <fieldset key={group.id} className="settings-limits__group">
                <legend>{group.label}</legend>
                {limits.map((limit) => {
                  const fieldValid = validValue(limit);
                  const atDefault = fieldValid && parsed(draft[limit.key]!) === limit.default;
                  return (
                    <div key={limit.key} className="settings-limits__row settings-row" data-edited={changes.includes(limit) || undefined}>
                      <div className="settings-row__text">
                        <label className="settings-row__label" htmlFor={`limit-${limit.key}`}>{limit.label}</label>
                        <p id={`limit-${limit.key}-about`} className="settings-limits__about">{limit.description} {limit.appliesLabel}</p>
                        <p id={`limit-${limit.key}-range`} className="settings-limits__range" {...(fieldValid ? {} : { role: "alert" })}>
                          {fieldValid ? `Default ${limit.default.toLocaleString()} · Range ${limit.minimum.toLocaleString()}–${limit.maximum.toLocaleString()}`
                            : `Enter a whole number from ${limit.minimum.toLocaleString()} to ${limit.maximum.toLocaleString()}.`}
                        </p>
                      </div>
                      <div className="settings-limits__field">
                        <input id={`limit-${limit.key}`} className="settings-number" type="text" inputMode="numeric" value={draft[limit.key] ?? ""} disabled={busy}
                          aria-invalid={!fieldValid} aria-describedby={`limit-${limit.key}-about limit-${limit.key}-range`}
                          onChange={(event) => edit(limit.key, event.target.value)} />
                        <span>{limit.unitLabel}</span>
                        <button type="button" className="settings-limits__default" disabled={busy || atDefault}
                          aria-label={`Use default for ${limit.label}`} onClick={() => edit(limit.key, String(limit.default))}>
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
          <div className="settings-limits__actions" {...(changes.length > 0 || error ? { "data-pending": "true" } : {})}>
            {changes.length > 0 && <>
              <span role="status">{valid ? (changes.length === 1 ? "1 unsaved change" : `${changes.length} unsaved changes`)
                : "Check the highlighted values."}</span>
              {hiddenChanges.length > 0 && <button type="button" disabled={busy} onClick={() => {
                revealEdit.current = (hiddenChanges.find((limit) => !validValue(limit)) ?? hiddenChanges[0])?.key;
                setFilter("");
              }}>Show {hiddenChanges.length} hidden {hiddenChanges.length === 1 ? "edit" : "edits"}</button>}
              <button type="button" disabled={busy} onClick={() => { accept(view); setError(undefined); setStatus("Changes discarded."); }}>Discard</button>
            </>}
            {error && <p role="alert">{error}</p>}
            {status && <p role="status">{status}</p>}
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || !valid || changes.length === 0}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </form>
      </>}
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
          {copyNotice && <p role="status">{copyNotice}</p>}
          <details className="settings-limits__file-list">
            <summary>See the {fileLimits.length} limits {view.file.name} sets</summary>
            <div className="settings-limits__table" role="region" aria-label="File limits" tabIndex={0}>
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
            </div>
          </details>
        </section>
      )}
    </section>
  );
}
