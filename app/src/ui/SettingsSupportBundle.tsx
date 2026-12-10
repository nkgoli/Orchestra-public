/** Preview a bounded diagnostic export and pass its confirmed digest and scope to the native local-save flow. */

import { memo, useState, type FormEvent } from "react";

import type { SupportBundleClientPort, SupportBundlePreview } from "../core/support-bundle.js";
import type { DiagnosticsPort } from "../shell/ports.js";

export interface SettingsSupportBundleProps {
  readonly client: SupportBundleClientPort;
  readonly diagnostics: DiagnosticsPort;
}

/** Keep export bounds and preview local to the form; service selection and native save enforce the diagnostic boundary. */
function SettingsSupportBundleView({
  client,
  diagnostics,
}: SettingsSupportBundleProps) {
  const [diagnosticId, setDiagnosticId] = useState("");
  const [windowMinutes, setWindowMinutes] = useState("30");
  const [maxRecords, setMaxRecords] = useState("10000");
  const [linkDepth, setLinkDepth] = useState("1");
  const [maxSegments, setMaxSegments] = useState("6");
  const [preview, setPreview] = useState<SupportBundlePreview>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  /** Convert form strings into the requested diagnostic scope for service validation. */
  const scope = () => ({
    diagnosticId: diagnosticId.trim(),
    windowMinutes: Number(windowMinutes),
    maxRecords: Number(maxRecords),
    linkDepth: Number(linkDepth),
    maxSegments: Number(maxSegments),
  });

  /** Discard the prior confirmation when the human edits export bounds. */
  const resetPreview = (): void => {
    setPreview(undefined);
    setStatus("");
  };

  /** Request an exact export preview and show retention or size refusals without initiating a save. */
  const loadPreview = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setPreview(undefined);
    setStatus("Preparing an exact local preview…");
    try {
      const outcome = await client.preview(scope());
      if (outcome.status === "refused") {
        const narrowing = outcome.exceeded?.join(", ");
        setStatus(
          outcome.reasonCode === "DIAGNOSTIC_RECORD_UNAVAILABLE"
            ? "That diagnostic record is no longer retained."
            : `The bundle was refused${narrowing === undefined ? "." : `; narrow ${narrowing}.`}`,
        );
        return;
      }
      setPreview(outcome.preview);
      setStatus("Preview ready. Review the exact scope before choosing Save.");
    } catch {
      setStatus("The support-bundle preview is unavailable. Try again after the service is ready.");
    } finally {
      setBusy(false);
    }
  };

  /** Pass the displayed preview as confirmation to native Save As and report only bounded completion metadata or stable error codes. */
  const save = async (): Promise<void> => {
    if (preview === undefined || diagnostics.saveSupportBundle === undefined) return;
    setBusy(true);
    setStatus("Choose a local destination in the native Save As dialog.");
    try {
      const outcome = await diagnostics.saveSupportBundle({ scope: scope(), confirmed: preview });
      setStatus(
        outcome.status === "cancelled"
          ? "Save cancelled. Nothing was written."
          : `Support bundle saved locally (${formatBytes(outcome.bytes)}, SHA-256 ${outcome.sha256.slice(0, 12)}…). It was not uploaded.`,
      );
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message)
        ? error.message
        : "SUPPORT_BUNDLE_SAVE_FAILED";
      setStatus(`Support bundle was not saved. Diagnostic code: ${code}.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="factory-settings__support" aria-labelledby="factory-settings-support-title">
      <div>
        <p className="eyebrow">Diagnostics</p>
        <h3 id="factory-settings-support-title">Local support bundle</h3>
        <p>
          Export restricted operational facts around one diagnostic ID. Prompts, chat,
          credentials, paths, provider content, and project data are always omitted.
        </p>
      </div>
      <form onSubmit={(event) => void loadPreview(event)}>
        <label>
          <span>Diagnostic ID</span>
          <input
            value={diagnosticId}
            required
            maxLength={128}
            pattern="[A-Za-z0-9][A-Za-z0-9:._-]*"
            placeholder="diagnostic-…"
            autoComplete="off"
            onChange={(event) => {
              setDiagnosticId(event.target.value);
              resetPreview();
            }}
          />
        </label>
        <details>
          <summary>Narrow the diagnostic scope</summary>
          <div className="factory-settings__support-bounds">
            <label>
              <span>Window (minutes)</span>
              <input type="number" required min="1" max="1440" value={windowMinutes} onChange={(event) => { setWindowMinutes(event.target.value); resetPreview(); }} />
            </label>
            <label>
              <span>Maximum records</span>
              <input type="number" required min="1" max="50000" value={maxRecords} onChange={(event) => { setMaxRecords(event.target.value); resetPreview(); }} />
            </label>
            <label>
              <span>Link depth</span>
              <input type="number" required min="0" max="2" value={linkDepth} onChange={(event) => { setLinkDepth(event.target.value); resetPreview(); }} />
            </label>
            <label>
              <span>Maximum segments</span>
              <input type="number" required min="1" max="8" value={maxSegments} onChange={(event) => { setMaxSegments(event.target.value); resetPreview(); }} />
            </label>
          </div>
        </details>
        <button type="submit" disabled={busy || diagnosticId.trim() === ""}>
          Preview bundle
        </button>
      </form>
      {preview !== undefined && (
        <div className="factory-settings__support-preview">
          <h4>Confirmed scope</h4>
          <dl>
            <div><dt>Time window</dt><dd>{preview.from} – {preview.to}</dd></div>
            <div><dt>Records</dt><dd>{preview.records} included, {preview.omittedRecords} omitted</dd></div>
            <div><dt>Segments</dt><dd>{preview.segments} of {preview.maxSegments} maximum</dd></div>
            <div><dt>Archive</dt><dd>{formatBytes(preview.archiveBytes)}</dd></div>
            <div><dt>SHA-256</dt><dd><code>{preview.archiveSha256}</code></dd></div>
          </dl>
          <details>
            <summary>Included and omitted categories</summary>
            <p><strong>Included:</strong> {preview.includedCategories.join(", ")}</p>
            <p><strong>Always omitted:</strong> {preview.omittedCategories.join(", ")}</p>
          </details>
          <p>{preview.retentionNotice}</p>
          <button type="button" disabled={busy} onClick={() => void save()}>
            Save support bundle…
          </button>
        </div>
      )}
      <p className="factory-settings__support-status" role="status" aria-live="polite">
        {status}
      </p>
    </section>
  );
}

/** Format archive sizes in bytes, KiB or MiB for preview and completion messages. */
function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} bytes`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

export const SettingsSupportBundle = memo(SettingsSupportBundleView);
