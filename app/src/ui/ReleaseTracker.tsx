import { useMemo, useState } from "react";
import { LIBRARY_LIMITS, type ReleaseNote } from "@orchestra/schemas/wire/project-library";
import type { GitChangeReference, ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { recentChanges, releaseStages } from "./project-overview-model.js";
import { type LibraryProps, useProjectLibrary } from "./use-project-library.js";

const fields = [
  ["pushed", "Push", "Remote branch and push receipt"],
  ["deployed", "Deployment", "Environment and deployment ID"],
  ["productionVerified", "Production check", "What passed, and when"],
] as const;
const empty = { pushed: "", deployed: "", productionVerified: "" };

export default function ReleaseTracker(props: LibraryProps & {
  projection: ProjectCockpitProjection; onChange(change: GitChangeReference): void;
}) {
  const { items, loading, error, refresh, save } = useProjectLibrary("releases", props);
  const { projection } = props;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const [edit, setEdit] = useState<ReleaseNote>();
  const [remove, setRemove] = useState(false);
  const begin = (value?: ReleaseNote) => { setEdit(value); setRemove(false); props.onEditing(!!value); };
  const changes = useMemo(() => recentChanges(projection.gitChanges), [projection.gitChanges]);
  const tasks = useMemo(() => new Map(projection.workHierarchy?.items.map(t => [t.id, t])), [projection.workHierarchy]);
  const recorded = new Map(items?.map(item => [item.candidateId, item]));
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const visible = changes.filter(change => {
    const task = tasks.get(change.workItemId);
    const note = recorded.get(change.candidateId);
    return matches([task?.title, task?.key, change.workItemId, change.commitSha, change.branch, note?.releaseSha,
      note?.pushed, note?.deployed, note?.productionVerified].join(" "));
  });
  const older = items?.filter(note => !changes.some(change => change.candidateId === note.candidateId && change.commitSha === note.commitSha)
    && matches([note.commitSha, note.releaseSha, note.pushed, note.deployed, note.productionVerified].join(" ")));
  const original = edit && recorded.get(edit.candidateId);
  const valid = edit && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(edit.releaseSha) &&
    (edit.pushed.trim() || edit.deployed.trim()) && (!edit.productionVerified.trim() || !!edit.deployed.trim());
  const submit = async () => {
    if (!edit || !items || (!valid && !remove)) return;
    const others = items.filter(note => note.candidateId !== edit.candidateId);
    if (await save(remove ? others : [{ ...edit, pushed: edit.pushed.trim(), deployed: edit.deployed.trim(),
      productionVerified: edit.productionVerified.trim() }, ...others])) begin();
  };
  return <div className="overview-stack">
    <div className="overview-actions"><h3>{edit ? "Release evidence" : "Release tracking"}</h3>
      {!edit && <button disabled={loading} onClick={refresh}>Refresh evidence</button>}
    </div>
    {error && <div role="alert" className="overview-actions">{error}<button onClick={() => { begin(); refresh(); }}>
      {edit ? "Discard and reload" : "Reload"}</button></div>}
    {edit ? <form className="overview-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <p>Candidate <code>{edit.commitSha}</code></p>
      <p>Record only steps you’ve confirmed for this release. Keep secrets out of these notes. Recording evidence won’t push or deploy code.</p>
      <label>Release commit<input value={edit.releaseSha} disabled={loading || remove} spellCheck={false}
        maxLength={64} onChange={e => setEdit({ ...edit, ...empty, releaseSha: e.target.value.trim().toLowerCase() })} /></label>
      <small>Use the full commit ID deployed or pushed. Changing it clears the fields below for the new revision.</small>
      {fields.map(([key, label, hint]) => <label key={key}>{label}
        <input maxLength={LIBRARY_LIMITS.receipt} disabled={loading || remove} placeholder={hint} value={edit[key]}
          onChange={e => setEdit({ ...edit, [key]: e.target.value })} />
      </label>)}
      {!remove && edit.productionVerified.trim() && !edit.deployed.trim() && <p role="alert">Identify the deployment before recording a production check.</p>}
      {remove && <strong>Remove these notes? The Git and check records will remain.</strong>}
      <div className="overview-actions">
        <button disabled={loading || (!remove && !valid)} className="overview-primary">{remove ? "Confirm removal" : "Save evidence"}</button>
        <button type="button" disabled={loading} onClick={() => remove ? setRemove(false) : begin()}>Cancel</button>
        {original && !remove && <button type="button" disabled={loading} onClick={() => setRemove(true)}>Remove notes</button>}
      </div>
    </form> : <>
      <p>Orchestra tracks submissions, project checks and local merges. Add evidence for later steps once you’ve confirmed them.</p>
      <input type="search" aria-label="Filter releases" placeholder="Find a Task, branch, commit or deployment" value={query}
        onChange={e => { setQuery(e.target.value); setLimit(12); }} />
      {projection.gitChangesTruncated && <small>Only recent Git changes are available. Earlier release notes are listed separately.</small>}
      {!visible.length && !older?.length && <p>{query ? "No matching releases." : "No Git submissions in the current view."}</p>}
      {visible.slice(0, limit).map(change => {
        const task = tasks.get(change.workItemId);
        const stored = recorded.get(change.candidateId);
        const note = stored?.commitSha === change.commitSha ? stored : undefined;
        return <section key={change.candidateId} className="release-entry">
          <h4>{task?.title ?? change.branch}</h4>
          <small>{task?.key ?? change.workItemId} · <code title={change.commitSha}>{change.commitSha.slice(0, 10)}</code> · {new Date(change.sealedAt).toLocaleString()}</small>
          <ol className="release-stages">{releaseStages(change, note).map(([label, value, state]) =>
            <li key={label} data-state={state}><b>{label}</b><span>{state === "pending" && !items && value === "Unconfirmed" ?
              (loading ? "Loading…" : "Unavailable") : value}</span></li>)}</ol>
          {change.revertedBy && <p>Local merge reversed by <code>{change.revertedBy.slice(0, 10)}</code>. External records describe the earlier release.</p>}
          {note && <details><summary>Evidence for <code>{note.releaseSha.slice(0, 10)}</code></summary>
            {fields.map(([key, label]) => note[key] && <p key={key}><b>{label}</b> · {note[key]}</p>)}</details>}
          <div className="overview-actions">
            <button onClick={() => props.onChange(change)}>Review changes</button>
            <button disabled={!items || loading || (!!stored && !note)} onClick={() => begin(note ?? {
              candidateId: change.candidateId, commitSha: change.commitSha, releaseSha: change.commitSha, ...empty })}>
              {note ? "Edit evidence" : "Record evidence"}</button>
          </div>
        </section>;
      })}
      {visible.length > limit && <button onClick={() => setLimit(n => n + 12)}>Show more submissions</button>}
      {!!older?.length && <section><h4>Evidence outside the current Git history view</h4>
        {older.map(note => <button className="overview-row" key={note.candidateId} onClick={() => begin(note)}>
          <span><b>{note.releaseSha.slice(0, 10)}</b> · {note.deployed || note.pushed}</span><span>View evidence</span>
        </button>)}</section>}
    </>}
  </div>;
}
