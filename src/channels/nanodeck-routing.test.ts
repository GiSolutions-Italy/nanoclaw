/**
 * Nanodeck chats through the REAL router: a DM wiring stamped with the
 * channel's declared defaults must give each chat (threadId) its own session.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from '../db/index.js';
import { getSessionsByAgentGroup } from '../db/sessions.js';
import { routeInbound } from '../router.js';
import { resolveWiringDefaults } from './channel-defaults.js';
import { initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';
import './nanodeck.js';

// Nothing listens on this port: the adapter only has to be registered and active.
vi.mock('../env.js', () => ({
  envValue: (key: string) =>
    ({ NANODECK_ADAPTER_URL: 'ws://127.0.0.1:1/ws/adapter', NANODECK_ADAPTER_TOKEN: 't' })[key],
  readEnvFile: () => ({}),
}));
vi.mock('../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));
vi.mock('../config.js', async () => ({
  ...(await vi.importActual('../config.js')),
  DATA_DIR: '/tmp/nanoclaw-test-nanodeck-routing',
}));

const TEST_DIR = '/tmp/nanoclaw-test-nanodeck-routing';
const now = () => new Date().toISOString();

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  await createAgentGroup({ id: 'ag-1', name: 'Nano', folder: 'nano', agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'nanodeck',
    platform_id: 'main',
    instance: 'nanodeck',
    name: 'Nanodeck',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-1',
    agent_group_id: 'ag-1',
    ...resolveWiringDefaults('nanodeck', false, 'Nano'),
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    priority: 0,
    created_at: now(),
  });
});

afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

async function send(id: string, threadId: string | null): Promise<void> {
  await routeInbound({
    channelType: 'nanodeck',
    platformId: 'main',
    threadId,
    message: {
      id,
      kind: 'chat',
      content: JSON.stringify({ text: 'ciao', sender: 'Gianluca', senderId: 'nanodeck:gianluca' }),
      timestamp: now(),
      isGroup: false,
    },
  });
}

describe('nanodeck channel: per-thread sessions in a DM', () => {
  it('gives each chat its own session and reuses it; no sessionId keeps one threadless session', async () => {
    await send('1', 'chat-a');
    await send('2', 'chat-b');
    await send('3', 'chat-a');
    await send('4', null);
    await send('5', null);

    const threads = (await getSessionsByAgentGroup('ag-1')).map((s) => s.thread_id);
    expect(threads.sort()).toEqual(['chat-a', 'chat-b', null].sort());
  });
});
