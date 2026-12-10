/** Show transient status for unfinished team-room rounds independently of durable chat messages. */

import { useId } from "react";
import type { ChatroomView } from "../core/chatroom.js";

/** UI-167/168: transient round status, never a chat message or acceptance decision. */
export function ChatroomStatus({ rooms, visible = true, onOpen }: {
  readonly rooms: readonly ChatroomView[];
  readonly visible?: boolean;
  readonly onOpen: (roomId: string) => void;
}) {
  const prefix = useId();
  if (!visible) return null;
  return <>{rooms.map((room, index) => {
    const round = room.rounds.at(-1);
    if (round === undefined || round.state === "completed" || round.state === "ended") return null;
    const statusId = `${prefix}-${index}`;
    const indicator = round.state === "active" ? "working" : round.state === "needsDecision" ? "failed" : "waiting";
    return <div key={room.roomId} className="team-activity-status chatroom-status" aria-label="Team room status" data-room-id={room.roomId}>
      <div className={`team-activity-status__item team-activity-status__item--${indicator}`}>
        <span className="team-activity-status__indicator" aria-hidden="true" />
        <button type="button" className="team-activity-status__agent" title={`Open room: ${room.topic}`}
          aria-label={`Open ${room.modeLabel ?? "discussion"} room: ${room.topic}`} aria-describedby={statusId}
          onClick={() => onOpen(room.roomId)}>{room.modeLabel ?? "Discussion"}</button>
        <span id={statusId} className="team-activity-status__label" title={`${round.statusLabel} · ${room.topic}`}
          role="status" aria-live="polite" aria-atomic="true">{round.statusLabel} · {room.topic}</span>
      </div>
    </div>;
  })}</>;
}
