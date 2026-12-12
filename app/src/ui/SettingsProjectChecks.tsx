/**
 * ADR-344/P10CHECKS-01: the human's checks for the current project: commands run on every submitted result, and whether a failure holds the merge.
 * ADR-480: the service suggests checks the person can add in one step; they are added only when the person chooses one and saves.
 */
import { useEffect, useState } from "react";
import type { ProjectCheckPresetView, ProjectChecksView, ProjectCheckSettingsView } from "@orchestra/schemas/wire/checks";
import type { ProjectChecksClientPort } from "../core/project-checks-port.js";
import type { ScopeDescriptor } from "../core/scope.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./settings-limits.css";
import "./settings-project-checks.css";

/** Why the service refused a check list, in words; the person's edits stay in the form. */
const REFUSALS: Readonly<Record<string, string>> = {
  PROJECT_CHECKS_TOO_MANY: "A project can have at most eight checks.",
  PROJECT_CHECKS_NAME_INVALID: "Give every check a name of up to 60 characters.",
  PROJECT_CHECKS_COMMAND_INVALID: "Give every check a command of up to 2,000 characters.",
  PROJECT_CHECKS_NAME_REPEATED: "Give each check a different name.",
  PROJECT_CHECKS_TIMEOUT_INVALID: "Stop a check after 1 to 120 minutes.",
  PROJECT_CHECKS_CHANGED: "The checks changed elsewhere. They were reloaded, so check them and save again.",
};

type Draft = { readonly commands: ProjectCheckSettingsView["commands"]; readonly holdMerge: boolean; readonly timeout: string };

// Moving or removing a row must never silently put a different pair of commands in parallel.
const separate = ({ name, command }: Draft["commands"][number]) => ({ name, command });

/** Mirror a saved list into the editable form. */
const draftOf = (view: ProjectChecksView): Draft => ({ commands: view.settings.commands.map((entry) => ({ ...entry })),
  holdMerge: view.settings.holdMerge, timeout: String(view.settings.timeoutMinutes) });

/** Edit the project's checks against the service's versioned record; a stale version reloads. */
export function SettingsProjectChecks({ scope, client }: { readonly scope: ScopeDescriptor; readonly client?: ProjectChecksClientPort }) {
  const projectId = scope.projectId;
  const [view, setView] = useState<{ readonly projectId: string; readonly value: ProjectChecksView }>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  /** Show a saved list and put it in the form. */
  const accept = (id: string, next: ProjectChecksView): void => { setView({ projectId: id, value: next }); setDraft(draftOf(next)); };

  useEffect(() => {
    setView(undefined); setDraft(undefined); setError(undefined); setStatus(undefined);
    if (client === undefined) return;
    const controller = new AbortController();
    client.load(projectId, controller.signal).then((next) => accept(projectId, next))
      .catch(() => { if (!controller.signal.aborted) setError("The checks could not be loaded."); });
    return () => controller.abort();
  }, [client, projectId]);

  if (client === undefined) {
    return <section className="factory-settings__unavailable"><h3>Checks</h3><p>Checks need a connected service.</p></section>;
  }
  const current = view?.projectId === projectId ? view.value : undefined;
  const limits = current?.limits;
  const timeout = Number(draft?.timeout ?? "");
  const timeoutValid = limits !== undefined && Number.isSafeInteger(timeout) && timeout >= limits.timeoutMinutes.minimum && timeout <= limits.timeoutMinutes.maximum;
  const names = new Set<string>();
  const rowsValid = draft?.commands.every(({ name, command }) => {
    const key = name.trim().toLowerCase();
    const valid = key !== "" && name.trim().length <= (limits?.name ?? 60) && command.trim() !== "" && command.length <= (limits?.command ?? 2000) && !names.has(key);
    names.add(key);
    return valid;
  }) ?? false;
  const settings: ProjectCheckSettingsView | undefined = draft === undefined ? undefined : { commands: draft.commands.map(entry => ({
    ...entry, name: entry.name.trim(), command: entry.command.trim() })), holdMerge: draft.holdMerge, timeoutMinutes: timeout };
  const changed = current !== undefined && settings !== undefined && JSON.stringify(settings) !== JSON.stringify(current.settings);
  const presets = current?.presets ?? [];
  const listed = new Set(draft?.commands.map(({ name }) => name.trim().toLowerCase()) ?? []);
  const valid = rowsValid && timeoutValid;

  /** Change one row of the list. */
  const edit = (index: number, field: "name" | "command", value: string): void => setDraft((before) => before === undefined ? before
    : { ...before, commands: before.commands.map((entry, at) => at === index ? { ...entry, [field]: value } : entry) });
  /** Move one check up or down; checks run in this order. */
  const move = (index: number, by: -1 | 1): void => setDraft((before) => {
    if (before === undefined || index + by < 0 || index + by >= before.commands.length) return before;
    const commands = [...before.commands];
    [commands[index], commands[index + by]] = [commands[index + by]!, commands[index]!];
    const first = Math.min(index, index + by);
    return { ...before, commands: commands.map((entry, at) => at >= first && at <= first + 2 ? separate(entry) : entry) };
  });

  /** Add a suggested check as a new row, to edit and save like any other. */
  const addPreset = (preset: ProjectCheckPresetView): void => setDraft((before) => before === undefined ? before
    : { ...before, commands: [...before.commands, { name: preset.name, command: preset.command }] });

  /** Save the whole list at once under the record version; a refusal keeps the form as typed. */
  const save = async (): Promise<void> => {
    if (current === undefined || settings === undefined || !valid || !changed) return;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      accept(projectId, await client.save(projectId, current.version, settings));
      setStatus(settings.commands.length === 0 ? "Saved. Results now merge without checks." : "Saved. The checks run on results submitted from now on.");
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(REFUSALS[code] ?? "The checks could not be saved.");
      if (code === "PROJECT_CHECKS_CHANGED") await client.load(projectId).then((next) => accept(projectId, next)).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="factory-settings__providers settings-limits settings-checks" aria-label="Checks">
      <header className="factory-settings__provider-header"><div>
        <p>Checks run in order in a clean copy of the proposed changes. Run independent checks together only if they can safely share files and ports. A failed group stops later checks.</p>
      </div></header>
      {error && <p role="alert">{error}</p>}{status && <p role="status">{status}</p>}
      {current === undefined && !error && <p role="status">Loading checks…</p>}
      {current !== undefined && draft !== undefined && limits !== undefined && (
        <form className="settings-limits__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <fieldset className="settings-limits__group">
            <legend>Checks for {scope.projectName}</legend>
            {draft.commands.length === 0 && <p className="settings-limits__about settings-empty">No checks yet. Results merge as soon as they are finished.</p>}
            {draft.commands.length > 0 && <ol className="settings-checks__list">
              {draft.commands.map((entry, index) => (
                <li key={index} className="settings-checks__row">
                  <span className="settings-checks__order" aria-hidden="true">{index + 1}</span>
                  <label><span className="settings-checks__label">Name</span><input type="text" value={entry.name} maxLength={limits.name} disabled={busy} placeholder="Tests"
                    onChange={(event) => edit(index, "name", event.target.value)} /></label>
                  <label><span className="settings-checks__label">Command</span><input type="text" className="settings-checks__command" value={entry.command} maxLength={limits.command}
                    disabled={busy} placeholder="npm test" spellCheck={false} onChange={(event) => edit(index, "command", event.target.value)} /></label>
                  <div className="settings-checks__actions">
                    <button type="button" className="settings-icon-button" disabled={busy || index === 0} aria-label={`Move ${entry.name || "check"} up`}
                      title="Move up" onClick={() => move(index, -1)}><span className="settings-checks__up"><FactoryIcon name="chevronDown" size={15} /></span></button>
                    <button type="button" className="settings-icon-button" disabled={busy || index === draft.commands.length - 1} aria-label={`Move ${entry.name || "check"} down`}
                      title="Move down" onClick={() => move(index, 1)}><FactoryIcon name="chevronDown" size={15} /></button>
                    <button type="button" className="settings-icon-button" disabled={busy} aria-label={`Remove ${entry.name || "check"}`}
                      title="Remove" onClick={() => setDraft({ ...draft, commands: draft.commands.filter((_, at) => at !== index)
                        .map((row, at) => at === index ? separate(row) : row) })}><FactoryIcon name="x" size={14} /></button>
                  </div>
                  {index > 0 && <label className="settings-checks__parallel">
                    <input type="checkbox" checked={entry.parallelWithPrevious === true} disabled={busy}
                      onChange={event => setDraft({ ...draft, commands: draft.commands.map((row, at) =>
                        at !== index ? row : event.target.checked ? { ...row, parallelWithPrevious: true } : separate(row)) })} />
                    Run alongside {draft.commands[index - 1]?.name.trim() || "previous check"}
                  </label>}
                </li>
              ))}
            </ol>}
            {!rowsValid && draft.commands.length > 0 && <p className="settings-limits__range" role="alert">Give each check its own name and a command.</p>}
            <div className="settings-checks__add">
              <button type="button" disabled={busy || draft.commands.length >= limits.commands}
                onClick={() => setDraft({ ...draft, commands: [...draft.commands, { name: "", command: "" }] })}><FactoryIcon name="plus" size={14} />Add a check</button>
            </div>
          </fieldset>
          {presets.length > 0 && <fieldset className="settings-limits__group">
            <legend>Suggested checks</legend>
            <p className="settings-limits__about">Each runs a tool at a fixed version, which npx downloads the first time it runs, or the project's own tests.
              Add one to the list above, then save.</p>
            <ul className="settings-checks__presets">
              {presets.map((preset) => {
                const added = listed.has(preset.name.trim().toLowerCase());
                return (
                  <li key={preset.id} className="settings-checks__preset">
                    <div className="settings-checks__preset-text">
                      <span className="settings-row__label">{preset.name}</span>
                      <p className="settings-limits__about">{preset.description}</p>
                      <details className="settings-checks__preset-details">
                        <summary>Command</summary>
                        <code className="settings-checks__preset-command">{preset.command}</code>
                      </details>
                    </div>
                    <button type="button" disabled={busy || added || draft.commands.length >= limits.commands} aria-label={added ? `${preset.name} added` : `Add ${preset.name}`}
                      onClick={() => addPreset(preset)}>{added ? "Added" : <><FactoryIcon name="plus" size={14} />Add</>}</button>
                  </li>
                );
              })}
            </ul>
          </fieldset>}
          <fieldset className="settings-limits__group">
            <legend>When a check fails</legend>
            <div className="settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor="checks-hold-merge">Hold the merge when a check fails</label>
                <p className="settings-limits__about" id="checks-hold-merge-help">{draft.holdMerge
                  ? "A result whose checks fail does not merge. The Agent is told what failed and can send it back to the same subagent."
                  : "Results merge as before; a failure only shows on the result's Changes card."}</p>
              </div>
              <input id="checks-hold-merge" className="settings-switch" type="checkbox" checked={draft.holdMerge} disabled={busy}
                aria-describedby="checks-hold-merge-help" onChange={(event) => setDraft({ ...draft, holdMerge: event.target.checked })} />
            </div>
            <div className="settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor="checks-timeout">Stop a check after</label>
                {!timeoutValid && <p className="settings-limits__range" role="alert">
                  Enter a whole number from {limits.timeoutMinutes.minimum} to {limits.timeoutMinutes.maximum}.</p>}
              </div>
              <div className="settings-limits__field">
                <input id="checks-timeout" className="settings-number" type="text" inputMode="numeric" value={draft.timeout} disabled={busy} aria-invalid={!timeoutValid}
                  onChange={(event) => setDraft({ ...draft, timeout: event.target.value })} />
                <span>minutes</span>
              </div>
            </div>
          </fieldset>
          <p className="settings-limits__about settings-footnote">On Windows the commands run in PowerShell, elsewhere in sh, with no credentials in their environment. Files Git ignores,
            such as installed dependencies, stay between runs, so start with an install step if your checks need one, such as <code>npm ci</code>.</p>
          <div className="settings-limits__actions">
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || !valid || !changed}>Save</button>
          </div>
        </form>
      )}
    </section>
  );
}
