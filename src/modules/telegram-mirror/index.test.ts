/**
 * Telegram mirror through the REAL router, delivery loop and Nanodeck adapter,
 * against a fake bridge (loopback `ws` server) and a fake Telegram adapter.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

import type { ChannelAdapter, ChannelSetup, InboundEvent, OutboundMessage } from '../../channels/adapter.js';
import {
  createChannelDeliveryAdapter,
  getChannelAdapterExact,
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import '../../channels/nanodeck.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { log } from '../../log.js';
import { sessionDir } from '../../session-manager.js';
import { routeInbound } from '../../router.js';
import './index.js';

const env = vi.hoisted(() => ({}) as Record<string, string>);
vi.mock('../../env.js', () => ({ envValue: (key: string) => env[key], readEnvFile: () => ({}) }));
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn(),
}));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: '/tmp/nanoclaw-test-telegram-mirror',
  GROUPS_DIR: '/tmp/nanoclaw-test-telegram-mirror/groups',
}));

const TEST_DIR = '/tmp/nanoclaw-test-telegram-mirror';
const CHAT = 'telegram:123';
const now = () => new Date().toISOString();

const telegramSent: Array<{ platformId: string; text: string }> = [];
/** Runs before the fake Telegram accepts a message: throw to fail the send, or return a promise to stall it. */
let beforeSend: () => void | Promise<void> = () => {};
registerChannelAdapter('telegram', {
  factory: (): ChannelAdapter => ({
    name: 'telegram',
    channelType: 'telegram',
    supportsThreads: false,
    async setup() {},
    async teardown() {},
    isConnected: () => true,
    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage) {
      await beforeSend();
      telegramSent.push({ platformId, text: (message.content as { text: string }).text });
      return 'tg-1';
    },
  }),
});

let wss: WebSocketServer;
/** The bridge's adapter port: the WebSocket plus the attachment routes. */
let server: Server;
let uploads: string[];
let socket: ServerSocket | null;
let frames: Array<Record<string, unknown>>;
let routed: Promise<void>[];

const mirrored = () => frames.filter((f) => f.type === 'mirror_message');

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};
/** Mirroring is fire-and-forget: give a frame that should not exist time to show up. */
const settle = () => new Promise((r) => setTimeout(r, 100));

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  telegramSent.length = 0;
  beforeSend = () => {};
  frames = [];
  routed = [];
  socket = null;
  uploads = [];
  server = createServer((req, res) => {
    if (req.method === 'GET') return void res.writeHead(200).end('img');
    uploads.push(req.url!);
    req.resume().on('end', () => res.writeHead(201).end('{"id":"att-1"}'));
  });
  wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  wss.on('connection', (sock) => {
    socket = sock;
    sock.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
  env.NANODECK_ADAPTER_URL = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/adapter`;
  env.NANODECK_ADAPTER_TOKEN = 't';

  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Nano', folder: 'nano', agent_provider: null, created_at: now() });
  // A DM of the mirrored kind, plus a group that must stay private.
  for (const [id, platformId, isGroup] of [
    ['mg-dm', CHAT, 0],
    ['mg-group', 'telegram:-100', 1],
  ] as const) {
    await createMessagingGroup({
      id,
      channel_type: 'telegram',
      platform_id: platformId,
      instance: 'telegram',
      name: id,
      is_group: isGroup,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroupAgent({
      id: `mga-${id}`,
      messaging_group_id: id,
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '^(?!zitto)',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  }

  await initChannelAdapters((): ChannelSetup => ({
    onInbound: () => {},
    onInboundEvent: (event: InboundEvent) => {
      routed.push(routeInbound(event));
    },
    onMetadata: () => {},
    onAction: () => {},
  }));
  setDeliveryAdapter(createChannelDeliveryAdapter());
  await until(() => socket !== null && getChannelAdapterExact('nanodeck')!.isConnected());
});

afterEach(async () => {
  await teardownChannelAdapters();
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

async function fromTelegram(id: string, text: string, platformId = CHAT): Promise<void> {
  await routeInbound({
    channelType: 'telegram',
    platformId,
    threadId: null,
    message: {
      id,
      kind: 'chat-sdk',
      content: JSON.stringify({ text, senderId: CHAT }),
      timestamp: '2026-12-23T10:00:00.000Z',
      isMention: true,
    },
  });
}

async function session() {
  const sessions = await getSessionsByAgentGroup('ag-1');
  expect(sessions).toHaveLength(1);
  return sessions[0];
}

async function inboundRows() {
  const s = await session();
  const db = new Database(inboundDbPath('ag-1', s.id), { readonly: true });
  const rows = db.prepare('SELECT * FROM messages_in ORDER BY seq').all() as Array<Record<string, string>>;
  db.close();
  return rows;
}

async function agentReplies(id: string, content: object, platformId = CHAT): Promise<void> {
  const s = await session();
  const db = new Database(outboundDbPath('ag-1', s.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', ?, 'telegram', ?)`,
  ).run(id, platformId, JSON.stringify(content));
  db.close();
  await deliverSessionMessages(s);
}

describe('telegram mirror: Telegram → Nanodeck', () => {
  it('mirrors an inbound message as role user without changing its routing', async () => {
    await fromTelegram('123:1', 'ciao');
    await until(() => mirrored().length === 1);
    expect(mirrored()[0]).toEqual({
      type: 'mirror_message',
      id: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
      sessionId: 'telegram-mirror',
      role: 'user',
      text: 'ciao',
      ts: Date.parse('2026-12-23T10:00:00.000Z'),
    });
    expect(await inboundRows()).toHaveLength(1);
  });

  it('skips dropped messages and chats other than the private DM', async () => {
    await fromTelegram('123:2', 'zitto');
    await fromTelegram('-100:1', 'in gruppo', 'telegram:-100');
    await settle();
    expect(mirrored()).toEqual([]);
  });

  it('mirrors a repeated message id once', async () => {
    await fromTelegram('123:7', 'una volta');
    await until(() => mirrored().length === 1);
    await fromTelegram('123:7', 'una volta').catch(() => undefined);
    await settle();
    expect(mirrored()).toHaveLength(1);
  });

  it('does not mirror back a message carrying the nd- prefix', async () => {
    await fromTelegram('nd-abc', 'da nanodeck');
    await settle();
    expect(mirrored()).toEqual([]);
    expect(await inboundRows()).toHaveLength(1);
  });

  it('mirrors a delivered agent reply as role agent, but not reactions', async () => {
    await fromTelegram('nd-seed', 'seed');
    await agentReplies('out-1', { text: 'risposta' });
    await agentReplies('out-2', { operation: 'reaction', messageId: '1', emoji: 'ok' });
    await until(() => mirrored().length === 1);
    await settle();
    expect(mirrored()).toHaveLength(1);
    expect(mirrored()[0]).toMatchObject({ role: 'agent', text: 'risposta', sessionId: 'telegram-mirror' });
  });

  it('uploads the files of an agent reply and references them in the mirror', async () => {
    await fromTelegram('nd-seed', 'seed');
    const outbox = `${sessionDir('ag-1', (await session()).id)}/outbox/out-f`;
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(`${outbox}/a.png`, 'png');
    await agentReplies('out-f', { text: '', files: ['a.png'] });
    await until(() => mirrored().length === 1);
    expect(uploads).toEqual(['/attachments?sessionId=telegram-mirror']);
    expect(mirrored()[0]).toMatchObject({ role: 'agent', text: '', attachments: [{ id: 'att-1' }] });
  });

  it('sets reply_to to the id Nanodeck knows the answered message by', async () => {
    await fromTelegram('123:9', 'domanda');
    await until(() => mirrored().length === 1);
    const s = await session();
    for (const [id, source] of [
      ['out-tg', '123:9'],
      ['out-web', 'nd-web1'],
      ['out-a2a', 'a2a-1798-abc123'],
    ]) {
      const db = new Database(outboundDbPath('ag-1', s.id));
      db.prepare(
        `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'chat', ?, 'telegram', ?)`,
      ).run(id, source.startsWith('a2a-') ? source : `${source}:ag-1`, CHAT, JSON.stringify({ text: id }));
      db.close();
    }
    await deliverSessionMessages(s);
    await until(() => mirrored().length === 4);
    const replies = Object.fromEntries(mirrored().map((f) => [f.text, f.reply_to]));
    expect(replies['out-tg']).toBe(mirrored()[0]!.id);
    expect(replies['out-web']).toBe('web1');
    expect(replies['out-a2a']).toBeUndefined();
  });

  it('does not mirror a reply sent to another chat', async () => {
    await fromTelegram('nd-seed', 'seed');
    await agentReplies('out-1', { text: 'al gruppo' }, 'telegram:-100');
    await settle();
    expect(telegramSent).toHaveLength(1);
    expect(mirrored()).toEqual([]);
  });
});

describe('telegram mirror: Nanodeck → Telegram', () => {
  const type = (id: string) =>
    socket!.send(
      JSON.stringify({ type: 'user_message', id, timestamp: now(), text: 'dal web', sessionId: 'telegram-mirror' }),
    );

  it('copies to the chat, routes as Telegram inbound, acks once and does not loop', async () => {
    type('m1');
    await until(() => frames.some((f) => f.type === 'ack'));
    await Promise.all(routed);

    expect(telegramSent).toEqual([{ platformId: CHAT, text: '[Nanodeck] dal web' }]);
    const [row] = await inboundRows();
    expect(row).toMatchObject({ id: 'nd-m1:ag-1', channel_type: 'telegram', platform_id: CHAT, thread_id: null });
    expect(JSON.parse(row.content)).toMatchObject({ text: 'dal web', senderId: CHAT });

    // Redelivery by the bridge: acked again, nothing repeated.
    type('m1');
    await until(() => frames.filter((f) => f.type === 'ack').length === 2);
    await settle();
    expect(telegramSent).toHaveLength(1);
    expect(mirrored()).toEqual([]);

    // The agent answers on Telegram and that answer comes back to Nanodeck.
    await agentReplies('out-1', { text: 'eccomi' });
    await until(() => mirrored().length === 1);
    expect(mirrored()[0]).toMatchObject({ role: 'agent', text: 'eccomi' });
  });
});

describe('telegram mirror: attachments from Nanodeck', () => {
  it('saves the file in the session inbox before the agent reads the message', async () => {
    socket!.send(
      JSON.stringify({
        type: 'user_message',
        id: 'f1',
        timestamp: now(),
        sessionId: 'telegram-mirror',
        text: '📎 foto.png',
        text_is_placeholder: true,
        attachments: [{ id: 'a1', name: 'foto.png', mime: 'image/png', size: 3, path: '/attachments/a1' }],
      }),
    );
    await until(() => frames.some((f) => f.type === 'ack'));
    await Promise.all(routed);

    expect(telegramSent).toEqual([{ platformId: CHAT, text: '[Nanodeck] 📎 foto.png' }]);
    const content = JSON.parse((await inboundRows())[0].content);
    expect(content.text).toBe('');
    expect(content.attachments[0]).not.toHaveProperty('data');
    const saved = `${sessionDir('ag-1', (await session()).id)}/${content.attachments[0].localPath}`;
    expect(fs.readFileSync(saved, 'utf8')).toBe('img');
  });
});

describe('telegram notify: Nanodeck → Telegram', () => {
  const notify = (id: string, extra: object = {}) =>
    socket!.send(
      JSON.stringify({
        type: 'telegram_notify',
        id,
        chatId: 'c1',
        title: 'Spesa',
        preview: 'Ho finito la lista',
        ts: Date.now(),
        ...extra,
      }),
    );
  const acks = () => frames.filter((f) => f.type === 'telegram_notify_ack');

  it('sends title and preview to the private chat, then acks with the same id', async () => {
    notify('n:1');
    await until(() => acks().length === 1);
    expect(telegramSent).toEqual([{ platformId: CHAT, text: '[Nanodeck] Spesa\nHo finito la lista' }]);
    expect(acks()[0]).toEqual({ type: 'telegram_notify_ack', id: 'n:1' });
    await settle();
    // A notification is not conversation: nothing is routed to the agent or mirrored back.
    expect(await getSessionsByAgentGroup('ag-1')).toEqual([]);
    expect(mirrored()).toEqual([]);
  });

  it('acks a repeated id again without a second message', async () => {
    notify('n2');
    await until(() => acks().length === 1);
    notify('n2');
    await until(() => acks().length === 2);
    expect(telegramSent).toHaveLength(1);
  });

  it('does not ack a failed send, logs it, and sends on the retry', async () => {
    const error = vi.spyOn(log, 'error');
    beforeSend = () => {
      throw new Error('telegram down');
    };
    notify('n3');
    await until(() => error.mock.calls.length === 1);
    await settle();
    expect(acks()).toEqual([]);
    expect(error.mock.calls[0]).toEqual(['Nanodeck: telegram_notify not sent', expect.objectContaining({ id: 'n3' })]);

    beforeSend = () => {};
    notify('n3');
    await until(() => acks().length === 1);
    expect(telegramSent).toHaveLength(1);
    error.mockRestore();
  });

  it('does not hold up other frames while Telegram is slow, and sends once', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((r) => (release = r));
    beforeSend = () => stalled;
    notify('n4');
    notify('n4');
    socket!.send(JSON.stringify({ type: 'ping' }));
    await until(() => frames.some((f) => f.type === 'pong'));
    expect(acks()).toEqual([]);
    release();
    await until(() => acks().length === 1);
    await settle();
    expect(telegramSent).toHaveLength(1);
    expect(acks()).toHaveLength(1);
  });

  it('ignores an invalid frame', async () => {
    notify('');
    notify('n5', { title: 7 });
    await settle();
    expect(telegramSent).toEqual([]);
    expect(acks()).toEqual([]);
  });
});
