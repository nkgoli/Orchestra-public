/** Provide modal selection presentation with focus restoration, dismissal controls and native radio choices. */

import { useEffect, useId, useRef, type ReactNode } from "react";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { WindowChromeSlot } from "./window-chrome-context.js";

/** UI-157/NFR-UX-001: presentation-only modal; no choice is committed on open/dismiss. */
export function SelectionSheet({ id, title, description, headerIcon, footer, children, onClose, className = "", closeLabel, closeDisabled = false }: {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly headerIcon?: ReactNode;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly className?: string;
  readonly closeLabel?: string;
  readonly closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current!;
    const previousFocus = document.activeElement;
    dialog.showModal();
    // Focusing an action, not search, keeps the touch keyboard out of the way on entry.
    dialog.querySelector<HTMLElement>("[data-sheet-autofocus]")?.focus();

    return () => {
      dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);
  return <dialog ref={ref} id={id} className={`factory-selection-sheet ${className}`}
    aria-labelledby={titleId} aria-describedby={description === undefined ? undefined : descriptionId}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!closeDisabled) onClose(); }}
    onClick={(event) => {
      if (closeDisabled || event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}>
    {/* A dialog's title bar is not the page's banner. */}
    <div className="factory-selection-sheet__header">
      {headerIcon}
      <div><h2 id={titleId}>{title}</h2>{description !== undefined && <p id={descriptionId}>{description}</p>}</div>
      <button type="button" className="factory-selection-sheet__close" aria-label={closeLabel ?? `Close ${title}`} onClick={onClose} disabled={closeDisabled}><FactoryIcon name="x" /></button>
    </div>
    <div className="factory-selection-sheet__body">{children}</div>
    {footer}
    <WindowChromeSlot modal />
  </dialog>;
}

/** Native radios preserve keyboard semantics while presenting direct, touch-sized choices. */
export function ChoiceChips<T extends string>({ label, accessibleLabel = label, hint, value, options, disabled = false, onChange }: {
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly hint?: string | undefined;
  readonly value: T;
  readonly options: readonly (readonly [T, string])[];
  readonly disabled?: boolean;
  readonly onChange: (value: T) => void;
}) {
  const name = useId();
  return <fieldset className="factory-choice-chips" data-options={options.length} role="radiogroup" aria-label={accessibleLabel} disabled={disabled}>
    <legend>{label}{hint && <small>{hint}</small>}</legend>
    <div>{options.map(([id, text]) => <label key={id} className="factory-choice-chip" data-selected={id === value}>
      <input type="radio" name={name} value={id} checked={id === value} onChange={() => onChange(id)} />
      <span>{text}</span>
    </label>)}</div>
  </fieldset>;
}
