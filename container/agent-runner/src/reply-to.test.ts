/**
 * `reply_to`: an agent names the incoming message a send answers, through the
 * send tools or a `<message to reply_to>` block.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { setCurrentReplyRoute } from './db/session-state.js';
import { sendFile, sendMessage } from './mcp-tools/core.js';
import { deliverMidTurnBlocks, dispatchResultText } from './poll-loop.js';
import type { RoutingContext } from './formatter.js';

// Two requests from the same agent, then one from a chat thread. Host seqs are even.
const FIRST = { id: 'a2a-first', seq: 2 };
const SECOND = { id: 'a2a-second', seq: 4 };
const CHAT = { id: 'chat-msg:ag', seq: 6 };

const routing: RoutingContext = {
  platformId: 'ag-nano',
  channelType: 'agent',
  threadId: null,
  inReplyTo: FIRST.id,
  taskRun: false,
};

function seed(row: { id: string; seq: number }, channelType: string, platformId: string, threadId: string | null) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, 'chat', ?, 'completed', ?, ?, ?, '{}')`,
    )
    .run(row.id, row.seq, new Date().toISOString(), platformId, channelType, threadId);
}

const sent = () => getUndeliveredMessages().map((m) => m.in_reply_to);

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id) VALUES
       ('nano', 'Nano', 'agent', NULL, NULL, 'ag-nano'),
       ('chat', 'Chat', 'channel', 'slack', 'C1', NULL)`,
  );
  seed(FIRST, 'agent', 'ag-nano', null);
  seed(SECOND, 'agent', 'ag-nano', null);
  seed(CHAT, 'slack', 'C1', 'thread-old');
  seed({ id: 'chat-newer:ag', seq: 8 }, 'slack', 'C1', 'thread-new');
  setCurrentReplyRoute({ inReplyTo: FIRST.id, channelType: 'agent', platformId: 'ag-nano', threadId: null });
});

afterEach(() => closeSessionDb());

describe('send tools', () => {
  it('reply_to takes precedence over the reply stamp, answers in any order', async () => {
    await sendMessage.handler({ to: 'nano', text: 'second done', reply_to: SECOND.seq });
    await sendMessage.handler({ to: 'nano', text: 'first done', reply_to: String(FIRST.seq) });
    expect(sent()).toEqual([SECOND.id, FIRST.id]);
  });

  it('send_file carries reply_to too', async () => {
    const spies = [
      spyOn(fs, 'existsSync').mockReturnValue(true),
      spyOn(fs, 'mkdirSync').mockReturnValue(undefined),
      spyOn(fs, 'copyFileSync').mockReturnValue(undefined),
    ];
    try {
      await sendFile.handler({ to: 'nano', path: '/tmp/report.txt', reply_to: SECOND.seq });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(sent()).toEqual([SECOND.id]);
  });

  it('uses the thread of the named message', async () => {
    await sendMessage.handler({ to: 'chat', text: 'done', reply_to: CHAT.seq });
    expect(getUndeliveredMessages()[0]).toMatchObject({ in_reply_to: CHAT.id, thread_id: 'thread-old' });
  });

  it('ignores an unknown, malformed or outbound id and keeps the stamp', async () => {
    await sendMessage.handler({ to: 'nano', text: 'x' }); // writes outbound seq 9
    for (const reply_to of [999, 'a2a-first', 9]) {
      const result = (await sendMessage.handler({ to: 'nano', text: 'y', reply_to })) as { isError?: boolean };
      expect(result.isError).toBeUndefined();
    }
    expect(sent()).toEqual([FIRST.id, FIRST.id, FIRST.id, FIRST.id]);
  });
});

describe('<message to reply_to> blocks', () => {
  const blocks =
    `<message to="nano" reply_to="${SECOND.seq}">second done</message>` +
    `<message reply_to="${FIRST.seq}" to="nano">first done</message>`;

  it('mid-turn: each block answers the message it names', async () => {
    await deliverMidTurnBlocks(blocks, routing);
    expect(sent()).toEqual([SECOND.id, FIRST.id]);
  });

  it('result door: each block answers the message it names', async () => {
    await dispatchResultText(blocks, routing);
    expect(sent()).toEqual([SECOND.id, FIRST.id]);
  });

  it('delivers an invalid reply_to as if absent', async () => {
    await dispatchResultText('<message to="nano" reply_to="999">done</message>', routing);
    expect(sent()).toEqual([FIRST.id]);
  });

  it('the same text for two requests in separate segments is not an echo', async () => {
    const block = (seq: number) => `<message to="nano" reply_to="${seq}">done</message>`;
    await deliverMidTurnBlocks(block(FIRST.seq), routing, 0);
    await deliverMidTurnBlocks(block(SECOND.seq), routing, 0);
    await deliverMidTurnBlocks(block(SECOND.seq), routing, 0); // a real echo
    expect(sent()).toEqual([FIRST.id, SECOND.id]);
  });

  it('a channel block lands in the thread of the named message', async () => {
    await dispatchResultText(`<message to="chat" reply_to="${CHAT.seq}">done</message>`, routing);
    expect(getUndeliveredMessages()[0]).toMatchObject({ in_reply_to: CHAT.id, thread_id: 'thread-old' });
  });
});
