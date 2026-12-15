/** Production chat components with disposable messages and no connection to a service or account. */
import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { FactoryWorkspaceChat } from "../app/src/ui/FactoryWorkspaceChat";
import { useHumanChatComposer } from "../app/src/ui/use-human-chat-composer";
import "../app/src/ui/orchestra.css";
import "../app/src/ui/workspace-appearance.css";
import "../app/src/ui/workspace-palettes.css";

const noop = () => {};
const manager = { id: "typing-manager", name: "Maya", role: "Project Manager", color: "#7ea8ee" };
const consultants = [{ id: "typing-worker", name: "Sparrow", role: "Software Engineer", color: "#7ea8ee" }];
const empty = [];
const chatAttachments = { pending: empty, uploading: false, clear: noop };
const commands = { promote: noop, sendMessage() { throw new Error("Unexpected send"); } };
const root = createRoot(document.getElementById("root"));

function message(i) {
  return { kind: "message", eventId: "event-" + i, channelId: "typing-channel", messageId: "message-" + i,
    committedAt: "2026-10-31T12:00:00.000Z", reconcilesProvisionalIds: [], author: { kind: "human", displayName: "You" },
    body: "Saved conversation message " + i + "." };
}

function Workspace({ entries, onCommit }) {
  const composer = useHumanChatComposer({ projectId: "typing-project", commands, chatAttachments, canSend: true,
    projectSuspended: false, managerCommunicable: true });
  useLayoutEffect(onCommit, [onCommit]);
  return <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={consultants}
    canSend visibleEntries={entries} teamConversations={empty} visibleProvisional={empty} showProvisional={false}
    commands={commands} onShowProvisional={noop} onSelectManager={noop} onOpenOutput={noop} {...composer.composerProps} />;
}

// Mirror chat-input-responsiveness.cases.tsx. A "b" advances the window by one message.
// Listen after React has received the native input. A capture-phase root.render would
// reset a controlled field before the change handler even sees the edit.
let entries = Array.from({ length: 200 }, (_, i) => message(i));
let next = entries.length;
root.render(<Workspace entries={entries} onCommit={noop} />);
document.addEventListener("input", event => {
  const input = event.target;
  const start = event.timeStamp;
  window.sample = new Promise(resolve => {
    const committed = () => {
      const commitMs = performance.now() - start;
      requestAnimationFrame(() => setTimeout(() => {
        const frameMs = performance.now() - start;
        const intact = document.activeElement === input && input.selectionStart === input.value.length &&
          input.selectionEnd === input.value.length && document.body.textContent.includes(entries.at(-1).body);
        resolve({ frameMs, commitMs, intact, value: input.value });
      }, 0));
    };
    if (event.data === "b") {
      entries = [...entries.slice(1), message(next++)];
      root.render(<Workspace entries={entries} onCommit={committed} />);
    } else {
      queueMicrotask(committed);
    }
  });
});
