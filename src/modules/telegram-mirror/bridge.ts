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
 *     text: string,
 *     ts: number                     // milliseconds since the epoch
 *   }
 *
 * In the other direction the bridge sends an ordinary `user_message` with
 * `sessionId: 'telegram-mirror'`.
 */
import type { InboundEvent } from '../../channels/adapter.js';

export const MIRROR_SESSION_ID = 'telegram-mirror';

export interface MirrorMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  ts: number;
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
