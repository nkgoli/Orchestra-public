/** Edit human chat text alongside explicit agent-ID spans, with mention selection and token-aware deletion. */

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { editAgentMentions, type AgentMention } from "../core/human-chat-command.js";

import { AgentMentionText } from "./AgentMentionText.js";
import { agentRoleLabel } from "../core/project-team.js";

interface MentionAgent { readonly id: string; readonly name: string; readonly role: string }

/** Let the textarea draw the draft and caret. Only selected mentions need background highlights. */
export function AgentMentionComposer({ draft, mentions, agents, inputRef, disabled, placeholder, onChange, onSubmit }: {
  readonly draft: string; readonly mentions: readonly AgentMention[]; readonly agents: readonly MentionAgent[];
  readonly inputRef: RefObject<HTMLTextAreaElement | null>; readonly disabled: boolean; readonly placeholder: string;
  readonly onChange: (draft: string, mentions: readonly AgentMention[]) => void; readonly onSubmit: () => void;
}) {
  const [cursor, setCursor] = useState(draft.length);
  const [selection, setSelection] = useState(0);
  const [dismissed, setDismissed] = useState<string>();
  const restore = useRef<number | undefined>(undefined);
  const overlay = useRef<HTMLDivElement>(null);
  const hasMentions = mentions.length > 0;
  // Only a query shorter than 80 characters can open the list. Bound the search
  // even when typing at the end of a long pasted document.
  const from = Math.max(0, cursor - 80);
  const offset = draft.slice(from, cursor).lastIndexOf("@");
  const at = offset < 0 ? -1 : from + offset;
  const query = at >= 0 && (at === 0 || /[\s(]/u.test(draft[at - 1]!)) &&
    !mentions.some((mention) => at >= mention.start && at < mention.end) && !draft.slice(at, cursor).includes("\n")
    ? draft.slice(at + 1, cursor) : undefined;
  const queryKey = `${at}:${query}`;
  const open = !disabled && query !== undefined && dismissed !== queryKey;
  const matches = open ? agents.filter((agent) => `${agent.name} ${agentRoleLabel(agent.role)}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())) : [];
  const selectedIndex = Math.min(selection, Math.max(0, matches.length - 1));

  useLayoutEffect(() => {
    if (restore.current === undefined) return;
    inputRef.current?.focus(); inputRef.current?.setSelectionRange(restore.current, restore.current);
    setCursor(restore.current); restore.current = undefined;
  }, [draft, inputRef]);

  // Inserting the first mention in an already scrolled draft need not fire a
  // scroll event. Align the newly mounted layer once, without measuring each edit.
  useLayoutEffect(() => {
    if (overlay.current && inputRef.current) overlay.current.scrollTop = inputRef.current.scrollTop;
  }, [hasMentions, inputRef]);

  /** Replace the active query with a selected agent token, retain unaffected mention spans and restore the caret after the insertion. */
  const choose = (agent: MentionAgent) => {
    const token = `@${agent.name}`;
    const next = draft.slice(0, at) + token + " " + draft.slice(cursor);
    const retained = editAgentMentions(draft, next, mentions);
    restore.current = at + token.length + 1;
    onChange(next, [...retained, { agentId: agent.id, label: agent.name, start: at, end: at + token.length }].sort((a, b) => a.start - b.start));
    setSelection(0);
  };
  return <div className="agent-mention-composer" onBlur={event => {
    if (open && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setDismissed(queryKey);
  }}>
    {hasMentions && <div className="agent-mention-composer__overlay" ref={overlay} aria-hidden="true">
      <AgentMentionText text={draft + "\n"} mentions={mentions} />
    </div>}
    <textarea ref={inputRef} id="manager-message" rows={1} value={draft} disabled={disabled} placeholder={placeholder}
      aria-describedby="manager-message-attachment-hint manager-communication-status" aria-autocomplete="list"
      aria-controls={open ? "consultant-mention-options" : undefined}
      aria-activedescendant={open && matches.length ? `consultant-mention-${selectedIndex}` : undefined}
      onScroll={(event) => { if (overlay.current) overlay.current.scrollTop = event.currentTarget.scrollTop; }}
      onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
      onClick={() => setDismissed(undefined)}
      onChange={(event) => { const value = event.currentTarget.value; setCursor(event.currentTarget.selectionStart); setSelection(0);
        onChange(value, editAgentMentions(draft, value, mentions)); }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault(); setSelection((selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % Math.max(1, matches.length)); return;
        }
        if (open && event.key === "Escape") { event.preventDefault(); setDismissed(queryKey); return; }
        if (open && matches[selectedIndex] && (event.key === "Enter" && !event.shiftKey || event.key === "Tab" && !event.shiftKey)) {
          event.preventDefault(); choose(matches[selectedIndex]!); return;
        }
        const caret = event.currentTarget.selectionStart;
        if (caret === event.currentTarget.selectionEnd && (event.key === "Backspace" || event.key === "Delete")) {
          const token = mentions.find((mention) => event.key === "Backspace" ? mention.end === caret : mention.start === caret);
          if (token) { event.preventDefault(); const next = draft.slice(0, token.start) + draft.slice(token.end);
            restore.current = token.start; onChange(next, editAgentMentions(draft, next, mentions)); return; }
        }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); onSubmit(); }
      }} />
    {open && <div className="agent-mention-composer__choices" id="consultant-mention-options" role="listbox" aria-label="Subagent profiles">
      {matches.map((agent, index) => <button key={agent.id} id={`consultant-mention-${index}`} type="button" role="option"
        aria-selected={selectedIndex === index} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(agent)}>
        <strong>{agent.name}</strong><small>{agentRoleLabel(agent.role)}</small>
      </button>)}
      {matches.length === 0 && <p>No matching subagent profile.</p>}
    </div>}
  </div>;
}
