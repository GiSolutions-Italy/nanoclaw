/**
 * Nanodeck channel against a fake bridge (a real `ws` server on a loopback port).
 *
 * Kill conditions: drop the Authorization header and the Bearer case goes red;
 * remove the `seen` check in handleUserMessage and the dedup case goes red
 * (the host would see the redelivered message twice); ack before onInbound
 * resolves and the "host rejects" case goes red; remove scheduleReconnect from
 * the close handler and the reconnect case goes red; pass null instead of the
 * sessionId to onInbound, or drop it from the agent_message, and the session
 * cases go red; remove `sessionMode: 'per-thread'` from the defaults and the
 * routing case collapses both chats into one session.
 */
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import { log } from '../log.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import { getChannelAdapterExact, initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';
import { createNanodeckAdapter, PLATFORM_ID } from './nanodeck.js';

const TOKEN = 'test-token-s3cret';

interface FakeBridge {
  wss: WebSocketServer;
  url: string;
  /** Authorization header of every accepted upgrade, in order. */
  auth: Array<string | undefined>;
  /** Frames received from the adapter, parsed. */
  frames: Array<Record<string, unknown>>;
  sockets: ServerSocket[];
  send(frame: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startBridge(port = 0): Promise<FakeBridge> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const bridge: FakeBridge = {
    wss,
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`,
    auth: [],
    frames: [],
    sockets: [],
    send: (frame) => bridge.sockets.at(-1)!.send(JSON.stringify(frame)),
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
  wss.on('connection', (sock, req) => {
    bridge.auth.push(req.headers.authorization);
    bridge.sockets.push(sock);
    sock.on('message', (d) => bridge.frames.push(JSON.parse(d.toString())));
  });
  return bridge;
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

type Inbound = Array<{ platformId: string; threadId: string | null; msg: InboundMessage }>;

function setupFor(inbound: Inbound, onInbound?: () => void): ChannelSetup {
  return {
    onInbound(platformId, threadId, msg) {
      onInbound?.();
      inbound.push({ platformId, threadId, msg });
    },
    onInboundEvent() {},
    onMetadata() {},
    onAction() {},
  };
}

let bridge: FakeBridge;
let adapter: ReturnType<typeof createNanodeckAdapter>;
let inbound: Inbound;

beforeEach(async () => {
  bridge = await startBridge();
  inbound = [];
});

afterEach(async () => {
  await adapter?.teardown();
  await bridge.close();
  vi.restoreAllMocks();
  delete process.env.NANODECK_ADAPTER_URL;
  delete process.env.NANODECK_ADAPTER_TOKEN;
});

const fast = { initialBackoffMs: 20, maxBackoffMs: 80, stableMs: 10_000, heartbeatMs: 5000 };

describe('nanodeck channel: connection', () => {
  it('connects with the Bearer token and reports connected', async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
    expect(bridge.auth).toEqual([`Bearer ${TOKEN}`]);
  });

  it('never writes the token to the log', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((l) => vi.spyOn(log, l));
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
    bridge.sockets[0].terminate();
    await until(() => bridge.sockets.length === 2);
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain(TOKEN);
  });

  it('answers a JSON ping with a pong', async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
    bridge.send({ type: 'ping' });
    await until(() => bridge.frames.some((f) => f.type === 'pong'));
  });

  it('sends its own JSON ping on the heartbeat interval', async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast, heartbeatMs: 30 });
    await adapter.setup(setupFor(inbound));
    await until(() => bridge.frames.some((f) => f.type === 'ping'));
  });

  it('reconnects with backoff after the bridge drops the link, and again after it comes back from down', async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());

    bridge.sockets[0].terminate();
    await until(() => bridge.sockets.length === 2 && adapter.isConnected());
    expect(bridge.auth).toHaveLength(2);

    // Bridge fully down, then back on the same port: the adapter keeps retrying.
    const port = (bridge.wss.address() as AddressInfo).port;
    await bridge.close();
    await until(() => !adapter.isConnected());
    const revived = await startBridge(port);
    const old = bridge;
    bridge = revived;
    await until(() => adapter.isConnected());
    expect(revived.auth).toEqual([`Bearer ${TOKEN}`]);
    void old;
  });

  it('keeps retrying when the bridge answers 401 and does not throw', async () => {
    await bridge.close();
    const refusals: number[] = [];
    const { createServer } = await import('http');
    const http = createServer((_req, res) => {
      refusals.push(401);
      res.writeHead(401).end();
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/adapter`;
    bridge = await startBridge();
    adapter = createNanodeckAdapter({ url, token: 'wrong', ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => refusals.length >= 3);
    expect(adapter.isConnected()).toBe(false);
    await new Promise<void>((r) => http.close(() => r()));
  });

  it('teardown stops reconnecting', async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(bridge.sockets).toHaveLength(1);
  });
});

describe('nanodeck channel: inbound', () => {
  beforeEach(async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
  });

  it('forwards a user_message to the single private chat and acks it', async () => {
    bridge.send({ type: 'user_message', id: 'u1', timestamp: '2026-01-31T10:15:00.000Z', text: 'Ciao Nano' });
    await until(() => bridge.frames.some((f) => f.type === 'ack'));
    expect(inbound).toHaveLength(1);
    expect(inbound[0].platformId).toBe(PLATFORM_ID);
    expect(inbound[0].msg).toMatchObject({
      id: 'u1',
      kind: 'chat',
      timestamp: '2026-01-31T10:15:00.000Z',
      isGroup: false,
      content: { text: 'Ciao Nano', sender: 'Gianluca', senderId: 'nanodeck:gianluca' },
    });
    expect(bridge.frames).toContainEqual({ type: 'ack', id: 'u1' });
  });

  it('uses sessionId as the threadId, one per Nanodeck chat', async () => {
    bridge.send({ type: 'user_message', id: 's1', text: 'a', sessionId: 'chat-a' });
    bridge.send({ type: 'user_message', id: 's2', text: 'b', sessionId: 'chat-b' });
    await until(() => inbound.length === 2);
    expect(inbound.map((i) => i.threadId)).toEqual(['chat-a', 'chat-b']);
    expect(inbound.map((i) => i.platformId)).toEqual([PLATFORM_ID, PLATFORM_ID]);
  });

  it('keeps a null threadId when sessionId is absent or unusable', async () => {
    bridge.send({ type: 'user_message', id: 'n1', text: 'a' });
    bridge.send({ type: 'user_message', id: 'n2', text: 'b', sessionId: 'system:tasks:x' });
    bridge.send({ type: 'user_message', id: 'n3', text: 'c', sessionId: 7 });
    await until(() => inbound.length === 3);
    expect(inbound.map((i) => i.threadId)).toEqual([null, null, null]);
  });

  it('dedups redelivered user_messages by id but acks every time', async () => {
    const frame = { type: 'user_message', id: 'dup1', timestamp: '2026-01-31T10:15:00.000Z', text: 'una volta sola' };
    bridge.send(frame);
    bridge.send(frame);
    bridge.send({ ...frame, id: 'dup2', text: 'altro' });
    await until(() => bridge.frames.filter((f) => f.type === 'ack').length === 3);
    expect(inbound.map((i) => i.msg.id)).toEqual(['dup1', 'dup2']);
  });

  it('dedups across a reconnect (bridge resends un-acked messages)', async () => {
    bridge.send({ type: 'user_message', id: 'r1', text: 'ciao' });
    await until(() => bridge.frames.some((f) => f.type === 'ack'));
    bridge.sockets[0].terminate();
    await until(() => bridge.sockets.length === 2 && adapter.isConnected());
    bridge.send({ type: 'user_message', id: 'r1', text: 'ciao' });
    await until(() => bridge.frames.filter((f) => f.type === 'ack').length === 2);
    expect(inbound).toHaveLength(1);
  });

  it('does not ack when the host rejects the message, so the bridge redelivers it', async () => {
    await adapter.teardown();
    let fail = true;
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(
      setupFor(inbound, () => {
        if (fail) throw new Error('host down');
      }),
    );
    await until(() => bridge.sockets.length === 2 && adapter.isConnected());
    vi.spyOn(log, 'error').mockImplementation(() => {});
    bridge.send({ type: 'user_message', id: 'f1', text: 'riprova' });
    await new Promise((r) => setTimeout(r, 100));
    expect(bridge.frames.filter((f) => f.type === 'ack')).toHaveLength(0);
    fail = false;
    bridge.send({ type: 'user_message', id: 'f1', text: 'riprova' });
    await until(() => bridge.frames.some((f) => f.type === 'ack' && f.id === 'f1'));
    expect(inbound).toHaveLength(1);
  });

  it('ignores phase-3 frames, malformed frames, and invalid ids without crashing', async () => {
    const debug = vi.spyOn(log, 'debug');
    for (const type of ['attachment', 'choice', 'card', 'voice']) bridge.send({ type, id: 'x1' });
    bridge.sockets[0].send('not json');
    bridge.sockets[0].send(Buffer.from([1, 2, 3]));
    bridge.send({ type: 'user_message', id: 'bad id!', text: 'x' });
    bridge.send({ type: 'user_message', id: 'ok1', text: '' });
    bridge.send({ type: 'error', code: 'unsupported_type', message: 'boh' });
    bridge.send({ type: 'user_message', id: 'last', text: 'ancora vivo' });
    await until(() => bridge.frames.some((f) => f.type === 'ack' && f.id === 'last'));
    expect(inbound.map((i) => i.msg.id)).toEqual(['last']);
    expect(debug.mock.calls.filter((c) => String(c[0]).includes('unsupported frame type'))).toHaveLength(4);
    expect(adapter.isConnected()).toBe(true);
  });
});

describe('nanodeck channel: outbound', () => {
  beforeEach(async () => {
    adapter = createNanodeckAdapter({ url: bridge.url, token: TOKEN, ...fast });
    await adapter.setup(setupFor(inbound));
    await until(() => adapter.isConnected());
  });

  it('delivers agent text as an agent_message', async () => {
    const id = await adapter.deliver(PLATFORM_ID, null, {
      kind: 'chat',
      content: { text: 'Ciao! **Eccomi.**' },
      deliveryId: 'sess1:out7',
    });
    await until(() => bridge.frames.some((f) => f.type === 'agent_message'));
    const msg = bridge.frames.find((f) => f.type === 'agent_message')!;
    expect(msg).toMatchObject({ type: 'agent_message', id: 'a-sess1out7', text: 'Ciao! **Eccomi.**' });
    expect(msg.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(Number.isNaN(Date.parse(msg.timestamp as string))).toBe(false);
    expect(id).toBe('a-sess1out7');
  });

  it('sends the delivery threadId back as sessionId on every chunk', async () => {
    await adapter.deliver(PLATFORM_ID, 'chat-a', {
      kind: 'chat',
      content: { text: 'a'.repeat(40_000) },
      deliveryId: 'threaded',
    });
    await until(() => bridge.frames.filter((f) => f.type === 'agent_message').length === 2);
    expect(bridge.frames.filter((f) => f.type === 'agent_message').map((f) => f.sessionId)).toEqual([
      'chat-a',
      'chat-a',
    ]);
  });

  it('omits sessionId when there is no chat thread', async () => {
    await adapter.deliver(PLATFORM_ID, null, { kind: 'chat', content: { text: 'a' }, deliveryId: 'n' });
    await adapter.deliver(PLATFORM_ID, 'system:tasks:x', { kind: 'chat', content: { text: 'b' }, deliveryId: 's' });
    await until(() => bridge.frames.filter((f) => f.type === 'agent_message').length === 2);
    for (const frame of bridge.frames) expect(frame).not.toHaveProperty('sessionId');
  });

  it('splits text over the 32000-character protocol limit', async () => {
    await adapter.deliver(PLATFORM_ID, null, {
      kind: 'chat',
      content: { text: 'a'.repeat(70_000) },
      deliveryId: 'big',
    });
    await until(() => bridge.frames.filter((f) => f.type === 'agent_message').length === 3);
    const sent = bridge.frames.filter((f) => f.type === 'agent_message');
    expect(sent.every((f) => (f.text as string).length <= 32000)).toBe(true);
    expect(sent.map((f) => f.id)).toEqual(['a-big', 'a-big-1', 'a-big-2']);
    expect(sent.map((f) => (f.text as string).length).reduce((a, b) => a + b, 0)).toBe(70_000);
  });

  it('silently skips non-text content and other chats', async () => {
    expect(
      await adapter.deliver(PLATFORM_ID, null, { kind: 'chat', content: { card: { title: 'x' } } }),
    ).toBeUndefined();
    expect(await adapter.deliver('other', null, { kind: 'chat', content: { text: 'hi' } })).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.frames.filter((f) => f.type === 'agent_message')).toHaveLength(0);
  });

  it('throws while disconnected so the host retries instead of dropping the reply', async () => {
    await adapter.teardown();
    await expect(adapter.deliver(PLATFORM_ID, null, { kind: 'chat', content: { text: 'hi' } })).rejects.toThrow(
      /not connected/,
    );
  });
});

describe('nanodeck channel: registration', () => {
  it('stays disabled, without errors, when the env vars are missing', async () => {
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    await initChannelAdapters(() => setupFor(inbound));
    expect(getChannelAdapterExact('nanodeck')).toBeUndefined();
    // Only the registry's generic "credentials missing" notice, same as every other channel.
    expect(warn.mock.calls.map((c) => c[0])).toEqual(['Channel credentials missing, skipping']);
    expect(error).not.toHaveBeenCalled();
    await teardownChannelAdapters();
  });

  it('stays disabled when only one variable is set', async () => {
    process.env.NANODECK_ADAPTER_URL = bridge.url;
    await initChannelAdapters(() => setupFor(inbound));
    expect(getChannelAdapterExact('nanodeck')).toBeUndefined();
    await teardownChannelAdapters();
  });

  it('stays disabled (warning, no token echo) when the URL is not ws(s)://', async () => {
    process.env.NANODECK_ADAPTER_URL = 'http://example.invalid/ws';
    process.env.NANODECK_ADAPTER_TOKEN = TOKEN;
    const warn = vi.spyOn(log, 'warn');
    await initChannelAdapters(() => setupFor(inbound));
    expect(getChannelAdapterExact('nanodeck')).toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    await teardownChannelAdapters();
  });

  it('registers and connects through the host registry when both are set', async () => {
    process.env.NANODECK_ADAPTER_URL = bridge.url;
    process.env.NANODECK_ADAPTER_TOKEN = TOKEN;
    await initChannelAdapters(() => setupFor(inbound));
    const a = getChannelAdapterExact('nanodeck');
    expect(a?.channelType).toBe('nanodeck');
    await until(() => a!.isConnected());
    expect(bridge.auth).toEqual([`Bearer ${TOKEN}`]);
    await teardownChannelAdapters();
    adapter = undefined as never;
  });
});
