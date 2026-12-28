/**
 * Contract between the Nanodeck channel and the telegram-mirror module. Kept
 * free of runtime imports so the channel does not pull in the router or the DB.
 *
 * Wire frame, adapter → bridge (shared with the nanodeck repo):
 *
 *   {
 *     type: 'mirror_message',
 *     id: string,                    // unique; same id = same message
 *     sessionId: 'telegram-mirror',  // always
 *     role: 'user' | 'agent',        // who wrote it in the Telegram chat
 *     text: string,                  // may be empty when there are attachments
 *     ts: number,                    // milliseconds since the epoch
 *     attachments?: [{ id: string }] // uploaded first, to the same sessionId
 *     reply_to?: string              // agent lines: id of the user message answered
 *   }
 *
 * In the other direction the bridge sends an ordinary `user_message` with
 * `sessionId: 'telegram-mirror'`.
 *
 * Notifications, bridge → adapter, to be posted to the same Telegram chat:
 *
 *   { type: 'telegram_notify', id: string, chatId: string, title: string,
 *     preview: string /* max 140 characters *\/, ts: number }
 *
 * The adapter answers `{ type: 'telegram_notify_ack', id }` once Telegram has
 * accepted the message. No ack means not sent: the bridge retries once.
 */
import type { InboundEvent, OutboundFile } from '../../channels/adapter.js';

export const MIRROR_SESSION_ID = 'telegram-mirror';

export interface MirrorMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  ts: number;
  /** Files of an agent reply, for the channel to upload. */
  files?: OutboundFile[];
  /** Names the reply lists, so one that could not be read is reported. */
  declaredFiles?: string[];
  /** Agent lines: the id Nanodeck knows the answered message by. */
  replyTo?: string;
  /** User lines: the Telegram message id, needed to stop its turn. */
  sourceId?: string;
}

/** A message typed on Nanodeck into the mirrored chat. */
export interface MirrorInput {
  id: string;
  timestamp: string;
  content: { text: string; attachments?: unknown[] };
}

export type MirrorInboundHandler = (
  input: MirrorInput,
  route: (event: InboundEvent) => void | Promise<void>,
) => Promise<void>;

let inboundHandler: MirrorInboundHandler | null = null;

export function setMirrorInboundHandler(handler: MirrorInboundHandler): void {
  inboundHandler = handler;
}

export function getMirrorInboundHandler(): MirrorInboundHandler | null {
  return inboundHandler;
}

/** The part of a `telegram_notify` frame that ends up in the Telegram message. */
export interface TelegramNotification {
  id: string;
  title: string;
  preview: string;
}

/** Rejects when the message could not be sent. */
export type TelegramNotifyHandler = (notification: TelegramNotification) => Promise<void>;

let notifyHandler: TelegramNotifyHandler | null = null;

export function setTelegramNotifyHandler(handler: TelegramNotifyHandler): void {
  notifyHandler = handler;
}

export function getTelegramNotifyHandler(): TelegramNotifyHandler | null {
  return notifyHandler;
}
