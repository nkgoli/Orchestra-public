/** Navigate projected team rooms with the latest round’s participants and accessible descriptions. */

import { useId } from "react";
import type { ChatroomView } from "../core/chatroom.js";
import { FactoryIcon, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { ChatroomParticipants } from "./ChatroomParticipants.js";

/** Render room-selection buttons and participant summaries without creating or advancing a discussion round. */
export function ChatroomLinks({ rooms, agents = [], selectedRoomId, onOpen }: {
  readonly rooms: readonly ChatroomView[];
  readonly agents?: readonly WorkspaceAgent[];
  readonly selectedRoomId?: string;
  readonly onOpen: (roomId: string) => void;
}) {
  const descriptionPrefix = useId();
  return <nav className="factory-rail__task-threads" aria-label="Team rooms">
    <span>Team rooms</span>
    {rooms.map((room, index) => {
      const participants = room.rounds.at(-1)?.participants ?? [];
      const descriptionId = `${descriptionPrefix}-${index}`;
      return <button type="button" key={room.roomId} className="chatroom-link--compact"
      title={`${room.modeLabel ?? "Chatroom"}: ${room.topic}`}
      aria-label={`${room.modeLabel ?? "Chatroom"} room: ${room.topic}`}
      aria-current={selectedRoomId === room.roomId ? "page" : undefined}
      aria-describedby={participants.length === 0 ? undefined : descriptionId}
      onClick={() => onOpen(room.roomId)}>
      <span className="chatroom-link__topic">{participants.length === 0
        ? <span className="chatroom-link__empty"><FactoryIcon name="messages" /><span className="chatroom-link__empty-title">{room.topic}</span></span> : room.topic}</span>
      {participants.length > 0 && <ChatroomParticipants participants={participants} agents={agents} descriptionId={descriptionId} />}
    </button>; })}
  </nav>;
}
