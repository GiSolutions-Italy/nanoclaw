# Nanodeck channel

Nanodeck is a private web chat UI (repo `GiSolutions-Italy/nanodeck`). Its bridge
exposes a WebSocket endpoint that NanoClaw **dials out to**; the adapter lives in
`src/channels/nanodeck.ts` and speaks the bridge↔adapter protocol v1
(`docs/PROTOCOL.md` in the nanodeck repo).

It is a single-user channel: one private chat (`platform_id` = `main`), every
inbound message attributed to `nanodeck:gianluca`. Text and inbound voice notes
are supported; `attachment`, `choice`, `card` and `voice` frame types, and
non-text agent output, are ignored (debug log only).

## Configuration

Add to `.env` (or the service environment). If either variable is missing the
channel stays disabled, silently — nothing else changes.

```
NANODECK_ADAPTER_URL=ws://192.168.178.15:8788/ws/adapter
NANODECK_ADAPTER_TOKEN=<same value as the bridge's adapter token>
```

The token is sent only as `Authorization: Bearer <token>`; it is never logged
(logs carry the bridge `host:port` only). Use `wss://` if the link leaves a
trusted network.

The adapter reconnects automatically (exponential backoff 1s → 30s with jitter,
reset after a connection stays up 10s) and keeps a JSON `ping`/`pong` heartbeat.
Inbound `user_message`s are deduplicated by `id` (the bridge delivers at least
once) and acked once the host has accepted them; if the host rejects one it is
left un-acked and the bridge redelivers it. While the bridge is unreachable,
replies stay queued on the host's normal delivery retry path.

## Voice notes

A `user_message` with `kind: "voice"` (no `kind` means text) is handled as follows:

1. The adapter acks it at once and ignores redeliveries of the same `id`.
2. It downloads `audio_path` (`/voice/<id>`) from the same host and port as the
   WebSocket, with the same Bearer token (10 MB max, 30 s timeout).
3. It runs `node <script> <audio file>` **on the host** (120 s timeout). The
   script must print the transcript, and nothing else, on stdout.
4. It sends `transcript {id, text}` or `transcript_error {id, error}`.
5. The agent gets `[voice: <transcript>]` plus the audio saved in its inbox
   (`nanodeck-voice-<id>.webm|ogg|m4a`). If transcription fails it gets the file
   reference; if the download fails it gets a note saying so.

Later messages of the same chat wait for the voice note, so order is kept; other
chats are not held up. A voice note is acked before processing, so one still in
progress when the host stops is lost: send it again.

```
NANODECK_TRANSCRIBE_SCRIPT=/path/on/the/host/transcribe.mjs
VOICE_RETENTION_DAYS=5
```

**Set `NANODECK_TRANSCRIBE_SCRIPT`.** The default,
`/workspace/agent/tools/transcribe.mjs`, is a path inside an agent container and
normally does not exist on the host; until the variable points to a real file,
every voice note ends in `transcript_error` (the agent still receives the audio).
The script runs with the host's environment (minus the adapter token), outside
the container and its credential gateway, so it needs its own way to reach its
transcription engine. Variables that are only in `.env` are not in that
environment.

Do not point it into `groups/<folder>/`: agents can write there, so the host
would run code an agent can change. Copy the script somewhere only you can edit.

`VOICE_RETENTION_DAYS` (default 5, `0` = never) expires the `nanodeck-voice-*`
files in session inboxes, at startup and every 6 hours. The transcript stays in
the session history. The bridge expires its own copies.

## Parallel chats

The bridge may add `sessionId` (the Nanodeck chat id) to a `user_message`. The
adapter uses it as the message's thread id, and sends it back as `sessionId` on
the `agent_message`s of that thread. With a `per-thread` wiring, each chat has
its own agent session and container, so chats work in parallel. The router
forces `per-thread` only in group chats; Nanodeck is a DM, so the wiring's
`session_mode` must say it.

Without a `sessionId`, the message has no thread and lands in one threadless
session, as before, and the reply carries no `sessionId`. The same applies to
messages the agent sends to Nanodeck from elsewhere (a scheduled task, a
Telegram conversation): the bridge picks the chat. The adapter sends no
`status` frames (optional in the protocol; the bridge derives them).

Do **not** use `session_mode agent-shared` for Nanodeck: it puts every chat in
one session. Keep the Telegram wiring off `agent-shared` too: such a wiring
joins the agent group's most recently created session, which would be one of the
Nanodeck chats.

Chats are separate sessions, not sealed off from each other: they share the
agent group's memory files, and recent messages from sibling chats are copied in
as silent context (NanoClaw's cross-session context).

## Concurrency limit

There is **no limit** on parallel sessions: `NANODECK_MAX_PARALLEL_SESSIONS` is
not implemented (setting it does nothing), and NanoClaw v2 has no global cap on
running containers that it could reuse or that you could configure instead.
Each chat in use has its own container, which stays up after replying until the
idle ceiling stops it (30 minutes by default,
`NANOCLAW_ABSOLUTE_CEILING_MS`). To bound what each one consumes, set in `.env`
(applies to every agent container, not only Nanodeck's):

```
CONTAINER_CPU_LIMIT=2
CONTAINER_MEMORY_LIMIT=4g
```

## Wiring it to the Nano agent group, next to Telegram

These are the steps to run by hand — nothing here is executed by the code.
Telegram's wiring is not touched.

1. Set the two env vars above, then restart the host: `bash setup/lib/restart.sh`.
   Check `logs/nanoclaw.log` for `Nanodeck: connected`.
2. Find the Nano agent group id: `ncl groups list`.
3. Create the messaging group for the chat (once):
   ```bash
   ncl messaging-groups create --channel-type nanodeck --platform-id main --name "Nanodeck"
   ```
   Adapter defaults apply (DM, `pattern` `.` — every message engages the agent,
   senders trusted because the socket is token-authenticated).
4. Wire it to the same agent group Telegram uses, with one session per chat:
   ```bash
   ncl wirings create --messaging-group-id <nanodeck-mg-id> --agent-group-id <nano-ag-id> --session-mode per-thread --threads true
   ```
   Both values are also the channel's declared defaults, so omitting the flags
   gives the same wiring.

   **Already wired?** An existing wiring keeps its stored mode. Switch it:
   ```bash
   ncl wirings list
   ncl wirings update <nanodeck-wiring-id> --session-mode per-thread --threads true
   ```
   Left on `shared`, all chats use one session, and messages from two chats
   handled in the same turn get a reply in only one of them.

5. Optional — let the agent address Nanodeck explicitly (e.g. scheduled tasks):
   ```bash
   ncl destinations add --agent-group-id <nano-ag-id> --local-name nanodeck --target-type channel --target-id <nanodeck-mg-id>
   ```

Verify with `ncl wirings list` and by sending a message from the web UI.

## Tests

`pnpm exec vitest run src/channels/nanodeck.test.ts` — runs the adapter against a
fake `ws` bridge: Bearer header, ack, dedup, reconnection, disabled-when-unset.
`src/channels/nanodeck-voice.test.ts` covers voice notes and audio expiry.
