/**
 * Nanodeck voice notes against a fake bridge: one loopback port serving both the
 * WebSocket and GET /voice/<id>, with real child processes as transcribers.
 */
import fs from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import type { ChannelSetup, InboundMessage } from './adapter.js';
import { sweepVoiceFiles } from './nanodeck-voice.js';
import { createNanodeckAdapter, resolveVoiceConfig, type NanodeckOptions } from './nanodeck.js';

const TOKEN = 'voice-token';
const AUDIO = Buffer.from('fake-opus-bytes');

let tmp: string;
let http: Server;
let wss: WebSocketServer;
let url: string;
let frames: Array<Record<string, unknown>>;
let requests: Array<{ path?: string; auth?: string }>;
let inbound: InboundMessage[];
let audioHandler: 'ok' | 'missing' | 'hang';
let adapter: ReturnType<typeof createNanodeckAdapter> | undefined;

const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanodeck-voice-test-'));
  frames = [];
  requests = [];
  inbound = [];
  audioHandler = 'ok';
  http = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    if (audioHandler === 'hang') return;
    if (audioHandler === 'missing') return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'audio/webm' }).end(AUDIO);
  });
  wss = new WebSocketServer({ server: http });
  wss.on('connection', (sock) => sock.on('message', (d) => frames.push(JSON.parse(d.toString()))));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/adapter`;
});

afterEach(async () => {
  await adapter?.teardown();
  adapter = undefined;
  for (const c of wss.clients) c.terminate();
  wss.close();
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function script(body: string): string {
  const file = path.join(tmp, 'transcribe.mjs');
  fs.writeFileSync(file, `import fs from 'fs';\n${body}`);
  return file;
}
const echo = () => script(`console.log('ciao da ' + fs.readFileSync(process.argv[2], 'utf8'));`);

async function start(opts: Partial<NanodeckOptions> = {}): Promise<void> {
  adapter = createNanodeckAdapter({
    url,
    token: TOKEN,
    sessionsDir: tmp,
    ...opts,
    transcribeScript: opts.transcribeScript ?? echo(),
  });
  const setup: ChannelSetup = {
    onInbound: (_p, _t, msg) => void inbound.push(msg),
    onInboundEvent() {},
    onMetadata() {},
    onAction() {},
  };
  await adapter.setup(setup);
  await until(() => adapter!.isConnected() && wss.clients.size === 1);
}

const send = (frame: Record<string, unknown>) => {
  for (const c of wss.clients) c.send(JSON.stringify(frame));
};
const voice = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'user_message',
  id,
  timestamp: '2026-01-31T10:15:00.000Z',
  sessionId: 'chat-a',
  kind: 'voice',
  text: '',
  duration_ms: 1200,
  mime: 'audio/webm;codecs=opus',
  audio_path: `/voice/${id}`,
  ...extra,
});
const content = (i: number) => inbound[i].content as { text: string; attachments?: Array<Record<string, unknown>> };

describe('nanodeck channel: voice notes', () => {
  it('acks, downloads with the Bearer token, transcribes and forwards text plus audio', async () => {
    await start();
    send(voice('v1'));
    await until(() => inbound.length === 1);
    expect(requests).toEqual([{ path: '/voice/v1', auth: `Bearer ${TOKEN}` }]);
    await until(() => frames.some((f) => f.type === 'transcript'));
    expect(frames.map((f) => f.type)).toEqual(['ack', 'transcript']);
    expect(frames[1]).toEqual({ type: 'transcript', id: 'v1', text: 'ciao da fake-opus-bytes' });
    expect(content(0).text).toBe('[voice: ciao da fake-opus-bytes]');
    expect(content(0).attachments).toEqual([
      {
        type: 'voice',
        isVoiceNote: true,
        name: 'nanodeck-voice-v1.webm',
        mimeType: 'audio/webm',
        size: AUDIO.length,
        data: AUDIO.toString('base64'),
      },
    ]);
  });

  it('dedups by id, during processing and after', async () => {
    await start();
    send(voice('v1'));
    send(voice('v1'));
    await until(() => inbound.length === 1);
    send(voice('v1'));
    await until(() => frames.filter((f) => f.type === 'ack').length === 3);
    expect(inbound).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['failing', 'process.exit(1);', {}, 'transcription failed'],
    ['silent', '', {}, 'transcription was empty'],
    ['hanging', 'setInterval(() => {}, 1000);', { transcribeTimeoutMs: 300 }, 'transcription timed out'],
  ])('reports a %s transcriber and still hands over the file', async (_name, body, opts, error) => {
    await start({ transcribeScript: script(body), ...opts });
    send(voice('v1'));
    await until(() => inbound.length === 1 && frames.length === 2);
    expect(frames[1]).toEqual({ type: 'transcript_error', id: 'v1', error });
    expect(content(0).text).toContain('transcription failed');
    expect(content(0).attachments).toHaveLength(1);
  });

  it('reports a missing script', async () => {
    await start({ transcribeScript: path.join(tmp, 'nope.mjs') });
    send(voice('v1'));
    await until(() => frames.length === 2);
    expect(frames[1]).toMatchObject({ type: 'transcript_error', error: 'transcription script not found' });
  });

  it.each([
    ['missing' as const, 'audio download failed (HTTP 404)'],
    ['hang' as const, 'audio download timed out'],
  ])('reports a download that is %s', async (mode, error) => {
    audioHandler = mode;
    await start({ downloadTimeoutMs: 200 });
    send(voice('v1'));
    await until(() => inbound.length === 1 && frames.length === 2);
    expect(frames[1]).toEqual({ type: 'transcript_error', id: 'v1', error });
    expect(content(0)).toMatchObject({ text: '[voice: the audio could not be retrieved]' });
    expect(content(0).attachments).toBeUndefined();
  });

  it('never sends the token to a path outside /voice/', async () => {
    await start();
    send(voice('v1', { audio_path: '//evil.example/voice/v1' }));
    await until(() => frames.length === 2);
    expect(frames[1]).toMatchObject({ error: 'invalid audio path' });
    expect(requests).toHaveLength(0);
  });

  it('keeps order within a chat without holding up other chats', async () => {
    await start({ transcribeScript: script(`setTimeout(() => console.log('lento'), 500);`) });
    send(voice('v1'));
    send({ type: 'user_message', id: 't1', sessionId: 'chat-a', text: 'dopo il vocale' });
    send({ type: 'user_message', id: 't2', sessionId: 'chat-b', kind: 'text', text: 'altra chat' });
    await until(() => inbound.length === 3);
    expect(inbound.map((m) => m.id)).toEqual(['t2', 'v1', 't1']);
  });

  it('sends the transcript after a reconnect', async () => {
    await start({
      transcribeScript: script(`setTimeout(() => console.log('ok'), 500);`),
      initialBackoffMs: 800,
    });
    send(voice('v1'));
    await until(() => frames.length === 1);
    for (const c of wss.clients) c.terminate();
    await until(() => frames.some((f) => f.type === 'transcript'));
  });
});

describe('nanodeck voice retention', () => {
  const DAY = 24 * 60 * 60 * 1000;
  function inboxFile(name: string, ageDays: number): string {
    const file = path.join(tmp, 'ag', 'sess', 'inbox', 'msg', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    const when = new Date(Date.now() - ageDays * DAY);
    fs.utimesSync(file, when, when);
    return file;
  }

  it('deletes only expired Nanodeck voice files', async () => {
    const old = inboxFile('nanodeck-voice-a.webm', 6);
    const recent = inboxFile('nanodeck-voice-b.webm', 4);
    const other = inboxFile('photo.jpg', 30);
    await sweepVoiceFiles(tmp, 5);
    expect([old, recent, other].map((f) => fs.existsSync(f))).toEqual([false, true, true]);
  });

  it('keeps everything with 0 days', async () => {
    const old = inboxFile('nanodeck-voice-a.webm', 400);
    await sweepVoiceFiles(tmp, 0);
    expect(fs.existsSync(old)).toBe(true);
  });

  it('does not follow a symlinked inbox', async () => {
    // The target sits outside the sessions tree and is reachable only through the link.
    const outside = inboxFile('nanodeck-voice-a.webm', 30);
    const sessions = path.join(tmp, 'sessions');
    fs.mkdirSync(path.join(sessions, 'ag', 'sess'), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'ag', 'sess', 'inbox'), path.join(sessions, 'ag', 'sess', 'inbox'));
    await sweepVoiceFiles(sessions, 5);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('defaults to 5 days, honours 0, and ignores junk', () => {
    expect(resolveVoiceConfig().voiceRetentionDays).toBe(5);
    for (const [value, days] of [
      ['0', 0],
      ['12', 12],
      ['-1', 5],
      ['abc', 5],
    ] as const) {
      process.env.VOICE_RETENTION_DAYS = value;
      expect(resolveVoiceConfig().voiceRetentionDays).toBe(days);
    }
    delete process.env.VOICE_RETENTION_DAYS;
  });
});
