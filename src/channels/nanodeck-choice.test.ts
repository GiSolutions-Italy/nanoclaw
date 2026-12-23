/**
 * ask_user_question and approval cards over the Nanodeck protocol, against a
 * fake bridge.
 *
 * Kill conditions: pass the label instead of the value to onAction and the
 * answer case goes red; drop the `expired` check and a late answer is revived
 * from the lookup; drop the `values.has` check and a made-up value reaches the
 * host; forget to restore the entry after 'refused' and the retry is lost.
 */
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import type { ResponseOutcome } from '../response-registry.js';
import type { ChannelSetup, OutboundMessage } from './adapter.js';
import { createNanodeckAdapter, PLATFORM_ID } from './nanodeck.js';

let wss: WebSocketServer;
let socket: ServerSocket;
let frames: Array<Record<string, unknown>>;
let adapter: ReturnType<typeof createNanodeckAdapter>;
let outcome: ResponseOutcome;
let stored: Record<string, { options: Array<{ value: string }> }>;
const onAction = vi.fn<ChannelSetup['onAction']>(async () => outcome);

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Send frames, then wait until the adapter has processed them (frames are handled in order). */
async function fromBridge(...sent: Array<Record<string, unknown>>): Promise<void> {
  const pongs = () => frames.filter((f) => f.type === 'pong').length;
  const before = pongs();
  for (const frame of [...sent, { type: 'ping' }]) socket.send(JSON.stringify(frame));
  await until(() => pongs() > before);
  await new Promise((r) => setTimeout(r, 10));
}

const answer = (id: string, value: unknown) => fromBridge({ type: 'choice_response', id, value });
const ofType = (type: string) => frames.filter((f) => f.type === type);

const question = (extra: Record<string, unknown> = {}): OutboundMessage => ({
  kind: 'chat-sdk',
  content: {
    type: 'ask_question',
    questionId: 'msg-1',
    title: 'Confirm',
    question: 'Delete it?',
    options: ['Keep', { label: 'Delete', selectedLabel: 'Deleted', value: 'del' }],
    fromAgent: true,
    timeoutSec: 60,
    ...extra,
  },
});

beforeEach(async () => {
  frames = [];
  stored = {};
  outcome = 'accepted';
  onAction.mockClear();
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (sock) => {
    socket = sock;
    sock.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
  adapter = createNanodeckAdapter({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`,
    token: 't',
    lookupQuestion: async (id) => stored[id],
  });
  await adapter.setup({ onInbound() {}, onInboundEvent() {}, onMetadata() {}, onAction });
  await until(() => adapter.isConnected() && wss.clients.size === 1);
});

afterEach(async () => {
  await adapter.teardown();
  for (const c of wss.clients) c.terminate();
  await new Promise((r) => wss.close(r));
});

describe('nanodeck channel: choice questions', () => {
  it('sends choice_request with the contract fields and returns the message id', async () => {
    expect(await adapter.deliver(PLATFORM_ID, 'chat-a', question())).toBe('msg-1');
    await until(() => ofType('choice_request').length === 1);
    expect(ofType('choice_request')[0]).toEqual({
      type: 'choice_request',
      id: 'msg-1',
      sessionId: 'chat-a',
      title: 'Confirm',
      question: 'Delete it?',
      options: [
        { label: 'Keep', value: 'Keep' },
        { label: 'Delete', value: 'del' },
      ],
      timeoutSec: 60,
    });
    expect(ofType('agent_message')).toHaveLength(0);
  });

  it('defaults the timeout and omits sessionId outside a chat', async () => {
    await adapter.deliver(PLATFORM_ID, null, question({ timeoutSec: undefined }));
    await adapter.deliver(
      PLATFORM_ID,
      null,
      question({ questionId: 'appr-1', timeoutSec: undefined, fromAgent: undefined }),
    );
    await until(() => ofType('choice_request').length === 2);
    expect(ofType('choice_request').map((f) => f.timeoutSec)).toEqual([300, 86400]);
    expect(ofType('choice_request')[0]).not.toHaveProperty('sessionId');
  });

  it('hands the chosen value to the host once, like a button click', async () => {
    await adapter.deliver(PLATFORM_ID, 'chat-a', question());
    await answer('msg-1', 'del');
    await answer('msg-1', 'Keep');
    expect(onAction.mock.calls).toEqual([
      [
        'msg-1',
        'del',
        'nanodeck:gianluca',
        { instance: 'nanodeck', messageId: 'msg-1', platformId: PLATFORM_ID, threadId: 'chat-a' },
      ],
    ]);
  });

  it('ignores unknown ids, values that are not options and malformed frames', async () => {
    await adapter.deliver(PLATFORM_ID, null, question());
    await answer('nope', 'del');
    await answer('msg-1', 'Deleted');
    await answer('msg-1', 7);
    await answer('bad id!', 'del');
    expect(onAction).not.toHaveBeenCalled();
    await answer('msg-1', 'Keep'); // still open
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer after the timeout, even if the question is still stored', async () => {
    stored['msg-1'] = { options: [{ value: 'del' }] };
    await adapter.deliver(PLATFORM_ID, null, question({ timeoutSec: 1 }));
    await new Promise((r) => setTimeout(r, 1100));
    await answer('msg-1', 'del');
    expect(onAction).not.toHaveBeenCalled();
  });

  it('answers a question stored before a restart', async () => {
    stored['appr-9'] = { options: [{ value: 'approve' }, { value: 'reject' }] };
    await answer('appr-9', 'approve');
    expect(onAction).toHaveBeenCalledWith('appr-9', 'approve', 'nanodeck:gianluca', expect.anything());
  });

  it('keeps the question open and says why when the host refuses the answer', async () => {
    outcome = 'refused';
    await adapter.deliver(PLATFORM_ID, 'chat-a', question());
    await answer('msg-1', 'del');
    await until(() => ofType('agent_message').length === 1);
    expect(ofType('agent_message')[0]).toMatchObject({
      sessionId: 'chat-a',
      text: 'Only an approver can answer this.',
    });
    outcome = 'accepted';
    await answer('msg-1', 'del');
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it('says so when the request is gone', async () => {
    outcome = 'closed';
    await adapter.deliver(PLATFORM_ID, null, question());
    await answer('msg-1', 'del');
    await until(() => ofType('agent_message').length === 1);
    expect(ofType('agent_message')[0].text).toBe('No longer available');
  });

  it('closes a choice the host resolves itself, but stays quiet about its own answers', async () => {
    const edit = (questionId: string): OutboundMessage => ({
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        questionId,
        messageId: questionId,
        text: 'long',
        terminalCard: { title: 'Confirm', resolution: 'Timed out' },
      },
    });
    await adapter.deliver(PLATFORM_ID, null, question());
    await adapter.deliver(PLATFORM_ID, null, edit('msg-1'));
    await until(() => ofType('agent_message').length === 1);
    expect(ofType('agent_message')[0].text).toBe('Confirm: Timed out');
    await answer('msg-1', 'del');
    expect(onAction).not.toHaveBeenCalled();

    await adapter.deliver(PLATFORM_ID, null, question({ questionId: 'ga-2' }));
    await answer('ga-2', 'del');
    await adapter.deliver(PLATFORM_ID, null, edit('ga-2'));
    await fromBridge();
    expect(ofType('agent_message')).toHaveLength(1);
  });

  it('throws while disconnected so the host retries the question', async () => {
    await adapter.teardown();
    await expect(adapter.deliver(PLATFORM_ID, null, question())).rejects.toThrow(/not connected/);
  });

  it('resolves the single user to the private chat for approval DMs', async () => {
    await expect(adapter.openDM!('gianluca')).resolves.toBe(PLATFORM_ID);
    await expect(adapter.openDM!('someone')).rejects.toThrow();
  });
});
