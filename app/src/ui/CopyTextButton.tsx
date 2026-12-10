/** UI-121/152/159, ADR-073: explicit copying of available message text, never a command. */
import { useState } from "react";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";

/** Copy the complete source and scope feedback to that source so streaming updates do not show a stale success state. */
export function CopyTextButton({ text }: { readonly text: string }) {
  const [result, setResult] = useState<{ text: string; status: "copying" | "copied" | "failed" }>();
  const status = result?.text === text ? result.status : undefined;
  // Associate feedback with the copied source. Streaming text keeps its focused
  // button, and an older asynchronous result cannot overwrite a newer copy.
  /** Capture the selected source for the asynchronous clipboard write and retain any newer source-bound result. */
  const copy = async () => {
    setResult({ text, status: "copying" });
    let status: "copied" | "failed";
    try { await copyText(text); status = "copied"; }
    catch { status = "failed"; }
    setResult(current => current?.text === text ? { text, status } : current);
  };
  if (!text) return null;
  return <div className="message-copy">
    <button type="button" className="message-copy__button" aria-label="Copy full text"
      title="Copy full text" data-state={status ?? "idle"}
      disabled={status === "copying"} onClick={() => void copy()}>
      <FactoryIcon name={status === "copied" ? "check" : "copy"} size={14} />
    </button>
    <span className="message-copy__status" aria-live="polite">
      {status === "copied" ? "Copied" : status === "failed" ? "Copy failed. Try again." : ""}
    </span>
  </div>;
}

/** Use the browser clipboard capability explicitly and return a stable absence error when it is unavailable. */
export async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText === undefined) throw new Error("CLIPBOARD_WRITE_UNAVAILABLE");
  await navigator.clipboard.writeText(value);
}
