/**
 * Chat titles: fake bridge (a real `ws` server) and a fake `claude` executable.
 *
 * Kill conditions: drop the five-word cut and the long-reply case goes red; send
 * an error frame (or anything) on a failed call and the failure cases go red;
 * route the request through onInbound and the "outside the session" case goes
 * red; await the call in the frame loop and the ping case goes red.
 */
import fs from 'fs';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import { log } from '../log.js';
import type { ChannelSetup } from './adapter.js';
import { createNanodeckAdapter, resolveTitleConfig, type NanodeckOptions } from './nanodeck.js';
import { cleanTitle } from './nanodeck-title.js';

let dir: string;
let wss: WebSocketServer;
let socket: ServerSocket;
let frames: Array<Record<string, unknown>>;
let adapter: ReturnType<typeof createNanodeckAdapter>;
let onInbound: ReturnType<typeof vi.fn<ChannelSetup['onInbound']>>;

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A `claude` stand-in: records argv, stdin and env, then runs `body`. */
function fakeClaude(body: string): string {
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls'))}, JSON.stringify({
  argv: process.argv.slice(2), stdin, token: process.env.NANODECK_ADAPTER_TOKEN ?? null,
}) + '\\n');
${body}
`,
    { mode: 0o755 },
  );
  return bin;
}
const says = (reply: string) => fakeClaude(`process.stdout.write(${JSON.stringify(reply)});`);
const calls = (): Array<{ argv: string[]; stdin: string; token: string | null }> =>
  fs.existsSync(path.join(dir, 'calls'))
    ? fs
        .readFileSync(path.join(dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];

async function start(opts: Partial<NanodeckOptions>): Promise<void> {
  adapter = createNanodeckAdapter({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/adapter`,
    token: 'test-token',
    sessionsDir: dir,
    ...opts,
  });
  await adapter.setup({ onInbound, onInboundEvent() {}, onMetadata() {}, onAction() {} });
  await until(() => adapter.isConnected() && socket !== undefined);
}

const request = (id: string, text = 'Mi prepari la lista della spesa per sabato?') =>
  socket.send(JSON.stringify({ type: 'title_request', id, sessionId: 'chat1', text }));
const titles = () => frames.filter((f) => f.type === 'title');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanodeck-title-test-'));
  frames = [];
  socket = undefined as unknown as ServerSocket;
  onInbound = vi.fn<ChannelSetup['onInbound']>();
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (s) => {
    socket = s;
    s.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
});

afterEach(async () => {
  await adapter?.teardown();
  for (const c of wss.clients) c.terminate();
  await new Promise((r) => wss.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('cleanTitle', () => {
  it.each([
    ['Lista spesa per sabato\n', 'Lista spesa per sabato'],
    ['uno due tre quattro cinque sei sette', 'uno due tre quattro cinque'],
    ['uno due tre quattro cinque, sei', 'uno due tre quattro cinque'],
    ['\n**Titolo:** «Lista della spesa».\nSpiegazione', 'Lista della spesa'],
    ['  \n ', ''],
  ])('%j → %j', (reply, title) => expect(cleanTitle(reply)).toBe(title));
});

describe('nanodeck channel: title_request', () => {
  it('answers with the title, from a tool-less call outside the agent session', async () => {
    await start({ claudeBin: says('Lista spesa per sabato\n'), titleModel: 'test-model' });
    request('u1');
    await until(() => titles().length === 1);
    expect(titles()).toEqual([{ type: 'title', id: 'u1', title: 'Lista spesa per sabato' }]);
    expect(onInbound).not.toHaveBeenCalled();

    const [{ argv, stdin, token }] = calls();
    expect(stdin).toBe('<message>\nMi prepari la lista della spesa per sabato?\n</message>');
    expect(argv.join(' ')).not.toContain('lista della spesa');
    expect(argv[argv.indexOf('--model') + 1]).toBe('test-model');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    expect(argv).toEqual(
      expect.arrayContaining(['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']),
    );
    expect(token).toBeNull();
  });

  it('keeps the first five words of a longer reply', async () => {
    await start({ claudeBin: says('uno due tre quattro cinque sei sette') });
    request('u1');
    await until(() => titles().length === 1);
    expect(titles()[0].title).toBe('uno due tre quattro cinque');
  });

  it.each([
    ['exits non-zero', () => fakeClaude(`process.stdout.write('Invalid API key'); process.exit(1);`)],
    ['replies nothing', () => says('\n')],
    ['hangs past the timeout', () => fakeClaude('setInterval(() => {}, 1000);')],
    ['is not installed', () => path.join(dir, 'missing')],
  ])('sends nothing when the CLI %s', async (_name, bin) => {
    const warn = vi.spyOn(log, 'warn');
    await start({ claudeBin: bin(), titleTimeoutMs: 1000 });
    request('u1');
    await until(() => warn.mock.calls.some(([m]) => m === 'Nanodeck: chat title not generated'));
    socket.send(JSON.stringify({ type: 'ping' }));
    await until(() => frames.some((f) => f.type === 'pong'));
    expect(frames.filter((f) => f.type !== 'pong')).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('lista della spesa');
  });

  it('does not hold up other frames, and calls once for a repeated request', async () => {
    const release = path.join(dir, 'release');
    await start({
      claudeBin: fakeClaude(
        `setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { process.stdout.write('Spesa'); process.exit(0); } }, 10);`,
      ),
    });
    request('u1');
    request('u1');
    socket.send(JSON.stringify({ type: 'ping' }));
    await until(() => frames.some((f) => f.type === 'pong'));
    expect(titles()).toEqual([]);
    fs.writeFileSync(release, '');
    await until(() => titles().length === 1);
    expect(calls()).toHaveLength(1);
  });

  it('ignores invalid requests', async () => {
    await start({ claudeBin: says('Spesa') });
    request('bad id!');
    request('u1', '   ');
    request('u2');
    await until(() => titles().length === 1);
    expect(titles()[0].id).toBe('u2');
    expect(calls()).toHaveLength(1);
  });
});

describe('resolveTitleConfig', () => {
  it('defaults to the claude CLI and haiku, and reads the overrides', () => {
    expect(resolveTitleConfig()).toEqual({ claudeBin: 'claude', titleModel: 'haiku' });
    vi.stubEnv('NANODECK_CLAUDE_BIN', '/opt/claude');
    vi.stubEnv('NANODECK_TITLE_MODEL', 'sonnet');
    expect(resolveTitleConfig()).toEqual({ claudeBin: '/opt/claude', titleModel: 'sonnet' });
    vi.unstubAllEnvs();
  });
});
