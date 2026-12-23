/**
 * ask_card / ask_response: the adapter against a fake bridge, with clicks going
 * through the real response handlers (interactive and approvals).
 */
import fs from 'fs';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../db/index.js';
import { createPendingApproval, createPendingQuestion, createSession, getPendingApproval } from '../db/sessions.js';
import '../modules/interactive/index.js';
import { registerApprovalHandler } from '../modules/approvals/primitive.js';
import { handleApprovalsResponse } from '../modules/approvals/response-handler.js';
import { createUser } from '../modules/permissions/db/users.js';
import { ensureUserDm } from '../modules/permissions/user-dm.js';
import { dispatchResponse, registerResponseHandler } from '../response-registry.js';
import { writeSessionMessage } from '../session-manager.js';
import { toAskCard } from './nanodeck-cards.js';
import { createNanodeckAdapter, PLATFORM_ID } from './nanodeck.js';
import { getChannelAdapter } from './channel-registry.js';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));
vi.mock('../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));
vi.mock('../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./channel-registry.js', async (importActual) => ({
  ...(await importActual<typeof import('./channel-registry.js')>()),
  getChannelAdapter: vi.fn(),
}));
vi.mock('../config.js', async () => ({
  ...(await vi.importActual('../config.js')),
  DATA_DIR: '/tmp/nanoclaw-test-nanodeck-cards',
}));

registerResponseHandler(handleApprovalsResponse);
const approved = vi.fn().mockResolvedValue(undefined);
registerApprovalHandler('test_action', approved);

const TEST_DIR = '/tmp/nanoclaw-test-nanodeck-cards';
const now = () => new Date().toISOString();

let wss: WebSocketServer;
let socket: ServerSocket;
let frames: Array<Record<string, unknown>>;
let adapter: ReturnType<typeof createNanodeckAdapter>;
let clicks: unknown[][];

const until = (cond: () => boolean) => vi.waitFor(() => expect(cond()).toBe(true), { timeout: 3000 });
const sent = (type: string) => frames.filter((f) => f.type === type);
const respond = (id: string, value: string, chatId = 'chat-a') =>
  socket.send(JSON.stringify({ type: 'ask_response', id, chatId, value }));

/** What delivery.ts hands the adapter for an agent's ask_user_question. */
const question = {
  type: 'ask_question',
  questionId: 'q1',
  title: 'Deploy',
  question: 'Procedo?',
  options: ['Sì', { label: 'No', value: 'no' }],
  fromAgent: true,
};
/** What requestApproval() hands the adapter. */
const approval = {
  type: 'ask_question',
  questionId: 'appr-1',
  title: 'Install',
  question: 'Allow it?',
  options: [
    { label: 'Approve', value: 'approve' },
    { label: 'Reject', value: 'reject' },
    { label: 'Reject with reason…', value: 'reject_with_reason' },
  ],
};

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Nano', folder: 'nano', agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'nanodeck',
    platform_id: PLATFORM_ID,
    instance: 'nanodeck',
    name: 'Nanodeck',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: 'mg-1',
    thread_id: 'chat-a',
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
  await createUser({ id: 'nanodeck:gianluca', kind: 'nanodeck', display_name: 'Gianluca', created_at: now() });

  frames = [];
  clicks = [];
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (sock) => {
    socket = sock;
    sock.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
  adapter = createNanodeckAdapter({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`,
    token: 't',
    sessionsDir: TEST_DIR,
  });
  await adapter.setup({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    // As in src/index.ts.
    onAction(questionId, value, userId, address) {
      clicks.push([questionId, value, userId, address]);
      return dispatchResponse({
        questionId,
        value,
        userId,
        channelType: 'nanodeck',
        instance: address?.instance ?? 'nanodeck',
        messageId: address?.messageId,
        platformId: address?.platformId ?? '',
        threadId: address?.threadId ?? null,
      });
    },
  });
  await until(() => adapter.isConnected() && socket !== undefined);
});

afterEach(async () => {
  await adapter.teardown();
  await new Promise<void>((r) => wss.close(() => r()));
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function deliverApproval(): Promise<void> {
  await createPendingApproval({
    approval_id: 'appr-1',
    session_id: 'sess-1',
    request_id: 'appr-1',
    action: 'test_action',
    payload: '{}',
    created_at: now(),
    title: 'Install',
    question: 'Allow it?',
    options_json: JSON.stringify(approval.options),
    approver_user_id: 'nanodeck:gianluca',
  });
  await adapter.deliver(PLATFORM_ID, 'chat-a', { kind: 'chat-sdk', content: approval });
  await until(() => sent('ask_card').length === 1);
}

describe('nanodeck ask_card', () => {
  it('sends an agent question and routes the answer into its session', async () => {
    await createPendingQuestion({
      question_id: 'q1',
      session_id: 'sess-1',
      message_out_id: 'out-1',
      platform_id: PLATFORM_ID,
      channel_type: 'nanodeck',
      thread_id: 'chat-a',
      title: 'Deploy',
      question: 'Procedo?',
      options: [{ label: 'Sì', selectedLabel: 'Sì', value: 'Sì' }],
      created_at: now(),
    });
    const messageId = await adapter.deliver(PLATFORM_ID, 'chat-a', {
      kind: 'chat-sdk',
      content: question,
      deliveryId: 'sess-1:out-1',
    });
    await until(() => sent('ask_card').length === 1);
    expect(sent('ask_card')[0]).toEqual({
      type: 'ask_card',
      id: 'q1',
      chatId: 'chat-a',
      kind: 'question',
      title: 'Deploy',
      text: 'Procedo?',
      options: [
        { label: 'Sì', value: 'Sì' },
        { label: 'No', value: 'no' },
      ],
    });
    expect(sent('agent_message')).toHaveLength(0);

    respond('q1', 'Sì');
    await until(() => vi.mocked(writeSessionMessage).mock.calls.length === 1);
    const [, sessionId, message] = vi.mocked(writeSessionMessage).mock.calls[0];
    expect(sessionId).toBe('sess-1');
    expect(JSON.parse(message.content)).toMatchObject({ type: 'question_response', selectedOption: 'Sì' });
    expect(clicks[0]).toEqual([
      'q1',
      'Sì',
      'gianluca',
      { instance: 'nanodeck', platformId: PLATFORM_ID, threadId: 'chat-a', messageId },
    ]);
  });

  it('offers only Approve and Reject on an approval, and runs it on approve', async () => {
    await deliverApproval();
    expect(sent('ask_card')[0]).toMatchObject({
      kind: 'approval',
      options: [
        { label: 'Approve', value: 'approve' },
        { label: 'Reject', value: 'reject' },
      ],
    });

    respond('appr-1', 'reject_with_reason'); // not offered
    respond('appr-1', 'approve');
    await until(() => approved.mock.calls.length === 1);
    expect(approved.mock.calls[0][0].userId).toBe('nanodeck:gianluca');
    expect(clicks.map((c) => c[1])).toEqual(['approve']);
  });

  it('rejects an approval on reject', async () => {
    await deliverApproval();
    respond('appr-1', 'reject');
    await vi.waitFor(async () => expect(await getPendingApproval('appr-1')).toBeUndefined());
    expect(approved).not.toHaveBeenCalled();
  });

  it('tells the user when the request is gone', async () => {
    await createPendingApproval({
      approval_id: 'appr-2',
      session_id: null,
      request_id: 'appr-2',
      action: 'test_action',
      payload: '{}',
      created_at: now(),
      title: 'x',
      options_json: '[]',
      approver_user_id: 'nanodeck:gianluca',
    });
    respond('appr-2', 'approve', PLATFORM_ID);
    await until(() => sent('agent_message').length === 1);
    expect(sent('agent_message')[0].text).toBe('This request is no longer available.');
    expect(sent('agent_message')[0]).not.toHaveProperty('sessionId');
  });

  it('uses chatId main without a thread, a fresh message id per send, and throws while disconnected', async () => {
    const first = await adapter.deliver(PLATFORM_ID, null, { kind: 'chat-sdk', content: approval });
    const second = await adapter.deliver(PLATFORM_ID, null, { kind: 'chat-sdk', content: approval });
    expect(first).not.toBe(second);
    await until(() => sent('ask_card').length === 2);
    expect(sent('ask_card')[0].chatId).toBe(PLATFORM_ID);
    await adapter.teardown();
    await expect(adapter.deliver(PLATFORM_ID, null, { kind: 'chat-sdk', content: approval })).rejects.toThrow(
      /not connected/,
    );
  });

  it('sends a card resolution as a short line', async () => {
    await adapter.deliver(PLATFORM_ID, null, {
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        messageId: 'c-1',
        text: 'long request text',
        terminalCard: { title: 'Gateway', question: 'long', resolution: '⏱️ Timed out — no response' },
      },
    });
    await until(() => sent('agent_message').length === 1);
    expect(sent('agent_message')[0].text).toBe('Gateway: ⏱️ Timed out — no response');
  });

  it('is reachable as the approver DM of nanodeck:gianluca', async () => {
    vi.mocked(getChannelAdapter).mockReturnValue(adapter);
    expect((await ensureUserDm('nanodeck:gianluca'))?.id).toBe('mg-1');
    await expect(adapter.openDM!('someone-else')).rejects.toThrow();
  });
});

describe('toAskCard', () => {
  it('keeps the choices of questions and of cards without approve/reject', () => {
    expect(toAskCard({ ...approval, fromAgent: true })?.options).toHaveLength(3);
    const registration = { ...approval, options: [{ label: 'Connect', value: 'connect:ag-1' }] };
    expect(toAskCard(registration)).toMatchObject({ kind: 'approval', options: registration.options });
  });

  it('passes a positive timeoutSec through and refuses incomplete payloads', () => {
    expect(toAskCard({ ...question, timeoutSec: 60 })?.timeoutSec).toBe(60);
    expect(toAskCard({ ...question, options: [] })).toBeNull();
    expect(toAskCard({ ...question, title: '' })).toBeNull();
  });
});
