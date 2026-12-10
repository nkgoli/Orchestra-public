// Mirror production agent-backend-persistent-session's logical-message grouping.
// Message IDs are formatting hints, never authority or authorship proof.
export function turnObservation() {
  const groups = new Map();
  const ungrouped = [];
  const tools = new Map();
  return {

    /** Registers the element observed by this browser API fixture. */ observe(event) {
      if (event.type === "text_delta" && event.stream === "output" && event.text?.length > 0) {
        if (!event.messageId) ungrouped.push(event.text);
        else {
          if (!groups.has(event.messageId)) groups.set(event.messageId, []);
          groups.get(event.messageId).push(event.text);
        }
      }
      if (event.type === "tool_call" && event.toolCallId) {
        const name = event.title;
        if (!tools.has(event.toolCallId) || (typeof name === "string" && name !== "tool call")) {
          tools.set(event.toolCallId, typeof name === "string" && /^[a-zA-Z0-9_.:/ -]{1,100}$/u.test(name) ? name : "tool");
        }
      }
    },

    /** Builds the terminal turn result returned by the observation fixture. */ result() {
      return { finalMessage: ([...groups.values()].at(-1) ?? ungrouped).join(""),
        toolNames: [...tools.values()], toolCalls: tools.size };
    },
  };
}
