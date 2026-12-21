import type { Services } from "../services.js";
import { TelegramChannel } from "./telegram.js";

/** A button under a message. `data` = callback payload (≤ 64 bytes, handled by the bot); `url` = plain link. */
export interface NotifyButton { text: string; data?: string; url?: string }
export interface NotifyMessage {
  /** Plain text. Channels escape it for their own markup, so callers never pre-escape. */
  text: string;
  buttons?: NotifyButton[][];
}
export interface SendResult { sent: number; failed: number; skipped?: "not_configured" | "no_recipients" }

/** One way of reaching a store's admins. Future channels implement the same interface. */
export interface NotifyChannel {
  readonly name: string;
  /** `userIds` = specific admins, "all-admins" = everyone of that tenant who connected this channel. Must not throw for delivery failures. */
  send(tenantId: string, to: string[] | "all-admins", message: NotifyMessage): Promise<SendResult>;
}

export class NotImplementedError extends Error {
  constructor(public channel: string) { super(`Notification channel "${channel}" is not implemented yet`); this.name = "NotImplementedError"; }
}
export const notImplemented = (channel: string): never => { throw new NotImplementedError(channel); };

class StubChannel implements NotifyChannel {
  constructor(readonly name: string) {}
  async send(): Promise<SendResult> { return notImplemented(this.name); }
}
export class EmailChannel extends StubChannel { constructor() { super("email"); } }
export class WhatsAppChannel extends StubChannel { constructor() { super("whatsapp"); } }
export class SlackChannel extends StubChannel { constructor() { super("slack"); } }

/** All known channels by name. Only "telegram" works today; the others throw NotImplementedError. */
export function channelRegistry(svc: Services): Record<string, NotifyChannel> {
  return {
    telegram: new TelegramChannel(svc),
    email: new EmailChannel(),
    whatsapp: new WhatsAppChannel(),
    slack: new SlackChannel(),
  };
}
