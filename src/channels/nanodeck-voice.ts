/**
 * Voice notes for the Nanodeck channel: fetch the audio from the bridge, run the
 * transcription script, and expire the copies saved in session inboxes.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { log } from '../log.js';

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TRANSCRIBE_SCRIPT = '/workspace/agent/tools/transcribe.mjs';
export const DEFAULT_RETENTION_DAYS = 5;
/** Marks the inbox files this channel owns; the retention sweep touches nothing else. */
const FILE_PREFIX = 'nanodeck-voice-';

const AUDIO_PATH_RE = /^\/voice\/[A-Za-z0-9_-]{1,64}$/;
const EXTENSIONS: Record<string, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' };

/** An error whose message is fixed text, safe to send to the bridge and to log. */
export class VoiceError extends Error {}

export function voiceMime(mime: unknown): string | null {
  if (typeof mime !== 'string') return null;
  const clean = mime.split(';')[0].trim().toLowerCase();
  return clean in EXTENSIONS ? clean : null;
}

export function voiceFileName(id: string, mime: string): string {
  return `${FILE_PREFIX}${id}.${EXTENSIONS[mime]}`;
}

/** GET the audio from the bridge's adapter port: same host and port as the WebSocket. */
export async function downloadVoice(opts: {
  wsUrl: string;
  token: string;
  audioPath: unknown;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<Buffer> {
  // A strict shape, so a frame can never point the token at another host or route.
  if (typeof opts.audioPath !== 'string' || !AUDIO_PATH_RE.test(opts.audioPath)) {
    throw new VoiceError('invalid audio path');
  }
  const base = new URL(opts.wsUrl);
  const url = new URL(opts.audioPath, `${base.protocol === 'wss:' ? 'https:' : 'http:'}//${base.host}`);
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${opts.token}` },
      redirect: 'error',
      signal: AbortSignal.any([timeout, opts.signal]),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new VoiceError(`audio download failed (HTTP ${res.status})`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    // Counted while streaming: Content-Length may be absent or wrong.
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_VOICE_BYTES) throw new VoiceError('audio too large');
      chunks.push(chunk);
    }
    if (size === 0) throw new VoiceError('audio is empty');
    return Buffer.concat(chunks);
  } catch (err) {
    if (err instanceof VoiceError) throw err;
    throw new VoiceError(timeout.aborted ? 'audio download timed out' : 'audio download failed');
  }
}

/** Run `node <script> <audio file>`; its stdout is the transcript. */
export async function transcribeVoice(opts: {
  script: string;
  audio: Buffer;
  fileName: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<string> {
  if (!fs.existsSync(opts.script)) throw new VoiceError('transcription script not found');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nanodeck-voice-'));
  try {
    const file = path.join(dir, opts.fileName);
    await fs.promises.writeFile(file, opts.audio, { mode: 0o600 });
    const env = { ...process.env };
    delete env.NANODECK_ADAPTER_TOKEN;
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [opts.script, file],
        { env, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, signal: opts.signal },
        (err, out) => {
          if (!err) return resolve(out);
          // The script's stderr is not forwarded: it may echo credentials.
          reject(new VoiceError(err.killed ? 'transcription timed out' : 'transcription failed'));
        },
      );
    });
    const text = stdout.trim();
    if (!text) throw new VoiceError('transcription was empty');
    return text;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** Real subdirectories only: inboxes are agent-writable, so symlinks are never followed. */
async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** Delete voice files older than `days` from every session inbox. 0 keeps them forever. */
export async function sweepVoiceFiles(sessionsDir: string, days: number, now = Date.now()): Promise<void> {
  if (days <= 0) return;
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  for (const group of await subdirs(sessionsDir)) {
    for (const session of await subdirs(group)) {
      // `inbox` itself must be a real directory too, hence the listing of the session.
      const inbox = (await subdirs(session)).find((d) => path.basename(d) === 'inbox');
      if (!inbox) continue;
      for (const message of await subdirs(inbox)) {
        for (const name of await fs.promises.readdir(message).catch(() => [])) {
          if (!name.startsWith(FILE_PREFIX)) continue;
          const file = path.join(message, name);
          try {
            const stat = await fs.promises.lstat(file);
            if (stat.isFile() && stat.mtimeMs < cutoff) await fs.promises.unlink(file);
          } catch (err) {
            log.debug('Nanodeck: could not expire voice file', { file, err });
          }
        }
      }
    }
  }
}
