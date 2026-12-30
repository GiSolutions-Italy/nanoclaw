/**
 * Two-way mirror between the private Telegram chat and Nanodeck.
 *
 *  - Telegram → Nanodeck: an engagement gate observes inbound messages (it
 *    never changes the outcome) and a post-delivery hook observes the agent's
 *    replies; both become `mirror_message` frames (see bridge.ts).
 *  - Nanodeck → Telegram: a `user_message` in the `telegram-mirror` session is
 *    echoed to the chat as `[Nanodeck] …` and routed as a Telegram inbound, so
 *    the agent answers in Telegram and the reply is mirrored back.
 *
 * The same chat receives the bridge's `telegram_notify` frames. Those are not
 * conversation: they reach neither the agent nor the mirror.
 *
 * Only one chat is mirrored: the wired Telegram DM (the owner's, if several).
 * Groups and other people's DMs never reach Nanodeck.
 *
 * Mirroring is best effort: it never blocks routing or delivery, errors are
 * only logged, and frames produced while the bridge is down are lost.
 */
import { createHash } from 'crypto';

import { getChannelAdapterExact } from '../../channels/channel-registry.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import {
  getDeliveryAdapter,
  onDeliveryAdapterReady,
  registerPostDeliveryHook,
  type ChannelDeliveryAdapter,
} from '../../delivery.js';
import { log } from '../../log.js';
import type { OutboundFile } from '../../channels/adapter.js';
import type { OutboundMessage } from '../../mailbox/index.js';
import { registerEngagementGate, type EngagementGateInput } from '../../router.js';
import type { MessagingGroup, Session } from '../../types.js';
import { getUser } from '../permissions/db/users.js';
import {
  setMirrorInboundHandler,
  setTelegramNotifyHandler,
  type MirrorInboundHandler,
  type MirrorMessage,
  type TelegramNotifyHandler,
} from './bridge.js';

const CHANNEL = 'telegram';
/** Marks inbound messages that came from Nanodeck, so they are not mirrored back to it. */
const FROM_NANODECK = 'nd-';
const PREFIX = '[Nanodeck]';
const SEEN_MAX = 2000;

type MirrorSink = { sendMirror(message: MirrorMessage): Promise<boolean> };
type MirrorExtras = Pick<MirrorMessage, 'files' | 'declaredFiles' | 'replyTo' | 'sourceId'>;

/** The live Nanodeck adapter, or null when the channel is disabled. */
function sink(): MirrorSink | null {
  const adapter = getChannelAdapterExact('nanodeck') as Partial<MirrorSink> | undefined;
  return adapter?.sendMirror ? (adapter as MirrorSink) : null;
}

/** The mirrored chat: a wired Telegram DM, preferring the owner's and the default bot. */
async function mirrorChat(): Promise<MessagingGroup | undefined> {
  return getDb().get<MessagingGroup>(
    `SELECT mg.* FROM messaging_groups mg
      WHERE mg.channel_type = ? AND mg.is_group = 0
        AND EXISTS (SELECT 1 FROM messaging_group_agents w WHERE w.messaging_group_id = mg.id)
      ORDER BY EXISTS (SELECT 1 FROM user_roles r WHERE r.role = 'owner' AND r.user_id = mg.platform_id) DESC,
               (mg.instance = mg.channel_type) DESC, mg.created_at ASC, mg.id ASC
      LIMIT 1`,
    CHANNEL,
  );
}

function textOf(raw: string): string {
  try {
    const content = JSON.parse(raw) as Record<string, unknown> | null;
    // Edits and reactions are operations on an earlier message, not new ones.
    if (!content || typeof content !== 'object' || content.operation) return '';
    const text = content.markdown || content.text;
    return typeof text === 'string' && text.trim() ? text : '';
  } catch {
    return '';
  }
}

/** Platform ids carry characters (`:`) the protocol's id format does not allow. */
const mirrorId = (key: string): string => `tg-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;

const inboundKey = (messagingGroupId: string, messageId: string): string => `in:${messagingGroupId}:${messageId}`;

/** What Nanodeck calls the message an outbound row answers. */
function replyTo(msg: OutboundMessage, chatId: string): string | undefined {
  // An agent-to-agent id names no user message.
  if (!msg.inReplyTo || msg.inReplyTo.startsWith('a2a-')) return undefined;
  // The router suffixes inbound ids with the agent group.
  const colon = msg.inReplyTo.lastIndexOf(':');
  const source = colon === -1 ? msg.inReplyTo : msg.inReplyTo.slice(0, colon);
  if (!source) return undefined;
  return source.startsWith(FROM_NANODECK) ? source.slice(FROM_NANODECK.length) : mirrorId(inboundKey(chatId, source));
}

/** Ids already mirrored (insertion-ordered, capped): one message can pass the gate once per wiring. */
const seen = new Set<string>();

async function send(
  key: string,
  role: MirrorMessage['role'],
  text: string,
  ts: number,
  extras?: MirrorExtras,
): Promise<void> {
  const target = sink();
  if (!target || seen.has(key)) return;
  seen.add(key);
  if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
  const id = mirrorId(key);
  if (!(await target.sendMirror({ id, role, text, ts, ...extras }))) {
    log.warn('Telegram mirror: Nanodeck not connected, message not mirrored', { id, role });
  }
}

async function mirrorInbound({ event, mg }: EngagementGateInput): Promise<void> {
  if (!sink()) return;
  const text = textOf(event.message.content);
  if (!text || (await mirrorChat())?.id !== mg.id) return;
  const ts = Date.parse(event.message.timestamp);
  await send(inboundKey(mg.id, event.message.id), 'user', text, Number.isNaN(ts) ? Date.now() : ts, {
    sourceId: event.message.id,
  });
}

/** The file names an outbound message lists. */
function declaredFiles(raw: string): string[] {
  try {
    const files = (JSON.parse(raw) as { files?: unknown } | null)?.files;
    return Array.isArray(files) ? files.filter((name): name is string => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

async function mirrorOutbound(
  msg: OutboundMessage,
  platformId: string,
  session: Session,
  text: string,
  files: MirrorExtras,
): Promise<void> {
  const chat = await mirrorChat();
  if (chat?.platform_id !== platformId) return;
  // A second bot shares the user's platform id: its conversation is not the mirrored one.
  if (session.messaging_group_id && session.messaging_group_id !== chat.id) {
    const origin = await getMessagingGroup(session.messaging_group_id);
    if (origin?.channel_type === CHANNEL && origin.platform_id === platformId) return;
  }
  const answered = replyTo(msg, chat.id);
  await send(`out:${session.id}:${msg.id}`, 'agent', text, Date.now(), {
    ...files,
    ...(answered && { replyTo: answered }),
  });
}

const failed = (direction: string) => (err: unknown) => log.warn('Telegram mirror failed', { direction, err });

registerEngagementGate((input) => {
  const { event, mg, outcome } = input;
  if (mg.channel_type === CHANNEL && outcome !== 'drop' && !event.message.id.startsWith(FROM_NANODECK)) {
    void mirrorInbound(input).catch(failed('inbound'));
  }
  return outcome;
});

// Delivery awaits its hooks, so this one must return without waiting.
registerPostDeliveryHook((msg, session, info: { files?: OutboundFile[] }) => {
  if (msg.channelType !== CHANNEL || !msg.platformId || !sink()) return;
  const text = textOf(msg.content);
  const names = declaredFiles(msg.content);
  if (!text && !names.length) return;
  const files = names.length ? { files: info.files, declaredFiles: names } : {};
  void mirrorOutbound(msg, msg.platformId, session, text, files).catch(failed('outbound'));
});

// The Nanodeck socket can deliver before the host has set its delivery adapter.
const deliveryReady = new Promise<ChannelDeliveryAdapter>((resolve) => onDeliveryAdapterReady(resolve));

/** Post to the mirrored chat through the Telegram channel. Throws when it cannot be sent. */
async function postToChat(chat: MessagingGroup, text: string, deliveryId: string): Promise<void> {
  const delivery = getDeliveryAdapter() ?? (await deliveryReady);
  await delivery.deliver(
    chat.channel_type,
    chat.platform_id,
    null,
    'chat',
    JSON.stringify({ text }),
    undefined,
    chat.instance,
    deliveryId,
  );
}

/** Throws when the message could not be handed over: the channel then leaves it un-acked. */
const fromNanodeck: MirrorInboundHandler = async ({ id, timestamp, content }, route) => {
  const chat = await mirrorChat();
  if (!chat) throw new Error('No wired Telegram DM to mirror into');
  // Telegram gets the names of attached files; the files themselves go to the agent.
  const names = ((content.attachments ?? []) as Array<{ name?: string }>).map((a) => `📎 ${a.name}`);
  await postToChat(chat, `${PREFIX} ${[content.text, ...names].filter(Boolean).join('\n')}`, `nanodeck-mirror:${id}`);
  // In a DM the chat address is also the user's id (`telegram:<id>`).
  const user = await getUser(chat.platform_id);
  await route({
    channelType: chat.channel_type,
    instance: chat.instance,
    platformId: chat.platform_id,
    threadId: null,
    message: {
      id: `${FROM_NANODECK}${id}`,
      kind: 'chat',
      timestamp,
      content: JSON.stringify({ ...content, sender: user?.display_name ?? 'Gianluca', senderId: chat.platform_id }),
      isMention: true,
      isGroup: false,
    },
  });
};

const notify: TelegramNotifyHandler = async ({ id, title, preview }) => {
  const chat = await mirrorChat();
  if (!chat) throw new Error('No wired Telegram DM to notify');
  await postToChat(chat, [PREFIX, title].join(' ').trim() + (preview ? `\n${preview}` : ''), `nanodeck-notify:${id}`);
};

setMirrorInboundHandler(fromNanodeck);
setTelegramNotifyHandler(notify);
