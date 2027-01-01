/**
 * session_usage frames of the Nanodeck channel, against a fake bridge.
 *
 * Kill conditions: drop the `observedAt` comparison in noteSessionUsage and the
 * "older figure" case goes red; drop the resend on `open` and the reconnection
 * case goes red; queue figures in `unsent` and the "disconnected" case sends
 * stale frames.
 */
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import type { ChannelSetup } from './adapter.js';
import { createNanodeckAdapter } from './nanodeck.js';
import { getSessionUsageSink } from '../modules/session-usage/bridge.js';

const setup: ChannelSetup = { onInbound() {}, onInboundEvent() {}, onMetadata() {}, onAction() {} };
const fast = { initialBackoffMs: 20, maxBackoffMs: 80, stableMs: 10_000, heartbeatMs: 5000 };

let wss: WebSocketServer;
let frames: Array<Record<string, unknown>>;
let adapter: ReturnType<typeof createNanodeckAdapter>;
let url: string;

async function listen(port = 0): Promise<void> {
  wss = new WebSocketServer({ host: '127.0.0.1', port });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`;
  wss.on('connection', (sock) => sock.on('message', (d) => frames.push(JSON.parse(d.toString()))));
}
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const usageFrames = () => frames.filter((f) => f.type === 'session_usage');
const usage = (utilization: number, observedAt: number) => ({ utilization, resetsAt: 1_798_770_000_000, observedAt });

beforeEach(async () => {
  frames = [];
  await listen();
});
afterEach(async () => {
  await adapter?.teardown();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
});

describe('nanodeck channel: session_usage', () => {
  it('sends the exact frame while connected', async () => {
    adapter = createNanodeckAdapter({ url, token: 't', ...fast });
    await adapter.setup(setup);
    await until(() => adapter.isConnected());
    getSessionUsageSink()!(usage(0.42, 1_798_760_000_000));
    await until(() => usageFrames().length === 1);
    expect(usageFrames()[0]).toEqual({
      type: 'session_usage',
      utilization: 0.42,
      resetsAt: 1_798_770_000_000,
      observedAt: 1_798_760_000_000,
    });
  });

  it('keeps the figure while disconnected without throwing, and sends it on connection', async () => {
    adapter = createNanodeckAdapter({ url, token: 't', ...fast });
    await adapter.setup(setup);
    expect(adapter.isConnected()).toBe(false);
    expect(() => getSessionUsageSink()!(usage(0.1, 10))).not.toThrow();
    await until(() => usageFrames().length === 1);
    expect(usageFrames()[0].utilization).toBe(0.1);
  });

  it('sends only the latest figure after a reconnection', async () => {
    adapter = createNanodeckAdapter({ url, token: 't', ...fast, initialBackoffMs: 300, maxBackoffMs: 300 });
    await adapter.setup(setup);
    await until(() => adapter.isConnected());
    getSessionUsageSink()!(usage(0.2, 100));
    await until(() => usageFrames().length === 1);
    for (const c of wss.clients) c.terminate();
    await until(() => !adapter.isConnected());
    getSessionUsageSink()!(usage(0.3, 200)); // possibly while down: never queued
    await until(() => usageFrames().length >= 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(usageFrames().map((f) => f.utilization)).toEqual([0.2, 0.3]);
    expect(usageFrames().at(-1)!.utilization).toBe(0.3);
  });

  it('keeps the figure with the most recent observedAt', async () => {
    adapter = createNanodeckAdapter({ url, token: 't', ...fast });
    await adapter.setup(setup);
    getSessionUsageSink()!(usage(0.5, 300));
    getSessionUsageSink()!(usage(0.9, 200)); // another agent, older
    await until(() => adapter.isConnected());
    await until(() => usageFrames().length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(usageFrames().map((f) => f.utilization)).toEqual([0.5]);
  });

  it('is not registered after teardown', async () => {
    adapter = createNanodeckAdapter({ url, token: 't', ...fast });
    await adapter.setup(setup);
    expect(getSessionUsageSink()).not.toBeNull();
    await adapter.teardown();
    expect(getSessionUsageSink()).toBeNull();
  });
});
