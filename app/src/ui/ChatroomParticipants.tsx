/** Fit projected room participants into an avatar strip while retaining the full roster for assistive readers. */

import { findTeamAgent } from "../core/subagent.js";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ChatroomView } from "../core/chatroom.js";
import { AgentFace, FactoryIcon, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import "./chatroom-participants.css";

const AVATAR_SIZE = 28;
const AVATAR_STEP = 20;

/** UI-167/168: fit an already-projected roster; +N is only the layout-hidden count. */
export function ChatroomParticipants({ participants, agents, descriptionId }: {
  readonly participants: ChatroomView["rounds"][number]["participants"];
  readonly agents: readonly WorkspaceAgent[];
  readonly descriptionId: string;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const element = host.current;
    if (element === null) return;
    let live = true;

    /** Record the current host width while this layout observer is active. */
    const measure = () => { if (live) setWidth(Math.max(0, element.getBoundingClientRect().width)); };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);

      return () => { live = false; window.removeEventListener("resize", measure); };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => { live = false; observer.disconnect(); };
  }, []);
  const slots = Math.max(0, Math.floor((width - AVATAR_SIZE) / AVATAR_STEP) + 1);
  const shown = participants.length <= slots ? participants.length : Math.max(0, slots - 1);
  const hidden = participants.length - shown;
  const names = participants.map(({ label }) => label).join(", ");
  return <span className="chatroom-participants" ref={host}
    style={{ "--room-avatar-size": `${AVATAR_SIZE}px`, "--room-avatar-step": `${AVATAR_STEP}px` } as CSSProperties}>
    <span id={descriptionId} className="chatroom-participants__description">Participants in the latest round: {names}</span>
    <span className="chatroom-participants__faces" aria-hidden="true">
      {participants.slice(0, shown).map((participant) => {
        const agent = findTeamAgent(agents, participant.agentId);
        return <span key={participant.agentId} className="chatroom-participants__avatar"
          data-participant-id={participant.agentId} title={participant.label}>
          {agent === undefined ? <FactoryIcon name="user" size={16} /> : <AgentFace agent={agent} size="small" />}
        </span>;
      })}
      {hidden > 0 && <span className="chatroom-participants__overflow"
        title={`${hidden} more: ${participants.slice(shown).map(({ label }) => label).join(", ")}`}>+{hidden}</span>}
    </span>
  </span>;
}
