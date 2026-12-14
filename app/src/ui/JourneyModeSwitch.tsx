/** Confirm a change in review checkpoints before it becomes a message to the Manager. */
import { useEffect, useState } from "react";
import type { JourneyMode } from "./journey-profiles.js";
import { changeModeWords } from "./journey-requests.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./journey-mode-switch.css";

const labels = { oneShot: "One shot", guided: "Guided" };
const guidance = {
  oneShot: "The Manager will ask only about blockers and required decisions. Publishing and spending still require your approval.",
  guided: "The Manager will bring current work to a safe checkpoint and wait for your review before each new stage.",
};

/** Only the saved mode is selected. The parent handles delivery and keeps the old mode on failure. */
export function JourneyModeSwitch({ mode, locked, onMode }: {
  readonly mode: JourneyMode | undefined;
  readonly locked: boolean;
  readonly onMode: (mode: JourneyMode) => void;
}) {
  const [requested, setRequested] = useState<JourneyMode>();
  const close = () => setRequested(undefined);

  // Discard a stale choice if the project pauses, disconnects or changes mode elsewhere.
  useEffect(() => setRequested(undefined), [locked, mode]);

  return <>
    <div role="group" aria-label="Project mode" className="journey-overview__mode">
      {(["oneShot", "guided"] as const).map(choice => <button type="button" key={choice} aria-pressed={mode === choice}
        aria-haspopup={mode === choice ? undefined : "dialog"} disabled={locked}
        onClick={() => { if (mode !== choice) setRequested(choice); }}
        title={choice === "oneShot" ? "Let the Manager run the project and ask for required decisions" : "Review each stage before continuing"}>
        {labels[choice]}
      </button>)}
    </div>
    {requested && requested !== mode && !locked && <SelectionSheet className="journey-mode-confirm" onClose={close}
      title={`Switch to ${labels[requested]}?`} closeLabel="Close mode change"
      description={guidance[requested]}>
      {requested === "oneShot" && <p className="journey-mode-confirm__notice" role="note">
        <strong>Routine phases continue immediately.</strong> This includes a pending routine review. You can give feedback anytime.
      </p>}
      <p>This sends a message to the Manager in Project Chat. Your work, decisions and assignments stay in place.</p>
      <details>
        <summary>Preview message</summary>
        <p>{changeModeWords(requested)}</p>
      </details>
      <div className="journey-mode-confirm__actions">
        <button type="button" data-sheet-autofocus onClick={close}>Cancel</button>
        <button type="button" className="journey-overview__primary" onClick={() => {
          close();
          onMode(requested);
        }}>Switch to {labels[requested]}</button>
      </div>
    </SelectionSheet>}
  </>;
}
