/** UI-120/UI-133. One search over this project's visible conversations, Task records and scoped file names. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectCockpitProjection, WorkHierarchyItem } from "@orchestra/schemas/wire";
import { teamAgentLabel } from "../core/subagent.js";
import { validateProjectWorkspaceSearchResponse, type ProjectWorkspaceFilesPort, type ProjectWorkspaceSearchResponse } from "../core/project-workspace-files.js";
import { chatHistoryTarget } from "./chat-history-target.js";
import { conversationalProjectBody, workspaceChannelView } from "./factory-chat-projection.js";
import { FactoryIcon, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { LIFECYCLE_LABELS } from "./task-stage-labels.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./project-search.css";

interface Props {
  projectId: string;
  projection: ProjectCockpitProjection;
  manager: WorkspaceAgent;
  consultants: readonly WorkspaceAgent[];
  showProvisional: boolean;
  loadingClosedTasks: boolean;
  files: ProjectWorkspaceFilesPort | undefined;
  revision: string | undefined;
  loadEarlier: ((channelId: string, before?: string) => Promise<boolean>) | undefined;
  onTask: (task: WorkHierarchyItem) => void;
  onMessage: (eventId: string, thread?: string) => void;
  onRoom: (id: string) => void;
  onFile: (path: string, revision: string) => void;
  onClose: () => void;
}

const stamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const sections = ["All", "Messages", "Tasks", "Files"] as const;
type Section = typeof sections[number];
type Hit = { id: string; label: string; detail: string } & (
  | { kind: "Messages"; eventId: string; time: string; thread?: string }
  | { kind: "Messages"; roomId: string }
  | { kind: "Tasks"; task: WorkHierarchyItem }
  | { kind: "Files"; path: string; revision: string }
);
type FileResult = { text: string; client: ProjectWorkspaceFilesPort; revision: string | undefined; data: ProjectWorkspaceSearchResponse | null };

/** Only send a file-name query when Files or All is selected. Ignore late responses from superseded queries. */
function useFileResults({ files, projectId, revision }: Props, text: string) {
  const [result, setResult] = useState<FileResult>();
  useEffect(() => {
    setResult(undefined);
    if (!text || !files?.searchFolder) return;
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      const request = { projectId, kind: "files" as const, query: text, signal: abort.signal,
        ...(revision === undefined ? {} : { workspaceRevision: revision }) };
      let data: ProjectWorkspaceSearchResponse | null = null;
      try {
        data = validateProjectWorkspaceSearchResponse(await files.searchFolder!(request), request);
      } catch { /* File failures never discard chat or Task results. */ }
      if (!abort.signal.aborted) setResult({ client: files, text, revision, data });
    }, 200);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [files, projectId, revision, text]);
  if (!text || !files?.searchFolder) return null;
  return result?.text === text && result.client === files && result.revision === revision ? result.data : undefined;
}

function messageHits({ projection, manager, consultants, showProvisional }: Props): Hit[] {
  const main = workspaceChannelView({ kind: "command" }, projection, manager, consultants, showProvisional);
  const items: { hit: Hit; time: string }[] = [];
  const seen = new Set<string>();
  function addMessages(entries: typeof main.entries, label: string, thread?: string) {
    for (const entry of entries) {
      if (entry.kind !== "message" && entry.kind !== "final") continue;
      if (!thread && entry.kind === "message" && main.cardOnlyMessageIds.has(entry.messageId)) continue;
      const key = JSON.stringify([entry.channelId, entry.eventId]);
      if (seen.has(key)) continue;
      seen.add(key);
      const author = entry.kind === "message" ? entry.author.displayName : manager.name;
      const detail = entry.kind === "message" ? conversationalProjectBody(entry.body) : entry.summary;
      items.push({ time: entry.committedAt, hit: { kind: "Messages", id: "message/" + key,
        eventId: entry.eventId, time: entry.committedAt, label: author + " · " + label, detail, ...(thread ? { thread } : {}) } });
    }
  }
  for (const thread of projection.teamConversations ?? []) {
    addMessages(thread.messages, thread.workItemKey ?? thread.workItemTitle ?? "Task thread", thread.threadRoute);
  }
  addMessages(main.entries, "Project Chat");
  const hits = items.sort((a, b) => b.time.localeCompare(a.time)).map(item => item.hit);
  for (const room of projection.chatrooms ?? []) {
    hits.push({ kind: "Messages", roomId: room.roomId, id: "room/" + room.roomId, label: room.topic,
      detail: room.rounds.flatMap(round => round.contributions.map(entry => entry.authorLabel + " · " + entry.content)).join(" ") });
  }
  return hits;
}

function taskHits({ projection, manager, consultants }: Props): Hit[] {
  const agents = [manager, ...consultants];
  return (projection.workHierarchy?.items ?? []).filter(task => task.level === "task").map(task => ({
    kind: "Tasks", id: "task/" + task.id, task, label: task.key + " · " + task.title,
    detail: [LIFECYCLE_LABELS[task.state], task.assignedTo && teamAgentLabel(agents, task.assignedTo.id), task.request?.title, task.description,
      ...task.submissions.map(entry => entry.summary)].filter(Boolean).join(" · "),
  }));
}

function excerpt(value: string, query: string) {
  const index = value.toLowerCase().indexOf(query);
  const start = Math.max(0, index - 48);
  const part = value.slice(start, start + 155);
  return (start ? "…" : "") + part + (value.length > start + part.length ? "…" : "");
}

function highlight(value: string, query: string) {
  const index = query ? value.toLowerCase().indexOf(query) : -1;
  if (index < 0) return value;
  return <>{value.slice(0, index)}<mark>{value.slice(index, index + query.length)}</mark>{value.slice(index + query.length)}</>;
}

function EarlierMessages({ projection, loadEarlier }: Props) {
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const options = useMemo(() => {
    const chat = chatHistoryTarget(undefined, true, projection);
    const targets = chat ? [{ ...chat, label: "Project Chat" }] : [];
    for (const thread of projection.teamConversations ?? []) {
      const page = chatHistoryTarget(thread, false, projection);
      if (page) targets.push({ ...page, label: [thread.workItemKey, thread.workItemTitle].filter(Boolean).join(" · ") || thread.workItemId });
    }
    return targets;
  }, [projection]);
  const page = options.find(item => item.channelId === selected) ?? options[0];
  if (!loadEarlier || !page) return null;
  return <div className="project-search__history">
    <select aria-label="Conversation to search further" disabled={busy} value={page.channelId}
      onChange={event => { setSelected(event.target.value); setFailed(false); }}>
      {options.map(item => <option value={item.channelId} key={item.channelId}>{item.label}</option>)}
    </select>
    <button type="button" disabled={busy} onClick={async () => {
      setBusy(true);
      try { setFailed(!await loadEarlier(page.channelId, page.before)); }
      catch { setFailed(true); }
      finally { setBusy(false); }
    }}>{busy ? "Loading…" : failed ? "Retry earlier messages" : "Search earlier messages"}</button>
  </div>;
}

export default function ProjectSearch(props: Props) {
  const { projection, manager, consultants, showProvisional, files, loadingClosedTasks, onClose } = props;
  const [value, setValue] = useState("");
  const [section, setSection] = useState<Section>("All");
  const [active, setActive] = useState("");
  const [limit, setLimit] = useState(40);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const text = value.trim();
  const query = text.toLowerCase();
  const matches = useFileResults(props, section === "Files" || section === "All" ? text : "");
  const messages = useMemo(() => messageHits(props), [projection, manager, consultants, showProvisional]);
  const tasks = useMemo(() => taskHits(props), [projection.workHierarchy, manager, consultants]);
  const hits = useMemo(() => {
    const fileHits: Hit[] = [];
    if (matches) for (const entry of matches.results) {
      if (entry.kind === "file") fileHits.push({ kind: "Files", id: "file/" + entry.relativePath, path: entry.relativePath,
        label: entry.name, detail: entry.relativePath, revision: matches.workspaceRevision });
    }
    const filter = (hit: Hit) => hit.label.toLowerCase().includes(query) || hit.detail.toLowerCase().includes(query) ||
      (hit.kind === "Tasks" && hit.task.id.toLowerCase() === query);
    const rows = [messages, tasks, fileHits].map(group => group.filter(hit =>
      (hit.kind === section || section === "All") && (hit.kind === "Files" || !query || filter(hit))));
    // Interleave groups so a common term cannot bury the first matching Task or file.
    const results: Hit[] = [];
    for (let i = 0; i < Math.max(...rows.map(group => group.length)); i++) {
      for (const group of rows) if (group[i]) results.push(group[i]!);
    }
    return results;
  }, [messages, tasks, matches, query, section]);
  const shown = hits.slice(0, limit);
  const current = Math.max(0, shown.findIndex(hit => hit.id === active));
  const currentId = listId + "-" + current;
  useEffect(() => { document.getElementById(currentId)?.scrollIntoView?.({ block: "nearest" }); }, [currentId, query, section]);
  function open(hit: Hit) {
    onClose();
    if (hit.kind === "Tasks") props.onTask(hit.task);
    else if (hit.kind === "Files") props.onFile(hit.path, hit.revision);
    else if ("roomId" in hit) props.onRoom(hit.roomId);
    else props.onMessage(hit.eventId, hit.thread);
  }
  const status = [
    loadingClosedTasks && (section === "All" || section === "Tasks") && "Loading closed Tasks…",
    matches === undefined && "Finding files…",
    (section === "Files" || (section === "All" && text && files?.searchFolder)) && matches === null &&
      (!files?.searchFolder ? "File search unavailable" : !text ? "Type a file name" : "Couldn’t search files"),
    matches?.truncated && "Narrow the file name for more precise results",
  ].filter(Boolean);
  return createPortal(<SelectionSheet title="Search this project" onClose={onClose} className="project-search">
    <label className="project-search__field">
      <FactoryIcon name="search" />
      <input ref={input} data-sheet-autofocus="" aria-label="Search this project" placeholder="Search conversations, Tasks and file names"
        role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={shown.length ? currentId : undefined}
        maxLength={256} value={value} onChange={event => { setValue(event.target.value); setActive(""); setLimit(40); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
          if (event.key === "Enter" && shown[current]) { event.preventDefault(); open(shown[current]!); return; }
          if ((event.key === "ArrowUp" || event.key === "ArrowDown") && shown.length) {
            event.preventDefault();
            setActive(shown[(current + (event.key === "ArrowUp" ? -1 : 1) + shown.length) % shown.length]!.id);
          }
        }} />
    </label>
    <div className="project-search__filters" role="group" aria-label="Search in">
      {sections.map(label => <button key={label} type="button" aria-pressed={label === section} onClick={() => {
        setSection(label); setActive(""); setLimit(40); input.current?.focus();
      }}>{label}</button>)}
    </div>
    <p role="status">{[hits.length ? hits.length + (hits.length === 1 ? " result" : " results") :
      status.length ? "" : "No matches in loaded records", ...status].filter(Boolean).join(" · ")}</p>
    <div role="listbox" id={listId} aria-label="Project search results">
      {shown.map((hit, index) => <div key={hit.id} id={listId + "-" + index} role="option"
        aria-selected={current === index} onClick={() => open(hit)}>
        <FactoryIcon name={hit.kind === "Messages" ? "messages" : hit.kind === "Tasks" ? "check" : "file"} />
        <span><strong title={hit.label}>{highlight(hit.label, query)}</strong><small>{highlight(excerpt(hit.detail, query), query)}</small></span>
        {"time" in hit && Number.isFinite(Date.parse(hit.time)) && <time dateTime={hit.time}>{stamp.format(Date.parse(hit.time))}</time>}
      </div>)}
    </div>
    {hits.length > shown.length && <button type="button" onClick={() => setLimit(limit + 40)}>Show more results</button>}
    {(section === "All" || section === "Messages") && <EarlierMessages {...props} />}
  </SelectionSheet>, document.body);
}
