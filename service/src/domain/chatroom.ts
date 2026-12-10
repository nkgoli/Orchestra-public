/** Parses bounded discussion metadata; participant membership is checked separately against the assigned roster. */
/** PM-132: additive metadata; the enclosing Task remains the only authority. */
export interface ChatroomContract {
  readonly roomId: string;
  readonly round: number;
  readonly deadline: string;
  readonly mode?: "debate" | "discuss" | "research";
  readonly participantBriefs?: readonly { readonly agentId: string; readonly brief: string }[];
  readonly summarizerAgentId?: string;
  readonly requirePeerReply?: boolean;
}

/** Rejects unknown fields and noncanonical UTC deadlines, then copies optional briefs away from caller-owned input. */
export function parseChatroomContract(value: unknown): ChatroomContract {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("CHATROOM_CONTRACT_INVALID");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["roomId", "round", "deadline", "mode", "participantBriefs", "summarizerAgentId", "requirePeerReply"].includes(key)) ||
    typeof record["roomId"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(record["roomId"]) ||
    !Number.isSafeInteger(record["round"]) || Number(record["round"]) < 1 || Number(record["round"]) > 1_000 ||
    typeof record["deadline"] !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(record["deadline"]) ||
    !Number.isFinite(Date.parse(record["deadline"])) ||
    new Date(record["deadline"]).toISOString().replace(".000Z", "Z") !== record["deadline"].replace(".000Z", "Z")) {
    throw new Error("CHATROOM_CONTRACT_INVALID");
  }
  if (record.mode !== undefined && !["debate", "discuss", "research"].includes(String(record.mode))) {
    throw new Error("CHATROOM_CONTRACT_INVALID");
  }
  if (record.requirePeerReply !== undefined && typeof record.requirePeerReply !== "boolean") throw new Error("CHATROOM_CONTRACT_INVALID");
  if (record.summarizerAgentId !== undefined && !validText(record.summarizerAgentId, 512)) {
    throw new Error("CHATROOM_CONTRACT_INVALID");
  }
  if (record.participantBriefs !== undefined && (!Array.isArray(record.participantBriefs) ||
    record.participantBriefs.length > 16 || record.participantBriefs.some((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return true;
      const brief = value as Record<string, unknown>;
      return Object.keys(brief).some((key) => !["agentId", "brief"].includes(key)) ||
        !validText(brief.agentId, 512) || !validText(brief.brief, 1_024);
    }))) throw new Error("CHATROOM_CONTRACT_INVALID");
  return {
    ...(record.requirePeerReply === undefined ? {} : { requirePeerReply: record.requirePeerReply as boolean }),
    roomId: record["roomId"], round: Number(record["round"]), deadline: record["deadline"],
    ...(record.mode === undefined ? {} : { mode: record.mode as NonNullable<ChatroomContract["mode"]> }),
    ...(record.participantBriefs === undefined ? {} : {
      participantBriefs: structuredClone(record.participantBriefs) as NonNullable<ChatroomContract["participantBriefs"]>,
    }),
    ...(record.summarizerAgentId === undefined ? {} : { summarizerAgentId: record.summarizerAgentId as string }),
  };
}

/** Briefs and the optional synthesizer address existing participants, never new work. */
export function validChatroomParticipants(room: ChatroomContract, participants: readonly string[]): boolean {
  const briefs = room.participantBriefs;
  return (room.summarizerAgentId === undefined || participants.includes(room.summarizerAgentId)) &&
    (briefs === undefined || (briefs.length === participants.length &&
      new Set(briefs.map((item) => item.agentId)).size === briefs.length &&
      briefs.every((item) => participants.includes(item.agentId))));
}

/** Accepts bounded nonblank participant text while preserving its original spacing. */
function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= limit && !value.includes("\0");
}
