/**
 * Nanodeck buttons: ask_question → choice_request, choice_response → onAction,
 * end to end through the real approval and question handlers.
 *
 * Kill conditions: remove `openDM` and the approval cases go red (the card is
 * addressed to a chat that does not exist); drop the value check and the
 * unknown-value case rejects the approval; stop calling onAction and every
 * click case goes red.
 */
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));
vi.mock('../container-runner.js', () => ({ wakeContainer: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../session-manager.js', async () => ({
  ...(await vi.importActual('../session-manager.js')),
  writeSessionMessage: vi.fn().mockResolvedValue(undefined),
}));

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../db/index.js';
import { createPendingQuestion, createSession, getPendingApprovalsByAction, getSession } from '../db/sessions.js';
import { setDeliveryAdapter } from '../delivery.js';
import { registerApprovalHandler, requestApproval } from '../modules/approvals/primitive.js';
import { handleApprovalsResponse } from '../modules/approvals/response-handler.js';
import { grantRole } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import '../modules/interactive/index.js';
import { dispatchResponse, registerResponseHandler } from '../response-registry.js';
import { writeSessionMessage } from '../session-manager.js';
import type { ChannelSetup, OutboundMessage } from './adapter.js';
import { getChannelAdapterExact, initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';
import './nanodeck.js';

registerResponseHandler(handleApprovalsResponse);
const approved = vi.fn(async () => {});
registerApprovalHandler('test_action', approved);

type Frame = Record<string, unknown>;

let wss: WebSocketServer;
let socket: ServerSocket;
let frames: Frame[];
let onAction: ReturnType<typeof vi.fn<ChannelSetup['onAction']>>;

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const adapter = () => getChannelAdapterExact('nanodeck')!;
const deliver = (content: unknown, threadId: string | null = null, deliveryId?: string) =>
  adapter().deliver('main', threadId, { kind: 'chat-sdk', content, deliveryId } as OutboundMessage);
const framesOf = (type: string) => frames.filter((f) => f.type === type);
const click = (frame: Frame) => socket.send(JSON.stringify({ type: 'choice_response', ...frame }));
/** Frames are handled in order, so a pong means the clicks before it were handled. */
const settled = async () => {
  const before = framesOf('pong').length;
  socket.send(JSON.stringify({ type: 'ping' }));
  await until(() => framesOf('pong').length > before);
};

const now = () => new Date().toISOString();

beforeEach(async () => {
  approved.mockClear();
  vi.mocked(writeSessionMessage).mockClear();
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  });
  await upsertUser({ id: 'nanodeck:gianluca', kind: 'nanodeck', display_name: 'Gianluca', created_at: now() });
  await grantRole({
    user_id: 'nanodeck:gianluca',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });

  frames = [];
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (s) => {
    socket = s;
    s.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
  process.env.NANODECK_ADAPTER_URL = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`;
  process.env.NANODECK_ADAPTER_TOKEN = 'test-token';

  // The same mapping src/index.ts does.
  onAction = vi.fn<ChannelSetup['onAction']>((questionId, value, userId, address) =>
    dispatchResponse({
      questionId,
      value,
      userId,
      channelType: 'nanodeck',
      instance: address?.instance,
      messageId: address?.messageId,
      platformId: address?.platformId ?? '',
      threadId: address?.threadId ?? null,
    }),
  );
  await initChannelAdapters(() => ({ onInbound() {}, onInboundEvent() {}, onMetadata() {}, onAction }));
  setDeliveryAdapter({
    async deliver(_channelType, _platformId, threadId, _kind, content) {
      return deliver(JSON.parse(content), threadId);
    },
  });
  await until(() => adapter().isConnected() && socket !== undefined);
});

afterEach(async () => {
  await teardownChannelAdapters();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  await closeDb();
  delete process.env.NANODECK_ADAPTER_URL;
  delete process.env.NANODECK_ADAPTER_TOKEN;
});

const question = {
  type: 'ask_question',
  questionId: 'q-1',
  title: 'Pick one',
  question: 'Which?',
  options: ['A', { label: 'Bee', value: 'b' }],
  fromAgent: true,
};

describe('nanodeck channel: buttons', () => {
  it('sends an agent question as a choice_request, without kind', async () => {
    const messageId = await deliver(question, 'chat-a', 'sess-1:out-1');
    await until(() => framesOf('choice_request').length === 1);
    expect(framesOf('choice_request')[0]).toEqual({
      type: 'choice_request',
      id: 'q-1',
      sessionId: 'chat-a',
      title: 'Pick one',
      question: 'Which?',
      options: [
        { label: 'A', value: 'A' },
        { label: 'Bee', value: 'b' },
      ],
    });
    expect(messageId).toBe('c-sess-1out-1');
    expect(framesOf('agent_message')).toHaveLength(0);
  });

  it('forwards a click to onAction and the answer reaches the agent', async () => {
    await createPendingQuestion({
      question_id: 'q-1',
      session_id: 'sess-1',
      message_out_id: 'out-1',
      platform_id: 'main',
      channel_type: 'nanodeck',
      thread_id: 'chat-a',
      title: 'Pick one',
      options: [{ label: 'Bee', selectedLabel: 'Bee', value: 'b' }],
      created_at: now(),
    });
    const messageId = await deliver(question, 'chat-a');
    click({ id: 'q-1', sessionId: 'chat-a', value: 'b' });
    await until(() => vi.mocked(writeSessionMessage).mock.calls.length === 1);
    expect(onAction).toHaveBeenCalledWith('q-1', 'b', 'nanodeck:gianluca', {
      instance: 'nanodeck',
      platformId: 'main',
      threadId: 'chat-a',
      messageId,
    });
    expect(JSON.parse(vi.mocked(writeSessionMessage).mock.calls[0][2].content)).toMatchObject({
      type: 'question_response',
      questionId: 'q-1',
      selectedOption: 'b',
    });
  });

  const requestTestApproval = async () => {
    await requestApproval({
      session: (await getSession('sess-1'))!,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Install',
      question: 'Install jq?',
    });
    await until(() => framesOf('choice_request').length === 1);
    return framesOf('choice_request')[0];
  };

  it('shows an admin approval card with Approve and Reject, and Approve runs the action', async () => {
    const card = await requestTestApproval();
    expect(card).toMatchObject({ kind: 'approval', title: 'Install', question: 'Install jq?' });
    // No Nanodeck chat exists yet: the card goes to the one chat the adapter can create.
    expect(card.sessionId).toBe('telegram-mirror');
    expect((card.options as Frame[]).slice(0, 2)).toEqual([
      { label: 'Approve', value: 'approve' },
      { label: 'Reject', value: 'reject' },
    ]);
    click({ id: card.id, value: 'approve' });
    await until(async () => (await getPendingApprovalsByAction('test_action')).length === 0);
    expect(approved).toHaveBeenCalledTimes(1);
  });

  it('Reject closes the request without running the action', async () => {
    const card = await requestTestApproval();
    click({ id: card.id, value: 'reject' });
    await until(async () => (await getPendingApprovalsByAction('test_action')).length === 0);
    expect(approved).not.toHaveBeenCalled();
  });

  it('drops a value the card does not offer, also after a restart', async () => {
    const card = await requestTestApproval();
    click({ id: card.id, value: 'yes' });
    await settled();
    await teardownChannelAdapters();
    socket = undefined as never;
    // A new adapter has no memory of the card: it checks the stored one.
    await initChannelAdapters(() => ({ onInbound() {}, onInboundEvent() {}, onMetadata() {}, onAction }));
    await until(() => adapter().isConnected() && socket !== undefined);
    click({ id: card.id, value: 'yes' });
    await settled();
    expect(onAction).not.toHaveBeenCalled();
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(1);
    click({ id: card.id, value: 'approve' });
    await until(() => approved.mock.calls.length === 1);
  });

  it.each([
    ['refused', 'Only an approver can answer this.'],
    ['closed', 'No longer available'],
  ] as const)('tells the user when the click was %s', async (outcome, text) => {
    onAction.mockResolvedValueOnce(outcome);
    await deliver(question, 'chat-a');
    click({ id: 'q-1', value: 'b' });
    await until(() => framesOf('agent_message').length === 1);
    expect(framesOf('agent_message')[0]).toMatchObject({ text, sessionId: 'chat-a' });
  });

  it('ignores malformed choice_responses', async () => {
    click({ id: 'q-1' });
    click({ value: 'b' });
    click({ id: 7, value: 'b' });
    await settled();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('does not show a request that needs its own presentation', async () => {
    await expect(deliver({ ...question, requirePresentation: true })).rejects.toThrow(/presentation/);
  });
});

describe('nanodeck channel: approval cards without a thread', () => {
  const approval = { ...question, questionId: 'appr-1', fromAgent: undefined };
  const reply = (frame: Frame) => socket.send(JSON.stringify(frame));
  const userMessage = async (id: string, sessionId: string) => {
    reply({ type: 'user_message', id, text: 'ciao', sessionId });
    await until(() => frames.some((f) => f.type === 'ack' && f.id === id));
  };
  const sessionsSent = () => framesOf('choice_request').map((f) => f.sessionId);

  it('shows the card in the latest Nanodeck chat, and the click carries that chat', async () => {
    await userMessage('u1', 'chat-a');
    await userMessage('u2', 'chat-b');
    await userMessage('u3', 'telegram-mirror');
    await deliver(approval);
    await until(() => framesOf('choice_request').length === 1);
    expect(sessionsSent()).toEqual(['chat-b']);
    expect(framesOf('mirror_message')).toHaveLength(0);
    click({ id: 'appr-1', value: 'b' });
    await until(() => onAction.mock.calls.length === 1);
    expect(onAction.mock.calls[0][3]).toMatchObject({ threadId: 'chat-b' });
  });

  it('finds the chat of a stored session after a restart', async () => {
    await createMessagingGroup({
      id: 'mg-nd',
      channel_type: 'nanodeck',
      platform_id: 'main',
      instance: 'nanodeck',
      name: 'Nanodeck',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createSession({
      id: 'sess-nd',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-nd',
      thread_id: 'chat-stored',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: now(),
      created_at: now(),
    });
    await deliver(approval);
    await until(() => framesOf('choice_request').length === 1);
    expect(sessionsSent()).toEqual(['chat-stored']);
  });

  it('creates the fallback chat before the card when there is no chat at all', async () => {
    await deliver(approval);
    await until(() => framesOf('choice_request').length === 1);
    const sent = frames.filter((f) => f.type === 'mirror_message' || f.type === 'choice_request');
    expect(sent.map((f) => [f.type, f.sessionId])).toEqual([
      ['mirror_message', 'telegram-mirror'],
      ['choice_request', 'telegram-mirror'],
    ]);
  });

  it('moves the card on when the bridge no longer has the chat', async () => {
    await userMessage('u1', 'chat-a');
    await userMessage('u2', 'chat-gone');
    await deliver(approval);
    await until(() => framesOf('choice_request').length === 1);
    reply({ type: 'error', code: 'unknown_session', id: 'appr-1' });
    await until(() => framesOf('choice_request').length === 2);
    reply({ type: 'error', code: 'unknown_session', id: 'appr-1' });
    await until(() => framesOf('choice_request').length === 3);
    expect(sessionsSent()).toEqual(['chat-gone', 'chat-a', 'telegram-mirror']);
    reply({ type: 'error', code: 'unknown_session', id: 'appr-1' });
    await settled();
    expect(framesOf('choice_request')).toHaveLength(3);
  });

  it('leaves a card with a thread, and an agent question without one, as they were', async () => {
    await userMessage('u1', 'chat-a');
    await deliver(approval, 'chat-z');
    await deliver(question);
    await until(() => framesOf('choice_request').length === 2);
    expect(sessionsSent()).toEqual(['chat-z', undefined]);
    reply({ type: 'error', code: 'unknown_session', id: 'appr-1' });
    await settled();
    expect(framesOf('choice_request')).toHaveLength(2);
  });
});

describe('nanodeck channel: cards without buttons', () => {
  const reply = (frame: Frame) => socket.send(JSON.stringify(frame));
  const send = async (content: unknown, threadId: string | null = 'chat-a') => {
    const before = framesOf('agent_message').length;
    const id = await deliver(content, threadId, 'out-1');
    await until(() => framesOf('agent_message').length > before);
    return { id, frame: framesOf('agent_message')[before] };
  };
  const report = {
    type: 'card',
    card: {
      title: 'Report',
      description: 'All good',
      children: [
        'line',
        { text: 'other' },
        { type: 'Text', props: { content: 'strong', style: 'bold' } },
        { type: 'Fields', children: [{ type: 'Field', props: { label: 'CPU', value: 3 } }] },
        { type: 'Table', props: { headers: ['a', 'b'], rows: [[1, '']], align: ['left'], caption: 'Cap' } },
        {
          type: 'Chart',
          props: {
            title: 'Trend',
            chart: { type: 'line', categories: ['nov', 'dec'], series: [{ name: 's', values: [1, 2] }], yLabel: 'y' },
          },
        },
        { type: 'Chart', props: { title: 'Share', chart: { type: 'pie', segments: [{ label: 'x', value: 4 }] } } },
        { type: 'Divider' },
      ],
      actions: [
        { label: 'Open', url: 'https://example.invalid', style: 'primary' },
        { label: 'No callback' },
        { label: 'Not web', url: 'mailto:a@example.invalid' },
      ],
    },
  };
  const small = { type: 'card', card: { title: 'T', children: ['body'] }, fallbackText: 'short version' };

  it('sends a send_card card in the protocol format, in one frame without text', async () => {
    const { id, frame } = await send(report);
    expect(id).toBe('a-out-1');
    expect(frame).toEqual({
      type: 'agent_message',
      id: 'a-out-1',
      timestamp: expect.any(String),
      sessionId: 'chat-a',
      card: {
        title: 'Report',
        description: 'All good',
        children: [
          { type: 'text', content: 'line' },
          { type: 'text', content: 'other' },
          { type: 'text', content: 'strong', style: 'bold' },
          { type: 'fields', children: [{ label: 'CPU', value: '3' }] },
          { type: 'table', headers: ['a', 'b'], rows: [['1', '']], align: ['left'], caption: 'Cap' },
          {
            type: 'chart',
            title: 'Trend',
            chart: {
              type: 'line',
              categories: ['nov', 'dec'],
              series: [
                {
                  name: 's',
                  data: [
                    { label: 'nov', value: 1 },
                    { label: 'dec', value: 2 },
                  ],
                },
              ],
              yLabel: 'y',
            },
          },
          { type: 'chart', title: 'Share', chart: { type: 'pie', segments: [{ label: 'x', value: 4 }] } },
          { type: 'divider' },
        ],
        actions: [{ label: 'Open', url: 'https://example.invalid' }],
      },
      fallbackText: expect.stringContaining('CPU: 3'),
    });
    expect(framesOf('choice_request')).toHaveLength(0);
  });

  it("uses the agent's fallback text, cut at 32000 characters", async () => {
    expect((await send(small)).frame.fallbackText).toBe('short version');
    const long = await send({ ...small, fallbackText: 'x'.repeat(40_000) });
    expect(long.frame.fallbackText).toBe('x'.repeat(32_000));
  });

  const pie = (segments: number) => ({
    type: 'Chart',
    props: {
      title: 'P',
      chart: { type: 'pie', segments: Array.from({ length: segments }, (_, i) => ({ label: `s${i}`, value: 1 })) },
    },
  });

  it.each([
    ['too many parts', Array.from({ length: 11 }, () => 'p')],
    ['too long a string', ['x'.repeat(2501)]],
    ['too much text in all', Array.from({ length: 5 }, () => 'x'.repeat(2500))],
    ['too many slices', [pie(9)]],
    ['an unknown part', [{ type: 'Button' }]],
  ])('sends a card with %s as text', async (_name, children) => {
    const { frame } = await send({ type: 'card', card: { title: 'Big', children }, fallbackText: 'plain' });
    expect(frame.card).toBeUndefined();
    expect(frame.fallbackText).toBeUndefined();
    expect(frame.text).toContain('Big');
  });

  it('shortens the fallback text to keep the frame within 64 KiB', async () => {
    const { frame } = await send({ ...small, fallbackText: '€'.repeat(32_000) });
    expect(frame.card).toBeDefined();
    expect((frame.fallbackText as string).length).toBeLessThan(32_000);
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    expect(bytes).toBeLessThanOrEqual(64 * 1024);
    expect(bytes).toBeGreaterThan(64 * 1024 - 3);
  });

  it('sends a card too big for a frame as text', async () => {
    // Control characters take six bytes each in JSON.
    const children = Array.from({ length: 5 }, () => `a${'\u0001'.repeat(2300)}`);
    const { frame } = await send({ type: 'card', card: { children }, fallbackText: 'plain' });
    expect(frame.card).toBeUndefined();
    expect(frame.text).toContain('a');
  });

  it('sends a card with files as text', async () => {
    const { frame } = await send({ ...small, files: ['missing.txt'] });
    expect(frame.card).toBeUndefined();
    expect(frame.text).toContain('T\n\nbody');
  });

  it('sends only text to the telegram-mirror chat', async () => {
    const { frame } = await send(small, 'telegram-mirror');
    expect(frame.card).toBeUndefined();
    expect(frame.text).toBe('T\n\nbody');
  });

  it.each(['invalid_card', 'invalid_text'])('on %s sends the fallback text once', async (code) => {
    const { id } = await send(small);
    reply({ type: 'error', code, id, message: 'nope' });
    await until(() => framesOf('agent_message').length === 2);
    expect(framesOf('agent_message')[1]).toEqual({
      type: 'agent_message',
      id,
      timestamp: expect.any(String),
      sessionId: 'chat-a',
      text: 'short version',
    });
    reply({ type: 'error', code, id, message: 'nope' });
    await settled();
    expect(framesOf('agent_message')).toHaveLength(2);
  });

  it('forgets a card once it is acked', async () => {
    const { id } = await send(small);
    reply({ type: 'ack', id });
    reply({ type: 'error', code: 'invalid_card', id });
    await settled();
    expect(framesOf('agent_message')).toHaveLength(1);
  });

  it('sends a question with no options as text', async () => {
    await deliver({ ...question, options: [] });
    await until(() => framesOf('agent_message').length === 1);
    expect(framesOf('agent_message')[0].text).toBe('Pick one\n\nWhich?');
  });
});
