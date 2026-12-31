/**
 * File attachments for the Nanodeck channel (section "Allegati" of the bridge
 * protocol): fetch what the user attached, upload what the agent sends back.
 * Frames only carry references; the bytes travel over HTTP on the adapter port.
 */
import path from 'path';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { log } from '../log.js';
import type { OutboundFile } from './adapter.js';

/** Protocol limit per message. */
export const MAX_ATTACHMENTS = 5;
/** The highest ATTACHMENT_MAX_MB a bridge accepts; its own limit (default 10) is the one enforced. */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_NAME_BYTES = 200;
const DOWNLOAD_PATH_RE = /^\/attachments\/[A-Za-z0-9_-]{1,64}$/;

/**
 * Content type by extension. Any other file goes as application/octet-stream:
 * the bridge decides what it accepts.
 */
const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  webm: 'audio/webm',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

export interface BridgeAccess {
  wsUrl: string;
  token: string;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Same host and port as the WebSocket. */
function bridgeUrl(wsUrl: string, route: string): URL {
  const base = new URL(wsUrl);
  return new URL(route, `${base.protocol === 'wss:' ? 'https:' : 'http:'}//${base.host}`);
}

/** A name that is safe as a file name, unique among `taken`. */
function inboxName(raw: unknown, taken: Set<string>): string {
  let name = (typeof raw === 'string' ? raw : '')
    .split(/[/\\]/)
    .pop()!
    .replace(/\p{Cc}/gu, '')
    .trim();
  if (!isSafeAttachmentName(name)) name = 'allegato';
  const ext = path.extname(name).slice(0, 16);
  let stem = name.slice(0, name.length - path.extname(name).length);
  while (Buffer.byteLength(stem + ext) > MAX_NAME_BYTES) stem = Array.from(stem).slice(0, -1).join('');
  let unique = stem + ext;
  for (let i = 2; taken.has(unique.toLowerCase()); i++) unique = `${stem}-${i}${ext}`;
  taken.add(unique.toLowerCase());
  return unique;
}

/** A download that would fail the same way on every retry. */
class Unavailable extends Error {}

async function download(route: unknown, access: BridgeAccess): Promise<Buffer> {
  // A strict shape, so a frame can never point the token at another host or route.
  if (typeof route !== 'string' || !DOWNLOAD_PATH_RE.test(route)) throw new Unavailable('invalid path');
  const res = await fetch(bridgeUrl(access.wsUrl, route), {
    headers: { Authorization: `Bearer ${access.token}` },
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(access.timeoutMs), access.signal]),
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    if (res.status === 404) throw new Unavailable('not found');
    throw new Error(`attachment download failed (HTTP ${res.status})`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_ATTACHMENT_BYTES) throw new Unavailable('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Download a `user_message`'s attachments as host inbound attachments (the host
 * saves `data` into the session inbox and shows the agent the path).
 *
 * Throws on a failure worth retrying, so the message stays un-acked. A file that
 * can never be fetched is listed in `missing` instead.
 */
export async function downloadAttachments(
  refs: unknown[],
  access: BridgeAccess,
): Promise<{ attachments: Record<string, unknown>[]; missing: string[] }> {
  const attachments: Record<string, unknown>[] = [];
  const missing: string[] = [];
  const taken = new Set<string>();
  for (const [index, ref] of refs.entries()) {
    const { name, mime, path: route } = (ref ?? {}) as Record<string, unknown>;
    const fileName = inboxName(name, taken);
    if (index >= MAX_ATTACHMENTS) {
      missing.push(fileName);
      continue;
    }
    try {
      const data = await download(route, access);
      const mimeType = typeof mime === 'string' ? mime : 'application/octet-stream';
      const kind = mimeType.split('/')[0];
      attachments.push({
        type: kind === 'image' || kind === 'audio' ? kind : 'file',
        name: fileName,
        mimeType,
        size: data.length,
        data: data.toString('base64'),
      });
    } catch (err) {
      if (!(err instanceof Unavailable)) throw err;
      log.warn('Nanodeck: attachment not available', { reason: err.message });
      missing.push(fileName);
    }
  }
  return { attachments, missing };
}

/** Why a file was not attached, in the words shown to the user. */
class NotAttached extends Error {}

/** The bridge does not have the chat the file was uploaded to (deleted, typically). */
class ChatGone extends NotAttached {}

const UPLOAD_REFUSALS: Record<number, string> = {
  413: 'file troppo grande',
  415: 'formato non supportato',
};

async function upload(file: OutboundFile, sessionId: string, access: BridgeAccess): Promise<string> {
  const ext = path.extname(file.filename).slice(1).toLowerCase();
  // Own keys only: an extension such as `.constructor` is just unknown.
  const mime = Object.hasOwn(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : 'application/octet-stream';
  if (file.data.length === 0) throw new NotAttached('file vuoto');
  if (file.data.length > MAX_ATTACHMENT_BYTES) throw new NotAttached('file troppo grande');
  const url = bridgeUrl(access.wsUrl, '/attachments');
  url.searchParams.set('sessionId', sessionId);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${access.token}`,
      'Content-Type': mime,
      'X-File-Name': encodeURIComponent(file.filename),
    },
    body: new Uint8Array(file.data),
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(access.timeoutMs), access.signal]),
  });
  if (res.status !== 201) {
    await res.body?.cancel();
    log.warn('Nanodeck: attachment upload refused', { status: res.status });
    if (res.status === 404) throw new ChatGone('caricamento non riuscito');
    throw new NotAttached(UPLOAD_REFUSALS[res.status] ?? 'caricamento non riuscito');
  }
  const { id } = (await res.json()) as { id?: unknown };
  if (typeof id !== 'string' || !id) throw new NotAttached('caricamento non riuscito');
  return id;
}

/**
 * Upload the agent's files to one chat: the first of `chats` the bridge has.
 * A file can only be referenced from the chat it was uploaded to, so the
 * returned `sessionId` is where the message carrying `ids` must go (null when
 * nothing was uploaded).
 *
 * Never throws: what could not be attached comes back as `note`, to be sent with
 * the text. `declared` are the names the agent's message lists; one with no file
 * (the host could not read it) is reported too.
 */
export async function uploadAttachments(
  files: OutboundFile[],
  declared: unknown,
  chats: string[],
  access: BridgeAccess,
): Promise<{ ids: string[]; note: string; sessionId: string | null }> {
  const ids: string[] = [];
  const failures: string[] = [];
  const fail = (name: string, reason: string) => failures.push(`⚠️ File non allegato: ${name} (${reason})`);
  let next = 0;
  for (const file of files) {
    for (;;) {
      try {
        if (next >= chats.length) throw new NotAttached('nessuna chat di destinazione');
        ids.push(await upload(file, chats[next], access));
      } catch (err) {
        // Move on only while nothing is uploaded: one message, one chat.
        if (err instanceof ChatGone && !ids.length && next < chats.length - 1) {
          next++;
          continue;
        }
        if (!(err instanceof NotAttached)) log.warn('Nanodeck: attachment upload failed', { err });
        fail(file.filename, err instanceof NotAttached ? err.message : 'caricamento non riuscito');
      }
      break;
    }
  }
  for (const name of Array.isArray(declared) ? declared : []) {
    if (typeof name === 'string' && !files.some((f) => f.filename === name)) fail(name, 'file non leggibile');
  }
  return { ids, note: failures.join('\n'), sessionId: ids.length ? chats[next] : null };
}
