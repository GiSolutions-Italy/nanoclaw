/**
 * Stop button: `hello`, `cancel` / `cancel_result` and `reply_to` against a fake
 * bridge, and stopTurn against a real central DB and session mailbox.
 */
import fs from 'fs';
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

const running = new Set<string>();
const killed: string[] = [];
vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));
vi.mock('../container-runner.js', () => ({
  isContainerRunning: (id: string) => running.has(id),
  killContainer: (id: string, _reason: string, onExit?: () => void) => {
    killed.push(id);
    running.delete(id);
    onExit?.();
  },
}));
vi.mock('../config.js', async () => ({
  ...(await vi.importActual('../config.js')),
  DATA_DIR: '/tmp/nanoclaw-test-nanodeck-cancel',
}));

import { createAgentGroup, createMessagingGroup, initTestDb, closeDb, runMigrations } from '../db/index.js';
import { createPendingQuestion, getPendingQuestion } from '../db/sessions.js';
import { resolveSession, withExistingMailboxSession, writeSessionMessage } from '../session-manager.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import { stopTurn, type StopRequest } from './nanodeck-cancel.js';
import { createNanodeckAdapter, PLATFORM_ID, type NanodeckAdapter, type NanodeckOptions } from './nanodeck.js';

type Frame = Record<string, unknown>;

describe('nanodeck cancel protocol', () => {
  let wss: WebSocketServer;
  let frames: Frame[];
  let socket: ServerSocket;
  let adapter: NanodeckAdapter;
  let inbound: InboundMessage[];
  let stops: StopRequest[];
  let stopResult: boolean;

  const send = (frame: Frame) => socket.send(JSON.stringify(frame));
  const frame = (type: string) => vi.waitFor(() => expect(frames.find((f) => f.type === type)).toBeDefined());
  const of = (type: string) => frames.filter((f) => f.type === type);

  async function start(options: Partial<NanodeckOptions> = {}) {
    adapter = createNanodeckAdapter({
      url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`,
      token: 't',
      initialBackoffMs: 10,
      voiceRetentionDays: 0,
      stopTurn: async (request) => {
        stops.push(request);
        return stopResult;
      },
      ...options,
    });
    await adapter.setup({
      onInbound: (_p: string, _t: string | null, message: InboundMessage) => void inbound.push(message),
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    } as ChannelSetup);
    await vi.waitFor(() => expect(adapter.isConnected() && socket).toBeTruthy());
  }

  const say = async (id: string, sessionId = 'chat1') => {
    send({ type: 'user_message', id, sessionId, text: 'hi', timestamp: new Date().toISOString() });
    await vi.waitFor(() => expect(of('ack').map((f) => f.id)).toContain(id));
  };
  const reply = (inReplyTo: string, content: unknown = { text: 'answer' }) =>
    adapter.deliver(PLATFORM_ID, 'chat1', { kind: 'chat', content, deliveryId: 'd1', inReplyTo });

  beforeEach(async () => {
    frames = [];
    inbound = [];
    stops = [];
    stopResult = true;
    socket = undefined as unknown as ServerSocket;
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    wss.on('connection', (s) => {
      socket = s;
      s.on('message', (d) => frames.push(JSON.parse(d.toString())));
    });
  });

  afterEach(async () => {
    await adapter.teardown();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  });

  it.each([
    ['m1:ag-1', 'm1'],
    ['m1', 'm1'],
    ['a2a-1798-abc123', undefined],
  ])('turns in_reply_to %s into reply_to %s', async (inReplyTo, expected) => {
    await start();
    await reply(inReplyTo);
    await frame('agent_message');
    expect(of('agent_message')[0]!.reply_to).toBe(expected);
  });

  it('declares the capability first on every connection', async () => {
    await start();
    await frame('hello');
    expect(frames[0]).toEqual({ type: 'hello', capabilities: ['cancel'] });
    socket.terminate();
    await vi.waitFor(() => expect(of('hello')).toHaveLength(2));
  });

  it('declares nothing when it cannot stop the agent', async () => {
    await start({ stopTurn: undefined });
    await say('m0');
    expect(of('hello')).toHaveLength(0);
  });

  it('stops the turn once and answers every cancel', async () => {
    await start();
    await say('m1');
    send({ type: 'cancel', sessionId: 'chat1', id: 'm1' });
    send({ type: 'cancel', sessionId: 'chat1', id: 'm1' });
    await vi.waitFor(() => expect(of('cancel_result')).toHaveLength(2));
    expect(of('cancel_result')[0]).toEqual({ type: 'cancel_result', sessionId: 'chat1', id: 'm1', ok: true });
    expect(stops).toEqual([{ channelType: 'nanodeck', threadId: 'chat1', messageId: 'm1', waitMs: 10_000 }]);
  });

  it('answers ok:false when the stop fails or throws', async () => {
    await start({
      stopTurn: async () => {
        throw new Error('boom');
      },
    });
    send({ type: 'cancel', sessionId: 'chat1', id: 'm1' });
    await frame('cancel_result');
    expect(of('cancel_result')[0]!.ok).toBe(false);
  });

  it('sets reply_to on messages, cards and questions', async () => {
    await start();
    await reply('m1:ag-1');
    await reply('m1:ag-1', { type: 'card', card: { title: 'T' }, fallbackText: 'T' });
    await reply('m1:ag-1', { type: 'ask_question', questionId: 'q1', title: 'T', options: ['a'], fromAgent: true });
    await frame('choice_request');
    expect(frames.filter((f) => f.type !== 'hello').map((f) => f.reply_to)).toEqual(['m1', 'm1', 'm1']);
  });

  it('discards what a cancelled turn had not sent yet, but not when the stop failed', async () => {
    await start();
    send({ type: 'cancel', sessionId: 'chat1', id: 'm1' });
    await frame('cancel_result');
    await reply('m1:ag-1');
    stopResult = false;
    send({ type: 'cancel', sessionId: 'chat1', id: 'm2' });
    await vi.waitFor(() => expect(of('cancel_result')).toHaveLength(2));
    await reply('m2:ag-1');
    await frame('agent_message');
    expect(of('agent_message').map((f) => f.reply_to)).toEqual(['m2']);
  });

  it('drops a message still waiting in the adapter', async () => {
    await start({ transcribeScript: '/nonexistent' });
    // The unsupported type fails at once, but still goes through the chat queue.
    send({ type: 'user_message', id: 'v1', sessionId: 'chat1', kind: 'voice', mime: 'x/y' });
    send({ type: 'user_message', id: 'm2', sessionId: 'chat1', text: 'behind the voice note' });
    send({ type: 'cancel', sessionId: 'chat1', id: 'm2' });
    await frame('cancel_result');
    await vi.waitFor(() => expect(of('ack').map((f) => f.id)).toContain('m2'));
    expect(inbound.map((m) => m.id)).toEqual(['v1']);
    expect(stops).toEqual([]);
  });

  it('stops the Telegram session for the mirrored chat', async () => {
    await start();
    await adapter.sendMirror({ id: 'tg-1', role: 'user', text: 'x', ts: 1, sourceId: '42:7' });
    for (const id of ['tg-1', 'web1', 'tg-unknown']) send({ type: 'cancel', sessionId: 'telegram-mirror', id });
    await vi.waitFor(() => expect(of('cancel_result')).toHaveLength(3));
    expect(stops.map((s) => [s.channelType, s.messageId])).toEqual([
      ['telegram', '42:7'],
      ['telegram', 'nd-web1'],
    ]);
    expect(of('cancel_result').find((f) => f.id === 'tg-unknown')!.ok).toBe(false);
  });
});

describe('stopTurn', () => {
  const now = () => new Date().toISOString();

  beforeEach(async () => {
    running.clear();
    killed.length = 0;
    fs.rmSync('/tmp/nanoclaw-test-nanodeck-cancel', { recursive: true, force: true });
    await runMigrations(await initTestDb());
    await createAgentGroup({ id: 'ag', name: 'A', folder: 'a', agent_provider: null, created_at: now() });
    await createMessagingGroup({
      id: 'mg',
      channel_type: 'nanodeck',
      platform_id: 'main',
      name: 'N',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
  });

  afterEach(async () => {
    await closeDb();
    fs.rmSync('/tmp/nanoclaw-test-nanodeck-cancel', { recursive: true, force: true });
  });

  async function received(threadId: string | null, mode: 'per-thread' | 'shared') {
    const { session } = await resolveSession('ag', 'mg', threadId, mode);
    await writeSessionMessage('ag', session.id, { id: 'm1:ag', kind: 'chat', timestamp: now(), content: '{}' });
    running.add(session.id);
    return session;
  }
  const pending = (sessionId: string) =>
    withExistingMailboxSession('ag', sessionId, (mb) => !!mb.getMessageForRetry('m1:ag', 'pending'));
  const request = { channelType: 'nanodeck', threadId: 'chat1', messageId: 'm1', waitMs: 0 };

  it('closes the message, kills the container and drops its questions', async () => {
    const session = await received('chat1', 'per-thread');
    await createPendingQuestion({
      question_id: 'q1',
      session_id: session.id,
      message_out_id: 'o1',
      platform_id: 'main',
      channel_type: 'nanodeck',
      thread_id: 'chat1',
      title: 'T',
      question: '',
      options: [],
      created_at: now(),
    });
    expect(await stopTurn(request)).toBe(true);
    expect(killed).toEqual([session.id]);
    expect(await pending(session.id)).toBe(false);
    expect(await getPendingQuestion('q1')).toBeUndefined();
  });

  it('leaves a session shared by several chats running and says so', async () => {
    const session = await received(null, 'shared');
    expect(await stopTurn(request)).toBe(false);
    expect(killed).toEqual([]);
    expect(await pending(session.id)).toBe(true);
  });

  it('is fine with an unknown message, unless it may still be on its way', async () => {
    expect(await stopTurn(request)).toBe(true);
    expect(await stopTurn({ ...request, waitMs: 20 })).toBe(false);
  });

  it('waits for a message the host is still routing', async () => {
    const stopping = stopTurn({ ...request, waitMs: 3000 });
    const session = await received('chat1', 'per-thread');
    expect(await stopping).toBe(true);
    expect(killed).toEqual([session.id]);
  });
});
