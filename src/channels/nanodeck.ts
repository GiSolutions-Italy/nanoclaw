/**
 * Nanodeck channel — the Nanodeck web chat UI as a private, single-user chat.
 *
 * The adapter dials OUT to the Nanodeck bridge over WebSocket (the bridge never
 * connects in) and speaks the bridge↔adapter protocol v1 (docs/PROTOCOL.md in
 * the nanodeck repo):
 *
 *   bridge → adapter  user_message {id, timestamp, text, sessionId?}   (at-least-once)
 *                     voice notes add {kind: 'voice', duration_ms, mime, audio_path}
 *                     files add {attachments: [{id, name, mime, size, path}], text_is_placeholder?}
 *   adapter → bridge  transcript {id, text} | transcript_error {id, error}
 *   adapter → bridge  ack {id}                              (message taken in charge)
 *   adapter → bridge  hello {capabilities: ['cancel']}      (first frame of every connection)
 *   bridge → adapter  cancel {sessionId, id}                (stop the turn of user message `id`)
 *   adapter → bridge  cancel_result {sessionId, id, ok}
 *   adapter → bridge  agent_message {id, timestamp, text, sessionId?, attachments?: [{id}], reply_to?}
 *                     a card goes as {id, timestamp, sessionId?, card, fallbackText, reply_to?}
 *                     (choice_request and agent mirror_message carry reply_to too)
 *   bridge → adapter  ack {id}                              (agent_message stored)
 *   adapter → bridge  mirror_message {id, sessionId, role, text, ts}
 *                     (Telegram mirror, see modules/telegram-mirror/bridge.ts;
 *                     carries attachments like agent_message)
 *   bridge → adapter  title_request {id, sessionId, text}
 *   adapter → bridge  title {id, title}                     (nothing on failure)
 *   bridge → adapter  telegram_notify {id, chatId, title, preview, ts}
 *   adapter → bridge  telegram_notify_ack {id}              (sent on Telegram)
 *   adapter → bridge  session_usage {utilization, resetsAt, observedAt}
 *                     (Claude 5-hour session: `utilization` is the share used, 0..1;
 *                     `resetsAt` and `observedAt` are Unix milliseconds, `observedAt`
 *                     being when the agent runner got the figure. No id, no reply; a
 *                     bridge that does not know it answers `unsupported_type`, only
 *                     logged here. See modules/session-usage/bridge.ts.)
 *   both ways         ping / pong (JSON), plus native WS ping frames
 *   adapter → bridge  choice_request {id, sessionId?, title, question, options: [{label, value}], kind?}
 *   bridge → adapter  choice_response {id, sessionId?, value}   (a button click)
 *   bridge → adapter  error {code, message, id?}            (never closes the socket)
 *
 * Configuration (env or `.env`; the channel stays disabled, silently, if either
 * is missing):
 *   NANODECK_ADAPTER_URL    e.g. ws://192.168.178.15:8788/ws/adapter
 *   NANODECK_ADAPTER_TOKEN  sent as `Authorization: Bearer <token>`. Never logged.
 *
 * One user, one private conversation with platform_id `main`; every inbound
 * message is attributed to `nanodeck:gianluca`. The socket is
 * token-authenticated, so senders are trusted ('public').
 *
 * Each Nanodeck chat is a thread: an inbound `sessionId` becomes the threadId
 * (null when absent), and the threadId of an outbound message goes back as
 * `sessionId`. With a per-thread wiring every chat gets its own agent session.
 *
 * Voice notes are acked on arrival, then downloaded, transcribed and passed on as
 * `[voice: <transcript>]` with the audio as an inbox attachment (see
 * nanodeck-voice.ts). `attachment`, `choice`, `card` and `voice` frame types
 * (reserved) and agent output with no text, card or file are ignored with a
 * debug log.
 *
 * A card with no buttons (send_card) goes as the `card` of one agent_message
 * (see nanodeck-cards.ts). It goes as text instead when it breaks the protocol
 * limits, carries files, is for the `telegram-mirror` chat or does not fit in a
 * frame. If the bridge rejects it (`invalid_card`, `invalid_text`), its
 * fallback text is sent once; that memory is lost on restart.
 *
 * Attached files (see nanodeck-attachments.ts) are downloaded before the message
 * is passed on and acked; a failed download leaves it un-acked. The agent's
 * files are uploaded to the chat first and referenced by id; one that cannot be
 * uploaded is named in the text instead. A file always needs a chat, so a
 * message with files and none of its own is placed like an approval card (below).
 *
 * Buttons work as on the Chat SDK channels (Telegram): an ask_question, approval
 * cards included, goes out as `choice_request` (see nanodeck-cards.ts) and the
 * click comes back to the host through `onAction`, which authorizes and decides.
 *
 * An approval card must sit in an existing chat: the bridge refuses a
 * `choice_request` without one, and no frame creates a chat. A card with no
 * chat of its own goes to the latest Nanodeck chat known, then (on
 * `unknown_session`) to older ones, and last to the `telegram-mirror` chat,
 * which the bridge creates on the first `mirror_message`.
 *
 * Chat titles (see nanodeck-title.ts): a `title_request` is answered by a model
 * call on the host, outside the chat's agent session, one at a time. If it fails
 * nothing is sent and the bridge keeps its own truncated title.
 *
 * Stop button (see nanodeck-cancel.ts): a `cancel` kills the chat's container,
 * after closing the message so nothing runs it again. A message still waiting
 * here is dropped. Replies to a cancelled message that had not gone out yet are
 * not sent.
 *
 * Reliability:
 *  - Reconnects with exponential backoff (+ jitter); the counter resets once a
 *    connection has stayed up for `stableMs`, so a bridge that keeps kicking us
 *    (close code 4000 "replaced") does not turn into a 1s reconnect storm.
 *  - The bridge redelivers every un-acked user_message after reconnect, so
 *    inbound is deduplicated by id. A message is acked only after the host has
 *    accepted it; if the host throws, no ack is sent and the bridge retries.
 *    Voice notes are the exception (acked first, as the protocol asks), so one
 *    still being processed when the host stops is not redelivered.
 *  - A telegram_notify is acked only once Telegram has accepted it; on failure
 *    there is no ack and the bridge retries. Sent ids are remembered, so a
 *    retry after a lost ack is acked again without a second message.
 *  - The latest session_usage (highest `observedAt`, whichever agent sent it) is
 *    kept in memory and sent first on every (re)connection; while disconnected
 *    a new figure is only kept, never queued or retried.
 *  - deliver() throws while disconnected, which puts the outbound row on the
 *    host's delivery retry path instead of silently dropping it. agent_message
 *    ids derive from the host's deliveryId, so a retry is idempotent on the bridge.
 */
import { randomUUID } from 'crypto';
import path from 'path';

import WebSocket from 'ws';

import { DATA_DIR } from '../config.js';
import { getRecentThreadIds } from '../db/sessions.js';
import { envValue } from '../env.js';
import { log } from '../log.js';
import type { ResponseOutcome } from '../response-registry.js';
import { setSessionUsageSink, type SessionUsage } from '../modules/session-usage/bridge.js';
import {
  getMirrorInboundHandler,
  getTelegramNotifyHandler,
  MIRROR_SESSION_ID,
  type MirrorMessage,
} from '../modules/telegram-mirror/bridge.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRANSCRIBE_SCRIPT,
  downloadVoice,
  sweepVoiceFiles,
  transcribeVoice,
  VoiceError,
  voiceFileName,
  voiceMime,
} from './nanodeck-voice.js';
import { stopTurn, type StopTurn } from './nanodeck-cancel.js';
import { downloadAttachments, MAX_ATTACHMENTS, uploadAttachments } from './nanodeck-attachments.js';
import { cardText, choiceCard, protocolCard, type ChoiceCard, type ProtocolCard } from './nanodeck-cards.js';
import { DEFAULT_CLAUDE_BIN, DEFAULT_TITLE_MODEL, generateTitle } from './nanodeck-title.js';
import { resolveQuestionRender } from './question-render-registry.js';

export const NANODECK_URL_ENV = 'NANODECK_ADAPTER_URL';
export const NANODECK_TOKEN_ENV = 'NANODECK_ADAPTER_TOKEN';

/** The single private chat. */
export const PLATFORM_ID = 'main';
const SENDER_NAME = 'Gianluca';
const SENDER_ID = 'nanodeck:gianluca';

/** Protocol limits. */
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_AGENT_TEXT = 32000;
const MAX_USER_TEXT = 8000;
const MAX_NOTIFY_ID = 200;
const MAX_NOTIFY_TITLE = 200;
const MAX_NOTIFY_PREVIEW = 140;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Frame types the protocol reserves for phase 3; ignored for now. */
const PHASE3_TYPES = new Set(['attachment', 'choice', 'card', 'voice']);

const SEEN_IDS_MAX = 2000;
const SENT_CARDS_MAX = 500;
/** Bridge errors that mean a card was not stored and must not be sent again. */
const CARD_ERRORS = new Set<unknown>(['invalid_card', 'invalid_text']);
/** How many Nanodeck chats a card or file with no chat of its own is offered to. */
const FALLBACK_CHATS_MAX = 5;
/** Chats of the bridge's own that are not Nanodeck conversations (`voicechat` is not listed in the UI). */
const FIXED_CHATS = new Set([MIRROR_SESSION_ID, 'voicechat']);
/** What a click that decided nothing is answered with (same wording as the Chat SDK bridge). */
const CLICK_NOTES: Partial<Record<ResponseOutcome, string>> = {
  refused: 'Only an approver can answer this.',
  closed: 'No longer available',
};
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * DM-shaped, token-authenticated; every line is for the agent.
 * `sessionMode: 'per-thread'` is required, not cosmetic: the router only forces
 * per-thread sessions in groups, so a DM wiring must carry the mode itself.
 */
const CHAT_DEFAULTS = {
  engageMode: 'pattern',
  engagePattern: '.',
  threads: true,
  sessionMode: 'per-thread',
  unknownSenderPolicy: 'public',
} as const;

const NANODECK_DEFAULTS: ChannelDefaults = {
  dm: CHAT_DEFAULTS,
  group: CHAT_DEFAULTS,
  mentions: 'never',
};

export interface NanodeckOptions {
  url: string;
  token: string;
  /** First reconnect delay; doubles per consecutive failure. */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** A connection that lasted at least this long resets the backoff. */
  stableMs?: number;
  /** JSON ping cadence; the link is dropped after 2.5 silent intervals. */
  heartbeatMs?: number;
  /** Script run as `node <script> <audio file>` for voice notes. */
  transcribeScript?: string;
  downloadTimeoutMs?: number;
  /** The bridge gives an upload 10 seconds. */
  uploadTimeoutMs?: number;
  transcribeTimeoutMs?: number;
  /** Days to keep voice audio in session inboxes; 0 keeps it forever. */
  voiceRetentionDays?: number;
  sessionsDir?: string;
  /** Claude Code CLI used for chat titles, and the model it is asked for. */
  claudeBin?: string;
  titleModel?: string;
  /** Subscription token for the title CLI; without it the CLI uses the host's own login. */
  titleOauthToken?: string;
  titleTimeoutMs?: number;
  /** Stops a running turn. Without it the `cancel` capability is not declared. */
  stopTurn?: StopTurn;
  /** How long a `cancel` waits for a message the host is still routing. */
  cancelWaitMs?: number;
}

const setting = (key: string): string | undefined => (process.env[key] ?? envValue(key))?.trim() || undefined;

/** Voice settings (env or `.env`). An unusable retention value falls back to the default. */
export function resolveVoiceConfig(): { transcribeScript: string; voiceRetentionDays: number } {
  const days = Number(setting('VOICE_RETENTION_DAYS') ?? DEFAULT_RETENTION_DAYS);
  return {
    transcribeScript: setting('NANODECK_TRANSCRIBE_SCRIPT') ?? DEFAULT_TRANSCRIBE_SCRIPT,
    voiceRetentionDays: Number.isFinite(days) && days >= 0 ? days : DEFAULT_RETENTION_DAYS,
  };
}

/** Chat title settings (env or `.env`). */
export function resolveTitleConfig(): { claudeBin: string; titleModel: string; titleOauthToken?: string } {
  return {
    titleOauthToken: setting('CLAUDE_CODE_OAUTH_TOKEN'),
    claudeBin: setting('NANODECK_CLAUDE_BIN') ?? DEFAULT_CLAUDE_BIN,
    titleModel: setting('NANODECK_TITLE_MODEL') ?? DEFAULT_TITLE_MODEL,
  };
}

/** Resolve the connection settings, or null (disabled) when either is unset or the URL is unusable. */
export function resolveNanodeckConfig(): { url: string; token: string } | null {
  const url = (process.env[NANODECK_URL_ENV] ?? envValue(NANODECK_URL_ENV))?.trim();
  const token = (process.env[NANODECK_TOKEN_ENV] ?? envValue(NANODECK_TOKEN_ENV))?.trim();
  if (!url || !token) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw new Error('not a ws:// or wss:// URL');
  } catch (err) {
    // Never echo the raw value: a URL may carry credentials.
    log.warn(`Nanodeck channel disabled: ${NANODECK_URL_ENV} is not a valid ws:// or wss:// URL`, {
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  return { url, token };
}

function extractText(message: OutboundMessage): string | null {
  const content = message.content as Record<string, unknown> | string | undefined;
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return null;
  if (typeof content.text === 'string') return content.text;
  return cardText(content);
}

/** At most `max` characters, never ending on half a surrogate pair. */
const clip = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

/**
 * The frame with as much of the fallback text as the frame size allows, or null
 * when the card leaves no room for any of it.
 */
function fitCardFrame(
  head: Record<string, unknown>,
  fallbackText: string,
): (Record<string, unknown> & { fallbackText: string }) | null {
  const build = (length: number) => ({ ...head, fallbackText: clip(fallbackText, length) });
  const fits = (length: number) => Buffer.byteLength(JSON.stringify(build(length))) <= MAX_FRAME_BYTES;
  let low = 0;
  let high = Math.min(fallbackText.length, MAX_AGENT_TEXT);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  const frame = build(low);
  return fits(low) && (frame.fallbackText !== '' || fallbackText === '') ? frame : null;
}

/** Split on paragraph/line/space boundaries where possible so chunks stay under the protocol cap. */
function chunkText(text: string, max: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf('\n\n', max), rest.lastIndexOf('\n', max), rest.lastIndexOf(' ', max));
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export interface NanodeckAdapter extends ChannelAdapter {
  /** Copy a Telegram chat line, files included, to Nanodeck. False when the link is down. */
  sendMirror(message: MirrorMessage): Promise<boolean>;
}

export function createNanodeckAdapter(opts: NanodeckOptions): NanodeckAdapter {
  const initialBackoffMs = opts.initialBackoffMs ?? 1000;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const stableMs = opts.stableMs ?? 10_000;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  const transcribeScript = opts.transcribeScript ?? DEFAULT_TRANSCRIBE_SCRIPT;
  const downloadTimeoutMs = opts.downloadTimeoutMs ?? 30_000;
  const transcribeTimeoutMs = opts.transcribeTimeoutMs ?? 120_000;
  const uploadTimeoutMs = opts.uploadTimeoutMs ?? 15_000;
  const retentionDays = opts.voiceRetentionDays ?? DEFAULT_RETENTION_DAYS;
  const sessionsDir = opts.sessionsDir ?? path.join(DATA_DIR, 'v2-sessions');
  const claudeBin = opts.claudeBin ?? DEFAULT_CLAUDE_BIN;
  const titleModel = opts.titleModel ?? DEFAULT_TITLE_MODEL;
  const titleTimeoutMs = opts.titleTimeoutMs ?? 60_000;
  const cancelWaitMs = opts.cancelWaitMs ?? 10_000;
  // Host only: the URL may embed credentials, the token never leaves the header.
  const bridgeHost = new URL(opts.url).host;

  let config: ChannelSetup | null = null;
  let ws: WebSocket | null = null;
  let stopped = true;
  let failures = 0;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let lastSeen = 0;
  /** Serializes frame handling so messages reach the host in bridge order. */
  let inboundQueue: Promise<void> = Promise.resolve();
  /**
   * Per chat, the tail of the work waiting behind a voice note. Kept apart from
   * inboundQueue so a slow transcription never holds up other chats or pings.
   */
  const chats = new Map<string, Promise<void>>();
  /** Ids queued behind a voice note, not yet accepted by the host. */
  const queued = new Set<string>();
  /** Queued messages being handed to the host right now. */
  const handing = new Map<string, Promise<void>>();
  /** Outcome of each cancelled message id (insertion-ordered, capped). */
  const cancels = new Map<string, Promise<boolean>>();
  /** Telegram message id behind each mirrored user line (insertion-ordered, capped). */
  const mirrorSources = new Map<string, string>();
  /** Transcript frames waiting for the link to come back. */
  const unsent: Record<string, unknown>[] = [];
  let abort = new AbortController();
  /** Mirror lines go out in the order they happened, even while one is uploading. */
  let mirrorQueue: Promise<unknown> = Promise.resolve();
  let sweepTimer: NodeJS.Timeout | null = null;

  /** One model call at a time: a reconnect can redeliver a backlog of requests. */
  let titleQueue: Promise<void> = Promise.resolve();
  /** title_request ids waiting or running. */
  const titling = new Set<string>();

  /** Ids already handed to the host (insertion-ordered, capped). */
  const seen = new Set<string>();
  const remember = (id: string) => {
    seen.add(id);
    if (seen.size > SEEN_IDS_MAX) seen.delete(seen.values().next().value as string);
  };

  /** telegram_notify ids being sent, and already sent (insertion-ordered, capped). */
  const notifying = new Set<string>();
  const notified = new Set<string>();

  /**
   * Cards sent with buttons, by question id (insertion-ordered, capped). Lost on
   * restart: a later click is then checked against the stored card instead.
   */
  const cards = new Map<string, { messageId: string; threadId: string | null; values: string[] }>();

  /** Fallback text of cards not yet acked, by frame id (insertion-ordered, capped). */
  const pendingCards = new Map<string, { text: string; sessionId?: string; reply_to?: string }>();

  /** Nanodeck chats heard from, latest last. */
  const recentChats = new Set<string>();
  const rememberChat = (chatId: unknown) => {
    if (typeof chatId !== 'string' || !ID_RE.test(chatId) || FIXED_CHATS.has(chatId)) return;
    recentChats.delete(chatId);
    recentChats.add(chatId);
    if (recentChats.size > SENT_CARDS_MAX) recentChats.delete(recentChats.values().next().value as string);
  };

  /** Approval cards placed by the adapter and not yet acked: the chats still to try. */
  const unplaced = new Map<string, { frame: Record<string, unknown>; chat: string; rest: string[] }>();

  function sendFrame(frame: Record<string, unknown>): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      log.warn('Nanodeck: send failed', { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** Newest session_usage seen (by observedAt), kept for the next connection. */
  let latestUsage: SessionUsage | null = null;
  const usageFrame = (u: SessionUsage) => ({
    type: 'session_usage',
    utilization: u.utilization,
    resetsAt: u.resetsAt,
    observedAt: u.observedAt,
  });

  /** Keep the newest figure and send it now if the link is up; never throws, never retries. */
  function noteSessionUsage(usage: SessionUsage): void {
    if (latestUsage && usage.observedAt < latestUsage.observedAt) return;
    latestUsage = usage;
    sendFrame(usageFrame(usage));
  }

  function sendOrKeep(frame: Record<string, unknown>): void {
    if (!sendFrame(frame)) unsent.push(frame);
  }

  function inChatOrder(threadId: string | null, work: () => Promise<void>): void {
    const key = threadId ?? '';
    const next = (chats.get(key) ?? Promise.resolve())
      .then(work)
      .catch((err) => log.error('Nanodeck: inbound handling failed', { err }))
      .finally(() => {
        if (chats.get(key) === next) chats.delete(key);
      });
    chats.set(key, next);
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    const base = Math.min(maxBackoffMs, initialBackoffMs * 2 ** failures);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    failures++;
    log.info('Nanodeck: reconnecting', { host: bridgeHost, inMs: delay, attempt: failures });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (stopped) return;
    const socket = new WebSocket(opts.url, {
      headers: { Authorization: `Bearer ${opts.token}` },
      maxPayload: MAX_FRAME_BYTES,
      handshakeTimeout: 15_000,
    });
    ws = socket;
    let openedAt = 0;

    socket.on('open', () => {
      openedAt = Date.now();
      lastSeen = openedAt;
      log.info('Nanodeck: connected', { host: bridgeHost });
      // Capabilities last as long as the connection that declared them.
      if (opts.stopTurn) sendFrame({ type: 'hello', capabilities: ['cancel'] });
      for (const frame of unsent.splice(0)) sendOrKeep(frame);
      if (latestUsage) sendFrame(usageFrame(latestUsage));
      heartbeatTimer = setInterval(() => {
        if (Date.now() - lastSeen > heartbeatMs * 2.5) {
          log.warn('Nanodeck: link silent, dropping connection', { host: bridgeHost });
          socket.terminate();
          return;
        }
        sendFrame({ type: 'ping' });
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    });

    // Native ping/pong frames are answered by ws itself; they still prove liveness.
    socket.on('ping', () => (lastSeen = Date.now()));
    socket.on('pong', () => (lastSeen = Date.now()));

    socket.on('message', (data, isBinary) => {
      lastSeen = Date.now();
      if (isBinary) return; // protocol: binary frames are ignored
      inboundQueue = inboundQueue.then(() => handleFrame(data.toString('utf8'))).catch(() => undefined);
    });

    socket.on('unexpected-response', (_req, res) => {
      // 401 = bad token, 429 = too many failed attempts. `error` is not emitted for this event
      // when a listener exists, so close the socket ourselves to reach the reconnect path.
      log.warn('Nanodeck: bridge refused the connection', { host: bridgeHost, status: res.statusCode });
      res.resume();
      socket.terminate();
    });

    socket.on('error', (err) => {
      log.warn('Nanodeck: socket error', { host: bridgeHost, err: err.message });
    });

    socket.on('close', (code) => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (ws === socket) ws = null;
      if (openedAt) {
        log.info('Nanodeck: disconnected', { host: bridgeHost, code });
        if (Date.now() - openedAt >= stableMs) failures = 0;
      }
      scheduleReconnect();
    });
  }

  async function handleFrame(raw: string): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      frame = parsed as Record<string, unknown>;
    } catch {
      log.debug('Nanodeck: ignoring malformed frame');
      return;
    }

    const type = frame.type;
    switch (type) {
      case 'ping':
        sendFrame({ type: 'pong' });
        return;
      case 'pong':
        return;
      case 'ack': // bridge confirming one of our agent_messages or cards
        if (typeof frame.id === 'string') {
          unplaced.delete(frame.id);
          pendingCards.delete(frame.id);
        }
        return;
      case 'error':
        log.warn('Nanodeck: bridge reported an error', { code: frame.code, message: frame.message, id: frame.id });
        if (frame.code === 'unknown_session' && typeof frame.id === 'string') moveCard(frame.id);
        if (CARD_ERRORS.has(frame.code) && typeof frame.id === 'string') sendCardAsText(frame.id, frame);
        return;
      case 'cancel':
        handleCancel(frame);
        return;
      case 'user_message':
        await handleUserMessage(frame);
        return;
      case 'title_request':
        handleTitleRequest(frame);
        return;
      case 'telegram_notify':
        // Not awaited: a slow Telegram send must not hold up the chat frames behind it.
        void handleTelegramNotify(frame);
        return;
      case 'choice_response':
        await handleChoiceResponse(frame).catch((err) => log.error('Nanodeck: failed to handle a card click', { err }));
        return;
      default:
        if (typeof type === 'string' && PHASE3_TYPES.has(type)) {
          log.debug('Nanodeck: ignoring unsupported frame type (text only for now)', { type });
        } else {
          log.debug('Nanodeck: ignoring unknown frame type', { type: typeof type === 'string' ? type : typeof type });
        }
    }
  }

  /** The user message id an inbound id (suffixed with the agent group by the router) stands for. */
  function requestId(inReplyTo: string | null | undefined): string | undefined {
    // An agent-to-agent id names no user message.
    if (!inReplyTo || inReplyTo.startsWith('a2a-')) return undefined;
    const colon = inReplyTo.lastIndexOf(':');
    const id = colon === -1 ? inReplyTo : inReplyTo.slice(0, colon);
    return ID_RE.test(id) ? id : undefined;
  }

  /** Whether the turn answering `id` was stopped, so what it wrote must not go out. */
  const wasCancelled = async (id: string | undefined): Promise<boolean> =>
    id !== undefined && ((await cancels.get(id)) ?? false);

  async function stop(id: string, sessionId: string | null): Promise<boolean> {
    // Still waiting here: forward() and handleVoice() drop it when its turn comes.
    if (queued.has(id) && !handing.has(id)) return true;
    await handing.get(id);
    const mirrored = sessionId === MIRROR_SESSION_ID;
    let messageId: string | undefined = id;
    if (mirrored) {
      if (id.startsWith('tg-')) messageId = mirrorSources.get(id);
      else if (!id.startsWith('nd-')) messageId = `nd-${id}`;
    }
    // A Telegram line from before a restart: it cannot be told apart, so no promise.
    if (messageId === undefined || !opts.stopTurn) return false;
    return opts.stopTurn({
      channelType: mirrored ? 'telegram' : 'nanodeck',
      ...(!mirrored && { threadId: sessionId }),
      messageId,
      // Only a message handed over in this run can still be on its way into the session.
      waitMs: seen.has(id) ? cancelWaitMs : 0,
    });
  }

  function handleCancel(frame: Record<string, unknown>): void {
    const { id, sessionId } = frame;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      log.debug('Nanodeck: dropping invalid cancel');
      return;
    }
    const chat = typeof sessionId === 'string' && ID_RE.test(sessionId) ? sessionId : null;
    let outcome = cancels.get(id);
    if (!outcome) {
      outcome = stop(id, chat).catch((err) => {
        log.error('Nanodeck: cancel failed', { id, err });
        return false;
      });
      cancels.set(id, outcome);
      if (cancels.size > SEEN_IDS_MAX) cancels.delete(cancels.keys().next().value as string);
    }
    const result = outcome;
    void result.then((ok) => sendFrame({ type: 'cancel_result', ...(chat !== null && { sessionId: chat }), id, ok }));
    // Held in chat order: a message sent after the Stop reaches the host only once the old turn is gone.
    inChatOrder(chat, async () => void (await result));
  }

  /** Queued apart from the frame loop; never touches the host or the chat's session. */
  function handleTitleRequest(frame: Record<string, unknown>): void {
    const { id, text } = frame;
    if (typeof id !== 'string' || !ID_RE.test(id) || typeof text !== 'string' || !text.trim()) {
      log.debug('Nanodeck: dropping invalid title_request');
      return;
    }
    if (titling.has(id)) return;
    titling.add(id);
    const { signal } = abort;
    titleQueue = titleQueue.then(async () => {
      try {
        if (signal.aborted) return;
        const title = await generateTitle({
          bin: claudeBin,
          model: titleModel,
          oauthToken: opts.titleOauthToken,
          text,
          timeoutMs: titleTimeoutMs,
          signal,
        });
        if (title) sendOrKeep({ type: 'title', id, title });
        else log.warn('Nanodeck: chat title not generated', { id, error: 'empty reply' });
      } catch (err) {
        // Nothing is sent: the bridge falls back to its own title.
        log.warn('Nanodeck: chat title not generated', { id, error: err instanceof Error ? err.message : 'unknown' });
      } finally {
        titling.delete(id);
      }
    });
  }

  async function handleTelegramNotify(frame: Record<string, unknown>): Promise<void> {
    const { id, title, preview } = frame;
    if (
      typeof id !== 'string' ||
      !id ||
      id.length > MAX_NOTIFY_ID ||
      typeof title !== 'string' ||
      typeof preview !== 'string'
    ) {
      log.warn('Nanodeck: dropping invalid telegram_notify');
      return;
    }
    if (notified.has(id)) {
      sendOrKeep({ type: 'telegram_notify_ack', id });
      return;
    }
    if (notifying.has(id)) return;
    notifying.add(id);
    try {
      const notify = getTelegramNotifyHandler();
      if (!notify) throw new Error('Telegram mirror module not loaded');
      await notify({ id, title: title.slice(0, MAX_NOTIFY_TITLE), preview: preview.slice(0, MAX_NOTIFY_PREVIEW) });
      notified.add(id);
      if (notified.size > SEEN_IDS_MAX) notified.delete(notified.values().next().value as string);
      sendOrKeep({ type: 'telegram_notify_ack', id });
    } catch (err) {
      // No ack: the bridge retries.
      log.error('Nanodeck: telegram_notify not sent', { id, err });
    } finally {
      notifying.delete(id);
    }
  }

  async function handleChoiceResponse(frame: Record<string, unknown>): Promise<void> {
    const { id, value, sessionId } = frame;
    if (typeof id !== 'string' || !id || typeof value !== 'string') {
      log.debug('Nanodeck: dropping invalid choice_response');
      return;
    }
    rememberChat(sessionId);
    const sent = cards.get(id);
    const values = sent?.values ?? (await resolveQuestionRender(id))?.options.map((o) => o.value);
    // Only a button the card really has: a gateway approval reads any other value as a rejection.
    if (values && !values.includes(value)) {
      log.warn('Nanodeck: dropping choice_response with a value the card does not offer', { id });
      return;
    }
    if (!config) return;
    const threadId = typeof sessionId === 'string' && ID_RE.test(sessionId) ? sessionId : (sent?.threadId ?? null);
    const decided = config.onAction(id, value, SENDER_ID, {
      instance: 'nanodeck',
      platformId: PLATFORM_ID,
      threadId,
      messageId: sent?.messageId,
    });
    // Not awaited: a slow decision must not hold up the frames behind it.
    void Promise.resolve(decided)
      .then((outcome) => {
        const text = outcome ? CLICK_NOTES[outcome] : undefined;
        if (!text) return;
        sendOrKeep({
          type: 'agent_message',
          id: `n-${randomUUID()}`,
          timestamp: new Date().toISOString(),
          text,
          ...(threadId !== null && { sessionId: threadId }),
        });
      })
      .catch((err) => log.error('Nanodeck: failed to handle a card click', { err }));
  }

  /** Chats to offer a card or file that has none, best first; the mirror chat is the last resort. */
  async function fallbackChats(): Promise<string[]> {
    const stored = await getRecentThreadIds('nanodeck', PLATFORM_ID, FALLBACK_CHATS_MAX).catch((err) => {
      log.warn('Nanodeck: could not look up known chats', { err });
      return [];
    });
    const known = [...new Set([...[...recentChats].reverse(), ...stored])];
    return [
      ...known.filter((c) => ID_RE.test(c) && !FIXED_CHATS.has(c)).slice(0, FALLBACK_CHATS_MAX),
      MIRROR_SESSION_ID,
    ];
  }

  /** Frames that put a card in `chat`, in sending order. */
  function cardFrames(frame: Record<string, unknown>, chat: string): Record<string, unknown>[] {
    const request = { ...frame, sessionId: chat };
    if (chat !== MIRROR_SESSION_ID) return [request];
    // The bridge creates this chat on its first mirror_message; a choice_request alone would be refused.
    const notice = {
      type: 'mirror_message',
      id: `ap-${String(frame.id)}`,
      sessionId: chat,
      role: 'agent',
      text: 'Approval request with no chat of its own: see the card below.',
      ts: Date.now(),
    };
    return [notice, request];
  }

  /** The bridge has no such chat (deleted, typically): offer the card to the next one. */
  function moveCard(id: string): void {
    const pending = unplaced.get(id);
    if (!pending) return;
    recentChats.delete(pending.chat);
    const next = pending.rest.shift();
    if (next === undefined) {
      unplaced.delete(id);
      log.error('Nanodeck: no chat accepted the approval card', { id });
      return;
    }
    pending.chat = next;
    const sent = cards.get(id);
    if (sent) sent.threadId = next;
    for (const frame of cardFrames(pending.frame, next)) sendOrKeep(frame);
  }

  /** The bridge rejected a card: send its fallback text, once. */
  function sendCardAsText(id: string, error: Record<string, unknown>): void {
    const pending = pendingCards.get(id);
    if (!pending) return;
    pendingCards.delete(id);
    const { text, ...route } = pending;
    log.warn('Nanodeck: card rejected, sending its text instead', { id, code: error.code, reason: error.message });
    if (!text.trim()) return;
    // The rejected frame was not stored, so its id is still free.
    sendOrKeep({
      type: 'agent_message',
      id,
      timestamp: new Date().toISOString(),
      text,
      ...route,
    });
  }

  /**
   * Send a card as one agent_message. Returns false, having sent nothing, when
   * it does not fit in a frame.
   */
  function sendCard(
    id: string,
    session: { sessionId?: string; reply_to?: string },
    card: ProtocolCard,
    content: Record<string, unknown>,
  ): boolean {
    const own = typeof content.fallbackText === 'string' ? content.fallbackText : '';
    const fallback = own.trim() ? own : (cardText(content) ?? '');
    const head = { type: 'agent_message', id, timestamp: new Date().toISOString(), ...session, card };
    const frame = fitCardFrame(head, fallback);
    if (!frame) return false;
    if (!sendFrame(frame)) throw new Error('Nanodeck bridge connection lost while sending');
    pendingCards.set(id, { text: frame.fallbackText, ...session });
    if (pendingCards.size > SENT_CARDS_MAX) pendingCards.delete(pendingCards.keys().next().value as string);
    return true;
  }

  /** Send a card with buttons; returns the id the host knows this card message by. */
  async function sendChoice(
    threadId: string | null,
    card: ChoiceCard,
    deliveryId: string,
    replyTo: string | undefined,
  ): Promise<string> {
    const { questionId, ...body } = card;
    const frame = { type: 'choice_request', id: questionId, ...body, ...(replyTo && { reply_to: replyTo }) };
    let session = threadId !== null && ID_RE.test(threadId) ? threadId : null;
    let frames: Record<string, unknown>[];
    if (session === null && card.kind === 'approval') {
      const [chat, ...rest] = await fallbackChats();
      session = chat;
      frames = cardFrames(frame, chat);
      unplaced.set(questionId, { frame, chat, rest });
      if (unplaced.size > SENT_CARDS_MAX) unplaced.delete(unplaced.keys().next().value as string);
    } else {
      frames = [session === null ? frame : { ...frame, sessionId: session }];
    }
    if (!frames.every(sendFrame)) throw new Error('Nanodeck bridge connection lost while sending');
    const messageId = `c-${deliveryId}`;
    cards.delete(questionId);
    cards.set(questionId, { messageId, threadId: session, values: card.options.map((o) => o.value) });
    if (cards.size > SENT_CARDS_MAX) cards.delete(cards.keys().next().value as string);
    return messageId;
  }

  async function handleUserMessage(frame: Record<string, unknown>): Promise<void> {
    const { id, text, sessionId, kind } = frame;
    const isVoice = kind === 'voice';
    const files = !isVoice && Array.isArray(frame.attachments) && frame.attachments.length ? frame.attachments : null;
    // With files only, `text` just lists their names for adapters that ignore attachments.
    const body = !isVoice && !(files && frame.text_is_placeholder === true) && typeof text === 'string' ? text : '';
    if (typeof id !== 'string' || !ID_RE.test(id) || (!isVoice && !files && !body)) {
      log.debug('Nanodeck: dropping invalid user_message');
      return;
    }
    if (body.length > MAX_USER_TEXT) {
      log.warn('Nanodeck: dropping oversized user_message', { id, length: body.length });
      return;
    }
    if (seen.has(id)) {
      // Redelivery of something already handed to the host: just confirm again.
      sendFrame({ type: 'ack', id });
      return;
    }
    if (!config || queued.has(id)) return;

    const threadId = typeof sessionId === 'string' && ID_RE.test(sessionId) ? sessionId : null;
    if (sessionId !== undefined && sessionId !== null && threadId === null) {
      log.debug('Nanodeck: ignoring invalid sessionId', { id });
    }

    const ts = typeof frame.timestamp === 'string' && !Number.isNaN(Date.parse(frame.timestamp));
    const timestamp = ts ? (frame.timestamp as string) : new Date().toISOString();

    rememberChat(threadId);

    if (isVoice) {
      // Acked and remembered up front: redeliveries during transcription must not repeat it.
      remember(id);
      sendFrame({ type: 'ack', id });
      const { signal } = abort;
      queued.add(id);
      inChatOrder(threadId, () => handleVoice(id, threadId, timestamp, frame, signal).finally(() => queued.delete(id)));
      return;
    }

    const { signal } = abort;
    const forward = async () => {
      try {
        const content = files ? await withAttachments(body, files, signal) : { text: body };
        await handOver(id, threadId, timestamp, content);
      } catch (err) {
        // Not acked, not remembered: the bridge keeps it queued and resends on reconnect.
        log.error('Nanodeck: inbound message not delivered; leaving it un-acked', { id, err });
        return;
      }
      remember(id);
      sendFrame({ type: 'ack', id });
    };
    // Downloads and mirrored messages (which wait on Telegram) queue apart from the frame loop.
    if (!files && threadId !== MIRROR_SESSION_ID && !chats.has(threadId ?? '')) return forward();
    queued.add(id);
    inChatOrder(threadId, () => forward().finally(() => queued.delete(id)));
  }

  /** forwardToHost, unless the message was cancelled while it waited. */
  async function handOver(
    id: string,
    threadId: string | null,
    timestamp: string,
    content: Record<string, unknown>,
  ): Promise<void> {
    if (cancels.has(id)) return;
    const forwarding = forwardToHost(id, threadId, timestamp, content);
    handing.set(
      id,
      forwarding.catch(() => undefined),
    );
    try {
      await forwarding;
    } finally {
      handing.delete(id);
    }
  }

  async function withAttachments(text: string, refs: unknown[], signal: AbortSignal): Promise<Record<string, unknown>> {
    const { attachments, missing } = await downloadAttachments(refs, {
      wsUrl: opts.url,
      token: opts.token,
      timeoutMs: downloadTimeoutMs,
      signal,
    });
    const notes = missing.map((name) => `[attachment not available: ${name}]`);
    return {
      text: [text, ...notes].filter(Boolean).join('\n'),
      ...(attachments.length && { attachments }),
    };
  }

  async function forwardToHost(
    id: string,
    threadId: string | null,
    timestamp: string,
    content: Record<string, unknown>,
  ): Promise<void> {
    // Torn down while this waited its turn: throwing leaves a text message un-acked.
    if (!config) throw new Error('Nanodeck adapter is shut down');
    const mirror = threadId === MIRROR_SESSION_ID ? getMirrorInboundHandler() : null;
    if (mirror) {
      // Not a Nanodeck conversation: it continues the Telegram one.
      const { onInboundEvent } = config;
      await mirror({ id, timestamp, content: content as { text: string; attachments?: unknown[] } }, onInboundEvent);
      return;
    }
    await config.onInbound(PLATFORM_ID, threadId, {
      id,
      kind: 'chat',
      timestamp,
      content: { ...content, sender: SENDER_NAME, senderId: SENDER_ID },
      isGroup: false,
    });
  }

  async function handleVoice(
    id: string,
    threadId: string | null,
    timestamp: string,
    frame: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    let audio: Buffer | null = null;
    let fileName = '';
    const mime = voiceMime(frame.mime);
    let transcript: string | null = null;
    try {
      if (!mime) throw new VoiceError('unsupported audio type');
      fileName = voiceFileName(id, mime);
      audio = await downloadVoice({
        wsUrl: opts.url,
        token: opts.token,
        audioPath: frame.audio_path,
        timeoutMs: downloadTimeoutMs,
        signal,
      });
      transcript = (
        await transcribeVoice({
          script: transcribeScript,
          audio,
          fileName,
          timeoutMs: transcribeTimeoutMs,
          signal,
        })
      ).slice(0, MAX_USER_TEXT);
      sendOrKeep({ type: 'transcript', id, text: transcript });
    } catch (err) {
      const error = err instanceof VoiceError ? err.message : 'voice processing failed';
      log.warn('Nanodeck: voice message not transcribed', { id, error });
      sendOrKeep({ type: 'transcript_error', id, error });
    }
    if (signal.aborted) return;

    // The host writes `data` into the session inbox and shows the agent the saved path.
    const attachments = audio
      ? [
          {
            type: 'voice',
            isVoiceNote: true,
            name: fileName,
            mimeType: mime,
            size: audio.length,
            data: audio.toString('base64'),
          },
        ]
      : undefined;
    const text =
      transcript !== null
        ? `[voice: ${transcript}]`
        : audio
          ? '[voice: transcription failed, listen to the attached file]'
          : '[voice: the audio could not be retrieved]';
    await handOver(id, threadId, timestamp, { text, ...(attachments && { attachments }) });
  }

  function isConnected(): boolean {
    return ws !== null && ws.readyState === WebSocket.OPEN;
  }

  const uploadAccess = () => ({ wsUrl: opts.url, token: opts.token, timeoutMs: uploadTimeoutMs, signal: abort.signal });

  /**
   * The frames of one reply: its text split to the protocol cap, the uploaded
   * ids on the last part, and any ids over the per-message limit on extra ones.
   */
  function replyParts(text: string, ids: string[]): Array<{ text: string; attachments?: Array<{ id: string }> }> {
    const parts: Array<{ text: string; attachments?: Array<{ id: string }> }> = chunkText(text, MAX_AGENT_TEXT).map(
      (chunk) => ({ text: chunk }),
    );
    for (let i = 0; i < ids.length; i += MAX_ATTACHMENTS) {
      const attachments = ids.slice(i, i + MAX_ATTACHMENTS).map((id) => ({ id }));
      if (i === 0 && parts.length) parts[parts.length - 1].attachments = attachments;
      else parts.push({ text: '', attachments });
    }
    return parts;
  }

  async function mirrorNow(message: MirrorMessage): Promise<boolean> {
    const { id, role, text, ts, files, declaredFiles, replyTo, sourceId } = message;
    if (await wasCancelled(replyTo)) return true;
    if (!isConnected()) return false;
    if (sourceId !== undefined) {
      mirrorSources.set(id, sourceId);
      if (mirrorSources.size > SEEN_IDS_MAX) mirrorSources.delete(mirrorSources.keys().next().value as string);
    }
    const { ids, note } = await uploadAttachments(files ?? [], declaredFiles, [MIRROR_SESSION_ID], uploadAccess());
    return replyParts([text, note].filter(Boolean).join('\n\n'), ids).every((part, i) =>
      sendFrame({
        type: 'mirror_message',
        id: i === 0 ? id : `${id}-${i}`,
        sessionId: MIRROR_SESSION_ID,
        role,
        ts,
        ...(replyTo !== undefined && { reply_to: replyTo }),
        ...part,
      }),
    );
  }

  return {
    name: 'nanodeck',
    channelType: 'nanodeck',
    supportsThreads: true,
    defaults: NANODECK_DEFAULTS,

    async setup(setup: ChannelSetup): Promise<void> {
      config = setup;
      setSessionUsageSink(noteSessionUsage);
      stopped = false;
      failures = 0;
      abort = new AbortController();
      const sweep = () =>
        void sweepVoiceFiles(sessionsDir, retentionDays).catch((err) =>
          log.warn('Nanodeck: voice cleanup failed', { err }),
        );
      sweep();
      sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
      sweepTimer.unref?.();
      // Do not block host startup on the bridge being up; connect() retries on its own.
      connect();
    },

    async teardown(): Promise<void> {
      setSessionUsageSink(null);
      stopped = true;
      abort.abort();
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      const socket = ws;
      ws = null;
      if (socket) {
        await new Promise<void>((resolve) => {
          if (socket.readyState === WebSocket.CLOSED) return resolve();
          socket.once('close', () => resolve());
          if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
          else socket.close(1000, 'shutdown');
          setTimeout(() => {
            socket.terminate();
            resolve();
          }, 2000).unref?.();
        });
      }
      config = null;
    },

    isConnected,

    // Without this the host would take the user handle for the DM's address and
    // approval cards would go to a chat that does not exist.
    async openDM(userHandle: string): Promise<string> {
      if (`nanodeck:${userHandle}` !== SENDER_ID) throw new Error('Unknown Nanodeck user');
      return PLATFORM_ID;
    },

    sendMirror(message: MirrorMessage): Promise<boolean> {
      const sent = mirrorQueue.then(() => mirrorNow(message));
      mirrorQueue = sent.catch(() => undefined);
      return sent;
    },

    async deliver(platformId, threadId, message: OutboundMessage): Promise<string | undefined> {
      if (platformId !== PLATFORM_ID) return undefined;
      const replyTo = requestId(message.inReplyTo);
      if (await wasCancelled(replyTo)) {
        log.info('Nanodeck: not sending the output of a cancelled turn', { replyTo });
        return undefined;
      }
      const content = message.content as Record<string, unknown> | null;
      const card = content && typeof content === 'object' ? choiceCard(content) : null;
      // Same rule as the Chat SDK bridge: a request that needs its own presentation is never shown without it.
      if (card && content?.requirePresentation) throw new Error('Approval presentation adapter is unavailable');
      const text = card ? '' : extractText(message);
      const files = card ? [] : (message.files ?? []);
      const declared = !card && content && typeof content === 'object' ? content.files : undefined;
      const hasFiles = files.length > 0 || (Array.isArray(declared) && declared.length > 0);
      // A card with files goes as text, and the mirror chat takes text only.
      const converted =
        !card && !hasFiles && threadId !== MIRROR_SESSION_ID && content && typeof content === 'object'
          ? protocolCard(content)
          : null;
      // A card of dividers only has no text, but is still a card.
      if (!card && !(converted && 'card' in converted) && !hasFiles && (text === null || text.trim() === '')) {
        log.debug('Nanodeck: nothing to send', { kind: message.kind });
        return undefined;
      }
      if (!isConnected()) {
        // Throw so the host retries the delivery instead of marking it delivered.
        throw new Error('Nanodeck bridge not connected');
      }

      // Stable per delivery: a retried delivery reuses the ids and the bridge de-duplicates.
      const base = (message.deliveryId ?? randomUUID()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 54) || randomUUID();
      if (card) return sendChoice(threadId, card, base, replyTo);
      // Non-bridge thread ids (e.g. the host's `system:` namespace) are not chat ids.
      const sessionId = threadId !== null && ID_RE.test(threadId) ? threadId : null;
      // Scheduled tasks and other conversations name no chat: text may go without one, a file may not.
      const chats = sessionId !== null ? [sessionId] : files.length ? await fallbackChats() : [];
      const uploaded = await uploadAttachments(files, declared, chats, uploadAccess());
      const { ids, note } = uploaded;
      const chat = sessionId ?? uploaded.sessionId;
      const session = { ...(chat !== null && { sessionId: chat }), ...(replyTo && { reply_to: replyTo }) };
      if (converted && content) {
        if ('card' in converted && sendCard(`a-${base}`, session, converted.card, content)) return `a-${base}`;
        const reason = 'reason' in converted ? converted.reason : 'frame too large';
        log.info('Nanodeck: card sent as text', { id: `a-${base}`, reason });
      }
      const parts = replyParts([text?.trim() ? text : '', note].filter(Boolean).join('\n\n'), ids);
      let firstId: string | undefined;
      for (const [i, part] of parts.entries()) {
        const id = `a-${base}${i === 0 ? '' : `-${i}`}`;
        const ok = sendFrame({
          type: 'agent_message',
          id,
          timestamp: new Date().toISOString(),
          ...part,
          ...session,
        });
        if (!ok) throw new Error('Nanodeck bridge connection lost while sending');
        firstId ??= id;
      }
      return firstId;
    },
  };
}

registerChannelAdapter('nanodeck', {
  factory: () => {
    const cfg = resolveNanodeckConfig();
    return cfg ? createNanodeckAdapter({ ...cfg, ...resolveVoiceConfig(), ...resolveTitleConfig(), stopTurn }) : null;
  },
  defaults: NANODECK_DEFAULTS,
});
