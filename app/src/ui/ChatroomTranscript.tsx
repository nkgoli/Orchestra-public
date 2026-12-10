/** Render public room contributions, versioned citations and agent-authored summaries from the supplied projection. */

import type { ChatroomView, ChatroomSource, ChatroomCitation } from "../core/chatroom.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";

/** Display recorded rounds and offer a follow-up draft without treating synthesis as independent verification. */
export function ChatroomTranscript({ rooms, canDraft, onFollowUp }: {
  readonly rooms: readonly ChatroomView[];
  readonly canDraft: boolean;
  readonly onFollowUp: (command: string) => void;
}) {
  return <section className="chatroom-transcripts" aria-label="Team chatrooms">
    {rooms.map((room) => <details className="chatroom-transcript" key={room.roomId} open>
      <summary>{room.modeLabel ?? "Chatroom"} · {room.topic}</summary>
      <p className="chatroom-transcript__notice">{room.historyNotice}</p>
      {room.rounds.map((round) => <section key={round.sessionId} aria-label={"Discussion round " + round.round}>
        <h3>Round {round.round} · {round.topic}</h3>
        <p>{round.statusLabel}</p>
        {round.maxContributionsPerParticipant !== undefined && <p className="chatroom-transcript__notice">
          Up to {round.maxContributionsPerParticipant} contributions each
        </p>}
        <p className="chatroom-transcript__notice">Deadline: <time dateTime={round.deadline}>{round.deadline}</time></p>
        <ul aria-label="Participant evidence">
          {round.participants.map((person) => <li key={person.agentId}>
            {person.label}: {person.contributionCount !== undefined && person.contributionLimit !== undefined
              ? `${person.contributionCount} / ${person.contributionLimit} contributions` : person.completionEligible ? "opening and peer reply recorded" :
              person.opening ? "awaiting peer reply" : "awaiting opening position"}
            {person.brief && <p className="chatroom-transcript__notice">{person.brief}</p>}
          </li>)}
        </ul>
        <p className="chatroom-transcript__notice">{round.transcriptNotice}</p>
        <ol aria-label={"Round " + round.round + " public discussion"}>
          {round.contributions.map((post) => <li key={post.recordId} id={"chatroom-" + post.recordId}>
            <p><strong>{post.authorLabel}</strong> · {post.kind}{post.sequence !== undefined && ` · Turn ${post.sequence}`}</p>
            {post.inReplyTo && <p className="chatroom-transcript__notice">
              Reply to <code>{post.inReplyTo.recordId} v{post.inReplyTo.version}</code>
            </p>}
            <ConversationMarkdown source={post.content} />
            <ChatroomReferences sources={post.sources} citations={post.citedContributions} />
          </li>)}
        </ol>
        {round.summary && <section className="chatroom-summary" aria-label={"Round " + round.round + " summary"}>
          <h3>Summary · {round.summary.authorLabel}</h3>
          <p className="chatroom-transcript__notice">Agent-authored synthesis · not independent verification</p>
          <ConversationMarkdown source={round.summary.content} />
          <ChatroomReferences sources={round.summary.sources} citations={round.summary.citedContributions} />
        </section>}
      </section>)}
      <button type="button" disabled={!canDraft} onClick={() => onFollowUp(room.followUpCommand)}
        title={canDraft ? "Draft a question for another bounded round" : "Finish or clear your current draft first"}>
        Ask a deeper question
      </button>
    </details>)}
  </section>;
}

/** Show supplied source references and exact contribution versions without fetching or verifying their contents. */
function ChatroomReferences({ sources, citations }: {
  readonly sources: readonly ChatroomSource[] | undefined;
  readonly citations: readonly ChatroomCitation[] | undefined;
}) {
  return <>
    {sources && sources.length > 0 && <details className="chatroom-sources">
      <summary>Sources · unverified references</summary>
      <ul>{sources.map((source, index) => <li key={index}>
        <strong>{source.title}</strong><br /><code>{source.ref}</code>
      </li>)}</ul>
    </details>}
    {citations && citations.length > 0 && <p className="chatroom-transcript__notice">
      Cites: {citations.map((citation) => `${citation.recordId} v${citation.version}`).join(", ")}
    </p>}
  </>;
}
