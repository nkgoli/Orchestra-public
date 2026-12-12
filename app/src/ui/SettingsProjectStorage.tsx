/** UI-157: explicit project measurements and scoped, recoverable checkout maintenance. */
import { useEffect, useRef, useState } from "react";
import { projectStorageCategories, type ProjectStorageCategory, type ProjectStorageView } from "@orchestra/schemas/wire/project-archive";
import type { ProjectArchiveClient } from "../client/project-archive.js";
import type { ProjectArchiveControls } from "../core/project-archive.js";
import type { ScopeDescriptor } from "../core/scope.js";
import { useProjectArchive } from "./ProjectArchiveFlow.js";

export interface SettingsArchiveControls {
  readonly archive: ProjectArchiveControls;
  readonly knownProject: (projectId: string) => boolean;
  readonly openProject: (projectId: string) => void;
}

/** Use the same checked export and staged restore as Recents, including duplicate-project protection. */
export function SettingsProjectBackup({ controls, scope, onClose }: {
  readonly controls: SettingsArchiveControls;
  readonly scope?: ScopeDescriptor;
  readonly onClose: () => void;
}) {
  const archive = useProjectArchive(controls.archive, {
    knownProject: controls.knownProject, onImported: onClose,
    onOpenProject(id) { onClose(); controls.openProject(id); },
  });
  return <section className="settings-project-data" aria-label="Project backups">
    <h3>Project backups</h3>
    {scope !== undefined && <p>Save <strong>{scope.projectName}</strong> after its Tasks close. The backup includes project history, inputs, reports, evidence and delivered files. Keep a separate Git copy of your code. Credentials stay on this computer.</p>}
    <p>To restore, choose an Orchestra project file and review it before selecting a Git clone. Existing projects are never overwritten.</p>
    <div className="settings-data__actions">
      {scope !== undefined && <button type="button" disabled={archive.busy}
        onClick={() => archive.startExport({ id: scope.projectId, name: scope.projectName })}>Create project backup…</button>}
      <button type="button" disabled={archive.busy} onClick={archive.startImport}>Restore project backup…</button>
    </div>
    {scope !== undefined && archive.exportPanel(scope.projectId)}
    {archive.importPanel}
  </section>;
}

const labels = {
  artifacts: "Inputs and generated files", git: "Managed Git data", archives: "Archived checkouts before compression",
  checkouts: "Task checkouts and checks", archiveStore: "Compressed archive store · all projects",
} as const;
const local = ["checkouts", "artifacts", "git"] as const;
type StorageClient = Pick<ProjectArchiveClient, "storage" | "queueCleanup">;
type Measurements = Partial<Record<ProjectStorageCategory, ProjectStorageView | "unavailable">>;

function size(bytes: number): string {
  if (bytes < 1024) return bytes.toLocaleString() + " B";
  const unit = Math.min(Math.floor(Math.log2(bytes) / 10), 4);
  return (bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit];
}

/** The data page can open immediately. A scan only starts when requested and is cancelled on navigation. */
export function SettingsProjectStorage({ client, scope }: { readonly client: StorageClient; readonly scope: ScopeDescriptor }) {
  const [results, setResults] = useState<Measurements>({});
  const [progress, setProgress] = useState<ProjectStorageCategory>();
  const [retention, setRetention] = useState<number>();
  const [cleanup, setCleanup] = useState<"idle" | "sending" | "queued" | "failed">("idle");
  const active = useRef<AbortController | undefined>(undefined);
  const queued = useRef(false);
  useEffect(() => () => active.current?.abort(), []);

  async function measure(shared = false) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    if (!shared) {
      setResults({});
      setRetention(undefined);
      if (!queued.current) setCleanup("idle");
    }
    try {
      for (const category of projectStorageCategories) {
        if (shared !== (category === "archiveStore")) continue;
        setProgress(category);
        try {
          const result = await client.storage(scope.projectId, category, controller.signal);
          if (controller.signal.aborted) return;
          setResults(previous => ({ ...previous, [category]: result }));
          setRetention(result.cleanupAfterHours);
        } catch {
          if (controller.signal.aborted) return;
          setResults(previous => ({ ...previous, [category]: "unavailable" }));
        }
      }
    } finally {
      active.current = undefined;
      setProgress(undefined);
    }
  }

  async function request() {
    if (queued.current || !retention) return;
    queued.current = true;
    setCleanup("sending");
    try {
      await client.queueCleanup(scope.projectId);
      setCleanup("queued");
    } catch { setCleanup("failed"); }
    finally { queued.current = false; }
  }

  const measured = local.map(category => results[category]).filter((item): item is ProjectStorageView => item !== undefined && item !== "unavailable");
  const total = measured.reduce((sum, item) => sum + item.bytes, 0);
  const complete = measured.length === local.length && measured.every(item => !item.partial);
  function row(category: ProjectStorageCategory) {
    const item = results[category];
    const unit = category === "archives" ? "checkouts" : "files";
    return <div key={category}>
      <dt>{labels[category]}</dt>
      <dd>{progress === category ? "Measuring…" : item === undefined ? "—" : item === "unavailable" ? "Unavailable" :
        <><strong>{size(item.bytes)}</strong><small> · {item.entries.toLocaleString()} {item.entries === 1 ? unit.slice(0, -1) : unit}{item.partial && " · Partial"}</small></>}</dd>
    </div>;
  }

  return <section className="settings-project-data" aria-label="Project storage">
    <h3>Project storage</h3>
    <p>Measure files Orchestra manages for <strong>{scope.projectName}</strong>. Your source folder and the shared history database are excluded.</p>
    <div className="settings-data__actions">
      {progress === undefined
        ? <button type="button" disabled={cleanup === "sending"} onClick={() => void measure()}>{Object.keys(results).length ? "Measure again" : "Measure storage"}</button>
        : <button type="button" onClick={() => active.current?.abort()}>Stop measuring</button>}
      {progress && <small role="status">Measuring {labels[progress].toLowerCase()}…</small>}
    </div>
    {(progress || Object.keys(results).length > 0) && <>
      <dl className="settings-project-data__usage">
        {local.map(row)}
        {measured.length > 0 && <div><dt><strong>{complete ? "Project files" : "Partial total"}</strong></dt><dd><strong>{size(total)}</strong></dd></div>}
      </dl>
      <small>File sizes are estimates. Links and unreadable files are skipped. Shared or compressed files can occupy less disk space.</small>
      <h4>Recovery archives</h4>
      <dl className="settings-project-data__usage">
        {row("archives")}
        {(results.archiveStore || progress === "archiveStore") && row("archiveStore")}
      </dl>
      <small>Archives share compressed files across projects. Both figures are separate from the project total.</small>
      <div className="settings-data__actions">
        <button type="button" disabled={!!progress} onClick={() => void measure(true)}>Measure shared archive store</button>
      </div>
    </>}
    {retention !== undefined && (retention === 0
      ? <p>Checkout cleanup is unavailable or turned off. Check your retention setting in Limits.</p>
      : <>
        <h4>Clean up old checkouts</h4>
        <p>Archive one batch of unused checkouts for {scope.projectName} older than {retention} {retention === 1 ? "hour" : "hours"}. Orchestra keeps active and pending work and verifies a recovery copy before removing files.</p>
        <div className="settings-data__actions">
          <button type="button" disabled={!!progress || cleanup === "sending" || cleanup === "queued"}
            onClick={() => void request()}>Queue safe cleanup</button>
        </div>
        {cleanup === "queued" && <p role="status">Cleanup queued. Work can continue. Measure again later to see the change.</p>}
        {cleanup === "failed" && <p role="alert">Orchestra could not confirm cleanup. Measure again and check the retention setting in Limits.</p>}
      </>)}
  </section>;
}
