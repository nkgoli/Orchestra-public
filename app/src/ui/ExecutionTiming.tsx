/** Shared timing details for Work and Reliability. Keep overlapping durations out of the activity split. */
import type { TaskExecutionView } from "@orchestra/schemas/wire/task-execution";
import { executionTime as time } from "./timing-insights.js";
import "./execution-timing.css";

type Turns = NonNullable<TaskExecutionView["turns"]>;
const names = {
  browser: "Browser", blender: "3D Creation / Blender", build: "Build", verification: "Verification", shell: "Shell",
  files: "Files", orchestra: "Orchestra", mcp: "MCP", other: "Other",
};
const calls = (count: number) => count === 1 ? "1 call" : count.toLocaleString() + " calls";

/** Show the extra time counted by adding owner and helper work. Preparation has a different clock. */
export function AgentTiming({ timing }: { timing: TaskExecutionView }) {
  const { agentMs, overlapMs } = timing;
  if (agentMs === undefined) return null;
  return <div className="agent-timing">
    <dl aria-label="Agent timing">
      <div><dt>Cumulative agent time</dt><dd>{time(agentMs)}</dd></div>
      {overlapMs !== undefined && <>
        <div><dt>Agent overlap</dt><dd>{time(overlapMs)}</dd></div>
        <div><dt>Elapsed agent time</dt><dd>{time(agentMs - overlapMs)}</dd></div>
      </>}
    </dl>
    <p>Cumulative time adds owner and helper turns. Elapsed agent time counts overlap once. Both exclude preparation.</p>
  </div>;
}

/** Split profiled owner turns only. Older records establish open intervals but cannot estimate blocking. */
export function ToolTiming({ turns }: { turns: Turns }) {
  const activity = turns.toolActivity;
  if (!activity) return turns.toolWaitMs > 0
    ? <p>This record shows how long tools were open. The wait for tools is unknown.</p> : null;
  const { toolOpenMs, foregroundMs, backgroundMs, unresolvedMs, trackedCalls, profiledTurns } = activity;
  const groups = [...activity.groups].sort((a, b) => b.activeMs - a.activeMs || b.longestMs - a.longestMs);
  const grouped = groups.reduce((count, group) => count + group.calls, 0);
  const parts = [
    ["foreground", "Estimated foreground wait", foregroundMs],
    ["background", "Background only", backgroundMs],
    ["unresolved", "Unresolved", unresolvedMs],
  ] as const;
  if (!trackedCalls && !toolOpenMs && profiledTurns === turns.count) return null;
  return <section className="tool-timing" aria-label="Tool activity">
    <div className="tool-timing__title"><strong>Tool activity</strong>
      <span>{calls(trackedCalls)} tracked · {activity.backgroundCalls} background</span></div>
    {profiledTurns < turns.count && <p>Detailed timing covers {profiledTurns} of {turns.count} owner turns
      {" · "}{time(toolOpenMs)} with tools open in those turns.</p>}
    {toolOpenMs > 0 && <>
      <div className="tool-timing__bar" aria-hidden="true">
        {parts.map(([key, , ms]) => <i key={key} data-part={key} style={{ flexGrow: ms }} />)}
      </div>
      <dl aria-label="Time with tools open">
        {parts.map(([key, label, ms]) => <div key={key}><dt><i data-part={key} />{label}</dt><dd>{time(ms)}</dd></div>)}
      </dl>
    </>}
    {activity.peakTools > 1 && <p>Includes {time(activity.parallelMs)} with multiple tools open
      {" · "}up to {activity.peakTools} at once.</p>}
    {activity.unfinished > 0 && <p className="tool-timing__unfinished">
      <strong>No finish recorded for {calls(activity.unfinished)}.</strong> The oldest was open for {time(activity.oldestOpenMs)}.
      Check Task activity before repeating work.</p>}
    {groups.length > 0 && <details>
      <summary>Calls by tool · {names[groups[0]!.name]} · {time(groups[0]!.activeMs)} total</summary>
      <p>{grouped < trackedCalls && `Groups cover ${grouped} of ${calls(trackedCalls)}. `}
        Totals add each call separately, including calls that overlap.</p>
      <ul>{groups.map(group => <li key={group.name}>
        <div><strong>{names[group.name]}</strong> · {calls(group.calls)}</div>
        <strong>{time(group.activeMs)} total</strong>
        <p>Longest {time(group.longestMs)}
          {group.backgroundCalls > 0 && ` · ${group.backgroundCalls} background`}
          {group.failed > 0 && ` · ${group.failed} failed`}
          {group.unfinished > 0 && ` · ${group.unfinished} without a recorded finish`}</p>
      </li>)}</ul>
    </details>}
    <details><summary>How tool time is estimated</summary>
      <p>Foreground wait estimates time in completed calls with no observed model progress.
        Background time counts intervals when only background calls were open. Unresolved time includes
        interrupted calls and intervals with too little evidence to classify.</p>
      {activity.backgroundCalls > 0 && activity.unfinished > 0 &&
        <p>A background call may also lack a recorded finish.</p>}
    </details>
  </section>;
}
