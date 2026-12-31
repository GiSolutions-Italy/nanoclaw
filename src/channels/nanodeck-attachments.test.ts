/**
 * Nanodeck attachments against a fake bridge: one loopback HTTP server with the
 * WebSocket and the two attachment routes, as on the bridge's adapter port.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

vi.mock('../env.js', () => ({ envValue: () => undefined, readEnvFile: () => ({}) }));

import type { ChannelSetup, InboundMessage, OutboundFile } from './adapter.js';
import { createNanodeckAdapter, PLATFORM_ID } from './nanodeck.js';

const TOKEN = 'test-token';

let server: Server;
let wss: WebSocketServer;
let socket: ServerSocket | null;
let frames: Array<Record<string, any>>;
let inbound: InboundMessage[];
let uploads: Array<{ sessionId: string | null; headers: Record<string, unknown>; body: Buffer }>;
let gets: Array<{ path: string; auth?: string; framesBefore: number }>;
/** Files the fake bridge serves, by path; a number is the status to fail with. */
let stored: Record<string, Buffer | number>;
/** Status of the next uploads; 201 accepts them. */
let uploadStatus: number;
/** Chats the fake bridge answers 404 to. */
let goneChats: string[];
let adapter: ReturnType<typeof createNanodeckAdapter>;

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const sent = (type: string) => frames.filter((f) => f.type === type);

beforeEach(async () => {
  frames = [];
  inbound = [];
  uploads = [];
  gets = [];
  stored = {};
  uploadStatus = 201;
  goneChats = [];
  socket = null;
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://bridge');
    if (req.method === 'GET') {
      gets.push({ path: url.pathname, auth: req.headers.authorization, framesBefore: sent('ack').length });
      const file = stored[url.pathname] ?? 404;
      if (typeof file === 'number') return void res.writeHead(file).end();
      return void res.writeHead(200).end(file);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    uploads.push({ sessionId: url.searchParams.get('sessionId'), headers: req.headers, body: Buffer.concat(chunks) });
    if (goneChats.includes(url.searchParams.get('sessionId')!)) return void res.writeHead(404).end('{"error":"x"}');
    if (uploadStatus !== 201) return void res.writeHead(uploadStatus).end('{"error":"x"}');
    res.writeHead(201).end(JSON.stringify({ id: `att-${uploads.length}` }));
  };
  server = createServer((req, res) => void serve(req, res));
  wss = new WebSocketServer({ server });
  wss.on('connection', (sock) => {
    socket = sock;
    sock.on('message', (d) => frames.push(JSON.parse(d.toString())));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  adapter = createNanodeckAdapter({
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/adapter`,
    token: TOKEN,
  });
  await adapter.setup({
    onInbound: (_platformId: string, _threadId: string | null, message: InboundMessage) => {
      inbound.push(message);
    },
    onInboundEvent() {},
    onMetadata() {},
    onAction() {},
  } as ChannelSetup);
  await until(() => socket !== null && adapter.isConnected());
});

afterEach(async () => {
  await adapter.teardown();
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const userMessage = (id: string, extra: Record<string, unknown>) =>
  socket!.send(
    JSON.stringify({ type: 'user_message', id, timestamp: new Date().toISOString(), sessionId: 'chat1', ...extra }),
  );
const ref = (id: string, name = 'foto.png', mime = 'image/png') => ({
  id,
  name,
  mime,
  size: 3,
  path: `/attachments/${id}`,
});

describe('nanodeck attachments: receiving', () => {
  it('downloads every file with the token, hands them to the host, then acks', async () => {
    stored = { '/attachments/a1': Buffer.from('one'), '/attachments/a2': Buffer.from('two') };
    userMessage('m1', { text: "che cos'è?", attachments: [ref('a1'), ref('a2')] });
    await until(() => sent('ack').length === 1);

    expect(gets).toEqual([
      { path: '/attachments/a1', auth: `Bearer ${TOKEN}`, framesBefore: 0 },
      { path: '/attachments/a2', auth: `Bearer ${TOKEN}`, framesBefore: 0 },
    ]);
    expect(inbound[0].content).toMatchObject({
      text: "che cos'è?",
      attachments: [
        { type: 'image', name: 'foto.png', mimeType: 'image/png', data: Buffer.from('one').toString('base64') },
        { type: 'image', name: 'foto-2.png', data: Buffer.from('two').toString('base64') },
      ],
    });
  });

  it('ignores a placeholder text and keeps the file name inside the inbox', async () => {
    stored = { '/attachments/a1': Buffer.from('one') };
    userMessage('m1', {
      text: '📎 x',
      text_is_placeholder: true,
      attachments: [ref('a1', '../../etc/passwd', 'text/plain')],
    });
    await until(() => inbound.length === 1);
    expect(inbound[0].content).toMatchObject({ text: '', attachments: [{ type: 'file', name: 'passwd' }] });
  });

  it('leaves a failed download un-acked and takes the redelivery', async () => {
    stored = { '/attachments/a1': 500 };
    userMessage('m1', { text: 'ecco', attachments: [ref('a1')] });
    await until(() => gets.length === 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(sent('ack')).toEqual([]);
    expect(inbound).toEqual([]);

    stored = { '/attachments/a1': Buffer.from('one') };
    userMessage('m1', { text: 'ecco', attachments: [ref('a1')] });
    await until(() => sent('ack').length === 1);
    expect(inbound).toHaveLength(1);
  });

  it('passes on the message, saying so, when a file can never be fetched', async () => {
    userMessage('m1', {
      text: 'ecco',
      attachments: [ref('gone'), { name: 'evil.png', path: 'http://elsewhere/x' }],
    });
    await until(() => sent('ack').length === 1);
    expect(inbound[0].content).toMatchObject({
      text: 'ecco\n[attachment not available: foto.png]\n[attachment not available: evil.png]',
    });
    expect(gets.map((g) => g.path)).toEqual(['/attachments/gone']);
  });

  it('keeps the chat in order behind a download', async () => {
    stored = { '/attachments/a1': Buffer.from('one') };
    userMessage('m1', { text: 'prima', attachments: [ref('a1')] });
    userMessage('m2', { text: 'dopo' });
    await until(() => inbound.length === 2);
    expect(inbound.map((m) => m.id)).toEqual(['m1', 'm2']);
  });
});

describe('nanodeck attachments: sending', () => {
  const file = (filename: string, data = 'bytes'): OutboundFile => ({ filename, data: Buffer.from(data) });
  const deliver = (content: object, files?: OutboundFile[], threadId: string | null = 'chat1') =>
    adapter.deliver(PLATFORM_ID, threadId, { kind: 'chat', content, files, deliveryId: 's:1' });

  it('uploads the raw file first, then references its id', async () => {
    await deliver({ text: 'Ecco il report', files: ['report è.pdf'] }, [file('report è.pdf', '%PDF-1')]);
    await until(() => sent('agent_message').length === 1);

    expect(uploads[0].sessionId).toBe('chat1');
    expect(uploads[0].body.toString()).toBe('%PDF-1');
    expect(uploads[0].headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/pdf',
      'x-file-name': encodeURIComponent('report è.pdf'),
    });
    expect(sent('agent_message')[0]).toMatchObject({
      text: 'Ecco il report',
      sessionId: 'chat1',
      attachments: [{ id: 'att-1' }],
    });
  });

  it('sends a file with no text', async () => {
    await deliver({ text: '', files: ['a.png'] }, [file('a.png')]);
    await until(() => sent('agent_message').length === 1);
    expect(sent('agent_message')[0]).toMatchObject({ text: '', attachments: [{ id: 'att-1' }] });
  });

  it('spreads more than five files over several messages', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `${i}.txt`);
    await deliver(
      { text: 'tutti', files: names },
      names.map((n) => file(n)),
    );
    await until(() => sent('agent_message').length === 2);
    expect(sent('agent_message').map((f) => f.attachments.length)).toEqual([5, 1]);
    expect(new Set(sent('agent_message').map((f) => f.id)).size).toBe(2);
  });

  it.each([
    [413, 'file troppo grande'],
    [415, 'formato non supportato'],
    [500, 'caricamento non riuscito'],
  ])('still sends the text when the upload fails with %i', async (status, reason) => {
    uploadStatus = status;
    await deliver({ text: 'Ecco', files: ['a.png'] }, [file('a.png')]);
    await until(() => sent('agent_message').length === 1);
    expect(sent('agent_message')[0].text).toBe(`Ecco\n\n⚠️ File non allegato: a.png (${reason})`);
    expect(sent('agent_message')[0]).not.toHaveProperty('attachments');
  });

  it.each([
    ['dati.json', 'application/json'],
    ['DATI.JSON', 'application/json'],
    ['archivio è.zip', 'application/octet-stream'],
    ['Makefile', 'application/octet-stream'],
    ['a.constructor', 'application/octet-stream'],
  ])('uploads %s as %s', async (name, mime) => {
    await deliver({ text: 'Ecco', files: [name] }, [file(name)]);
    await until(() => sent('agent_message').length === 1);
    expect(uploads[0].headers).toMatchObject({ 'content-type': mime, 'x-file-name': encodeURIComponent(name) });
    expect(sent('agent_message')[0]).toMatchObject({ text: 'Ecco', attachments: [{ id: 'att-1' }] });
  });

  it('keeps the note when a bridge refuses an unknown format', async () => {
    uploadStatus = 415;
    await deliver({ text: 'Ecco', files: ['a.zip'] }, [file('a.zip')]);
    await until(() => sent('agent_message').length === 1);
    expect(uploads).toHaveLength(1);
    expect(sent('agent_message')[0].text).toBe('Ecco\n\n⚠️ File non allegato: a.zip (formato non supportato)');
    expect(sent('agent_message')[0]).not.toHaveProperty('attachments');
  });

  it('names what cannot be uploaded at all: empty, too large, unreadable file', async () => {
    const huge = { filename: 'enorme.zip', data: Buffer.alloc(100 * 1024 * 1024 + 1) };
    await deliver({ text: 'x', files: ['vuoto', 'enorme.zip', 'sparito.png'] }, [file('vuoto', ''), huge]);
    await until(() => sent('agent_message').length === 1);
    expect(uploads).toEqual([]);
    expect(sent('agent_message')[0].text).toBe(
      'x\n\n⚠️ File non allegato: vuoto (file vuoto)\n⚠️ File non allegato: enorme.zip (file troppo grande)\n⚠️ File non allegato: sparito.png (file non leggibile)',
    );
  });

  // Scheduled tasks, and conversations on other channels, send with no thread.
  it.each([null, 'system:tasks:t1'])('attaches a file sent with thread %s to the latest chat', async (threadId) => {
    userMessage('m1', { text: 'ciao' });
    await until(() => inbound.length === 1);
    await deliver({ text: 'Ecco', files: ['a.png'] }, [file('a.png')], threadId);
    await until(() => sent('agent_message').length === 1);
    expect(uploads.map((u) => u.sessionId)).toEqual(['chat1']);
    expect(sent('agent_message')[0]).toMatchObject({
      text: 'Ecco',
      sessionId: 'chat1',
      attachments: [{ id: 'att-1' }],
    });
  });

  it('moves on from a deleted chat, and keeps every file and message in the one that took them', async () => {
    userMessage('m1', { text: 'ciao', sessionId: 'older' });
    userMessage('m2', { text: 'ciao', sessionId: 'deleted' });
    await until(() => inbound.length === 2);
    goneChats = ['deleted'];
    await deliver({ files: ['a.png', 'b.png'] }, [file('a.png'), file('b.png')], null);
    await until(() => sent('agent_message').length === 1);
    expect(uploads.map((u) => u.sessionId)).toEqual(['deleted', 'older', 'older']);
    expect(sent('agent_message')[0]).toMatchObject({
      sessionId: 'older',
      attachments: [{ id: 'att-2' }, { id: 'att-3' }],
    });
  });

  it('falls back to the mirror chat when no other chat is known', async () => {
    await deliver({ files: ['a.png'] }, [file('a.png')], null);
    await until(() => sent('agent_message').length === 1);
    expect(sent('agent_message')[0]).toMatchObject({ sessionId: 'telegram-mirror', attachments: [{ id: 'att-1' }] });
  });

  it('does not move a reply out of its own chat', async () => {
    goneChats = ['chat1'];
    await deliver({ text: 'Ecco', files: ['a.png'] }, [file('a.png')]);
    await until(() => sent('agent_message').length === 1);
    expect(uploads.map((u) => u.sessionId)).toEqual(['chat1']);
    expect(sent('agent_message')[0]).toMatchObject({
      text: 'Ecco\n\n⚠️ File non allegato: a.png (caricamento non riuscito)',
      sessionId: 'chat1',
    });
  });

  it('uploads mirrored files to the mirror chat, keeping the order of the lines', async () => {
    const first = adapter.sendMirror({
      id: 'tg-1',
      role: 'agent',
      text: '',
      ts: 1,
      files: [file('a.png')],
      declaredFiles: ['a.png'],
    });
    const second = adapter.sendMirror({ id: 'tg-2', role: 'user', text: 'poi', ts: 2 });
    expect(await Promise.all([first, second])).toEqual([true, true]);
    await until(() => sent('mirror_message').length === 2);
    expect(uploads[0].sessionId).toBe('telegram-mirror');
    expect(sent('mirror_message')[0]).toMatchObject({ id: 'tg-1', text: '', attachments: [{ id: 'att-1' }] });
    expect(sent('mirror_message')[1]).toMatchObject({ id: 'tg-2', text: 'poi' });
  });
});
