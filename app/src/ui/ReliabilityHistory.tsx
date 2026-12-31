/** Display one bounded page of historical feature deliveries independently of the selected Task. */
import { useEffect, useState } from "react";
import type { ProjectReliability, ReliabilityCause } from "@orchestra/schemas/wire/project-reliability";
import type { TaskUsageClient } from "../client/task-usage.js";

const labels: Record<ReliabilityCause, string> = {
  checks: "Failed checks", timeout: "Timed out", conflict: "Merge conflict", blocked: "Other merge block",
};
const date = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
const period = (iso: string) => date.format(new Date(iso));
const elapsed = (ms: number | null) => {
  if (ms === null) return "—";
  const minutes = Math.floor(ms / 60000);
  if (!minutes) return ms < 1000 ? "<1 s" : Math.floor(ms / 1000) + " s";
  if (minutes < 60) return minutes + " min";
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? hours + " h " + minutes % 60 + " min" : Math.floor(hours / 24) + " d " + hours % 24 + " h";
};

/** Read archived counts only when opened or refreshed. A late page can never replace a newer one. */
export function ReliabilityHistory({ client, project, revision }: {
  client: Pick<TaskUsageClient, "loadReliability">; project: string; revision: number;
}) {
  const [offset, move] = useState(0);
  const [page, show] = useState<ProjectReliability | null>();
  useEffect(() => {
    const abort = new AbortController();
    show(undefined);
    void client.loadReliability(project, offset, AbortSignal.any([abort.signal, AbortSignal.timeout(15000)])).then(result => {
      if (abort.signal.aborted) return;
      if (result.projectId !== project || result.offset !== offset) show(null);
      else if (offset && !result.features.length) move(0);
      else show(result);
    }, () => { if (!abort.signal.aborted) show(null); });
    return () => abort.abort();
  }, [client, project, offset, revision]);
  if (page === null) return <p role="alert">Project history is unavailable. Refresh to try again.</p>;
  if (!page || page.projectId !== project || page.offset !== offset) return <p role="status">Reading project history…</p>;
  if (!page.tasks) return <p>No Tasks recorded in this project yet.</p>;
  const { affected, recovered } = page;
  const causes = (Object.keys(labels) as ReliabilityCause[]).filter(key => page.causes[key])
    .sort((a, b) => page.causes[b] - page.causes[a]);
  const peak = Math.max(1, ...page.weeks.map(week => week.features));
  return <div className="reliability-history">
    <dl className="overview-stats">
      <div><dt>All Tasks</dt><dd>{page.tasks}</dd></div>
      <div><dt>Features delivered</dt><dd>{page.completed}</dd></div>
      <div><dt>Merge recovery</dt><dd>{affected ? Math.round(100 * recovered / affected) + "%" : "—"}</dd></div>
      <div><dt>Tasks with reverts</dt><dd>{page.reverted}</dd></div>
    </dl>
    {affected ? <>
      <p><strong>{recovered} of {affected} Tasks recovered</strong> after a failed check or blocked merge.
        A recovery needs passing checks and a merge that still stands.</p>
      <ul className="reliability-causes" aria-label="Affected Tasks by cause">
        {causes.map(key => <li key={key}>{labels[key]} <strong>{page.causes[key]}</strong></li>)}
      </ul>
    </> : <p>No blocked merges or failed project checks recorded.</p>}
    <h4>Weekly delivery</h4>
    <p>Features delivered and median elapsed time per feature · weeks starting in UTC</p>
    <ol className="reliability-trend">
      {page.weeks.map(week => <li key={week.start}>
        <time dateTime={week.start}>{period(week.start)}</time>
        <div aria-hidden="true"><div style={{ width: (100 * week.features / peak) + "%" }} /></div>
        <strong>{week.features}</strong> <small>{elapsed(week.medianMs)}</small>
      </li>)}
    </ol>
    {page.completed > 0 && <details open={offset > 0 || undefined}>
      <summary>Completed features · {offset + 1}–{offset + page.features.length} of {page.completed}</summary>
      <ol className="reliability-deliveries">
        {page.features.map((row, index) => <li key={index}>
          <span>{row.title}<small>{period(row.completedAt)} · {row.tasks} {row.tasks === 1 ? "Task" : "Tasks"}</small></span>
          <strong>{elapsed(row.elapsedMs)}</strong>
        </li>)}
      </ol>
      {page.completed > 10 && <div className="overview-actions">
        <button disabled={!offset} onClick={() => move(offset - 10)}>Newer features</button>
        <button disabled={offset + 10 >= page.completed} onClick={() => move(offset + 10)}>Older features</button>
      </div>}
    </details>}
    <details><summary>How these numbers work</summary>
      <p>All recorded Tasks count, including archived work. A Task counts once per cause and may have several causes.
        Requests for implementation, stories, design, fixes and releases count as features when all their Tasks are delivered.
        Undoing the latest merge removes that delivery.</p>
      <p>Time runs from first assignment or filing through the last resolution, merge or passing check.
        It includes waits and restarts. Parallel Tasks share the same clock. A dash indicates missing timing or no eligible results.</p>
    </details>
  </div>;
}
