/** Host a selected room transcript and prepare follow-up or stop requests for review in Project Chat. */

import { useEffect, useRef } from "react";
import type { ChatroomView } from "../core/chatroom.js";
import { ChatroomTranscript } from "./ChatroomTranscript.js";
import { useHumanChatDraftEmpty, type HumanChatDraftSource } from "./human-chat-draft.js";

export default ChatroomWorkspace;

/** A projection-only room. Executable work remains in the authored Task contracts. */
export function ChatroomWorkspace({ room, canDraft: allowed, draftSource, onDraft, onBack }: {
  readonly room: ChatroomView | undefined;
  readonly canDraft: boolean;
  readonly draftSource?: HumanChatDraftSource;
  readonly onDraft: (command: string) => void;
  readonly onBack: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const empty = useHumanChatDraftEmpty(draftSource);
  const canDraft = allowed && empty;

  useEffect(() => { heading.current?.focus(); }, [room?.roomId]);
  return <section className="chatroom-workspace" aria-label="Collaboration room">
    <header className="chatroom-workspace__header">
      <div><p>{room?.modeLabel ?? "Team room"}</p>
        <h1 tabIndex={-1} ref={heading}>{room?.topic ?? "Room unavailable"}</h1></div>
      <button type="button" onClick={onBack}>Project Chat</button>
    </header>
    {room ? <div className="chatroom-workspace__body">
      <p className="chatroom-transcript__notice">Participants exchange contributions within this round's limits.
        Questions, blockers and results appear in Project Chat.</p>
      <ChatroomTranscript rooms={[room]} canDraft={canDraft} onFollowUp={onDraft} />
      <div className="chatroom-workspace__controls">
        <button type="button" disabled={!canDraft}
          onClick={() => onDraft(`Please stop chatroom ${room.roomId}. Cancel its remaining active Tasks and summarize the contributions already recorded.`)}>
          Draft stop request
        </button>
        <p className="chatroom-transcript__notice">Requests open in Project Chat for you to review and send.
          A stop draft does not cancel running work.{!canDraft && " Clear or send your existing draft first."}</p>
      </div>
    </div> : <p role="status">This room is not in the current project projection. Return to Project Chat to request its history.</p>}
  </section>;
}
