import { useState, useSyncExternalStore } from "react";
import { LIBRARY_LIMITS as limits, type Workflow } from "@orchestra/schemas/wire/project-library";
import { useProjectLibrary, type LibraryProps } from "./use-project-library.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";

import { deviceSkills, setDeviceSkill } from "./verification-skills.js";

const examples = [
  ["Review and repair", "Review the requested change. Fix the issues you can reproduce, run the relevant checks, and submit one result with the evidence. Keep publication on hold."],
  ["Investigate a regression", "Reproduce the regression, compare against the last known good revision and identify the cause. Report the evidence and a focused fix before editing files."],
  ["Prepare a release", "Check the release scope, verify the combined changes and run the release build. List blockers and provide the exact revision and check results. Wait for approval before pushing or deploying."],
] as const;

/** Workflows expand into ordinary reviewable chat text. Existing mentions and attachments stay with the draft. */
export function insertWorkflow(source: HumanChatDraftSource, instructions: string): boolean {
  const { replyTo, sending, uploading } = source.getDelivery();
  if (replyTo || sending || uploading || !instructions.trim()) return false;
  const { draft, draftMentions } = source.getSnapshot();
  source.change(draft ? draft + "\n\n" + instructions : instructions, draftMentions);
  return true;
}

export default function WorkflowLibrary(props: LibraryProps & { source: HumanChatDraftSource; onCompose: () => void }) {
  const { source, onEditing } = props;
  const { draft } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { sending, uploading, replyTo } = useSyncExternalStore(source.subscribeDelivery, source.getDelivery);
  const { items, error, loading, save, refresh } = useProjectLibrary("workflows", props);
  const [skills, setSkills] = useState(deviceSkills);
  const [storageFailed, setStorageFailed] = useState(false);
  const [edit, setEdit] = useState<Workflow>();
  const [removing, setRemoving] = useState<string>();
  const [filter, setFilter] = useState("");
  const begin = (value?: Workflow) => { setEdit(value); onEditing(!!value); setRemoving(undefined); };
  const newWorkflow = (name = "", instructions = "") => begin({ id: crypto.randomUUID(), name, instructions });
  const duplicate = edit && items?.some(entry => entry.id !== edit.id && entry.name.toLowerCase() === edit.name.trim().toLowerCase());
  const existing = items?.some(entry => entry.id === edit?.id);
  const visible = items?.filter(w => (w.name + " " + w.instructions).toLowerCase().includes(filter.trim().toLowerCase()));
  const full = (items?.length ?? 0) >= limits.workflows;
  const update = async () => {
    if (!edit || !items || duplicate || !edit.name.trim() || !edit.instructions.trim()) return;
    const next = { ...edit, name: edit.name.trim(), instructions: edit.instructions.trim() };
    if (await save([next, ...items.filter(entry => entry.id !== edit.id)])) { setFilter(""); begin(); }
  };
  return <div className="overview-stack">
    <div className="overview-actions"><h3>{edit ? (existing ? "Edit workflow" : "New workflow") : "Saved workflows"}</h3>
      {!edit && <button className="overview-primary" disabled={!items || loading || full} onClick={() => newWorkflow()}>New workflow</button>}
    </div>
    {error && <div role="alert" className="overview-actions">{error}<button onClick={() => { begin(); refresh(); }}>
      {edit ? "Discard and reload" : "Reload"}</button></div>}
    {loading && !items && <p role="status">Loading workflows…</p>}
    {edit ? <form className="overview-form" onSubmit={event => { event.preventDefault(); void update(); }}>
      <label>Name<input autoFocus value={edit.name} required maxLength={limits.name} disabled={loading}
        onChange={event => setEdit({ ...edit, name: event.target.value })} placeholder="Weekly release review" /></label>
      {duplicate && <p role="alert">Choose a different name for this workflow.</p>}
      <label>Instructions<textarea rows={7} value={edit.instructions} required maxLength={limits.instructions} disabled={loading}
        onChange={event => setEdit({ ...edit, instructions: event.target.value })} /></label>
      <p>Saved in this project’s history. Leave out passwords and keys. Only the text is saved.</p>
      <div className="overview-actions">
        <button className="overview-primary" disabled={loading || !!duplicate || !edit.name.trim() || !edit.instructions.trim()}>Save workflow</button>
        <button type="button" disabled={loading} onClick={() => begin()}>Cancel</button>
      </div>
    </form> : items && <>
      <p>Insert instructions into your Chat draft, add the details for this run, then select Send.</p>
      {replyTo && <p>Finish your Task reply before inserting a workflow.</p>}
      {full && <p>Remove a saved workflow to create another.</p>}
      {draft.trim() && !full && <div className="overview-actions"><button disabled={loading || draft.trim().length > limits.instructions}
        onClick={() => newWorkflow("", draft.trim())}>Save current draft as workflow</button>
        {draft.trim().length > limits.instructions && <small>Shorten your draft to {limits.instructions} characters.</small>}</div>}
      {items.length > 4 && <input aria-label="Find a workflow" placeholder="Find a workflow" value={filter}
        onChange={event => setFilter(event.target.value)} />}
      {visible?.map(entry => <section key={entry.id}>
        <h4>{entry.name}</h4><p className="overview-pre">{entry.instructions}</p>
        <div className="overview-actions">
          {removing === entry.id ? <>
            <strong>Remove this workflow?</strong>
            <button disabled={loading} onClick={async () => { if (await save(items.filter(other => other.id !== entry.id))) {
              setFilter(""); setRemoving(undefined);
            } }}>Remove</button>
            <button disabled={loading} onClick={() => setRemoving(undefined)}>Keep</button>
          </> : <>
            <button className="overview-primary" disabled={loading || sending || uploading || !!replyTo}
              onClick={() => { if (insertWorkflow(source, entry.instructions)) props.onCompose(); }}>
              {draft ? "Append to draft" : "Use in Chat"}</button>
            <button disabled={loading} onClick={() => begin(entry)}>Edit</button>
            <button disabled={loading} onClick={() => setRemoving(entry.id)}>Remove</button>
          </>}
        </div>
      </section>)}
      {!visible?.length && <p>{items.length ? "No matching workflows." : "Start with your own instructions or customize an example."}</p>}
      {skills.length > 0 && <section><h4>Verification skills on this device</h4>
        <p>These instructions are available across projects. Review them before adding them to a draft.</p>
        {storageFailed && <p role="alert">Couldn’t update device storage.</p>}
        {skills.map(skill => <details key={skill.id}><summary>{skill.name}</summary>
          <p className="overview-pre">{skill.instructions}</p>
          <div className="overview-actions">
            <button disabled={loading || sending || uploading || !!replyTo || draft.includes(skill.instructions)}
              onClick={() => { if (insertWorkflow(source, skill.instructions)) props.onCompose(); }}>
              {draft.includes(skill.instructions) ? "In draft" : draft ? "Append to draft" : "Use in Chat"}</button>
            <button disabled={loading || full} onClick={() => newWorkflow(skill.name.slice(0, limits.name), skill.instructions)}>Customize for project</button>
            <button onClick={() => {
              const ok = setDeviceSkill(skill.id, false);
              setStorageFailed(!ok);
              if (ok) setSkills(deviceSkills());
            }}>Forget on device</button>
          </div></details>)}
      </section>}
      {!full && <section><h4>Starter workflows</h4>{examples.map(([name, instructions]) =>
        <button key={name} className="overview-row" disabled={loading} onClick={() => newWorkflow(name, instructions)}>
          <span><strong>{name}</strong><small>{instructions}</small></span><span>Customize</span>
        </button>)}</section>}
    </>}
  </div>;
}
