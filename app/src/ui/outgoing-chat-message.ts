/** UI-120/122: local send presentation; never a committed event or an Agent delivery claim. */
export interface OutgoingChatMessage {
  readonly idempotencyKey: string;
  readonly projectId: string;
  readonly channelId: string;
  readonly content: string;
  readonly attachmentCount: number;
  readonly state: "sending" | "sent";
  readonly messageId?: string;
  readonly channelVersion?: number;
}
