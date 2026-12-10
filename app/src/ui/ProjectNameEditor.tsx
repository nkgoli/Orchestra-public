/** ADR-328: rename the open project in place; loaded only when the human starts renaming. */

import { useState } from "react";

/** Enter or leaving the field saves a changed name; Escape, an empty field or an unchanged name cancels. */
export default function ProjectNameEditor({ name, onRename, onDone }: {
  readonly name: string;
  readonly onRename: (name: string) => Promise<boolean>;
  readonly onDone: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  /** Commit once; the cockpit reports a refused rename and the old name stays. */
  const save = async (): Promise<void> => {
    const next = draft.trim();
    if (saving) return;
    if (next.length === 0 || next === name) { onDone(); return; }
    setSaving(true);
    await onRename(next);
    onDone();
  };
  return <input className="factory-rail__project-name-input" aria-label="Project name" value={draft} maxLength={256}
    autoFocus disabled={saving} onFocus={(event) => event.currentTarget.select()}
    onChange={(event) => setDraft(event.target.value)} onBlur={() => void save()}
    onKeyDown={(event) => {
      if (event.key === "Enter") { event.preventDefault(); void save(); }
      else if (event.key === "Escape") { event.preventDefault(); onDone(); }
    }} />;
}
