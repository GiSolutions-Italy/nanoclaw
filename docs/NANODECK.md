# Nanodeck: local changes of this fork

This fork (`GiSolutions-Italy/nanoclaw`) adds the following to upstream NanoClaw
(base: upstream commit `eab51591`, version 2026.11.0):

| Change | Files |
|--------|-------|
| Nanodeck web channel adapter | `src/channels/nanodeck.ts`, one import in `src/channels/index.ts` |
| One agent session per Nanodeck chat | `src/channels/nanodeck.ts` |
| Inbound voice notes | `src/channels/nanodeck-voice.ts` |
| Questions and approval cards with buttons | `src/channels/nanodeck.ts`, `src/channels/nanodeck-cards.ts` |
| Telegram mirror module | `src/modules/telegram-mirror/`, one import in `src/modules/index.ts` |
| Dependencies | `ws`, `@types/ws` (`package.json`, `pnpm-lock.yaml`) |
| Tests | `src/channels/nanodeck*.test.ts`, `src/modules/telegram-mirror/index.test.ts` |

## Nanodeck channel

Nanodeck is a private web chat UI (repo `GiSolutions-Italy/nanodeck`). Its bridge
exposes a WebSocket endpoint that NanoClaw **dials out to**; the adapter lives in
`src/channels/nanodeck.ts` and speaks the bridge↔adapter protocol v1
(`docs/PROTOCOL.md` in the nanodeck repo).

It is a single-user channel: one private chat (`platform_id` = `main`), every
inbound message attributed to `nanodeck:gianluca`. Text, inbound voice notes,
agent questions and approval cards are supported; `attachment`, `choice`, `card`
and `voice` frame types, and other non-text agent output (such as `send_card`
display cards), are ignored (debug log only).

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

## Questions and approvals

An agent's `ask_user_question` and the host's approval cards are sent as
`ask_card`; the button pressed comes back as `ask_response` and follows the same
host path as a Telegram button (`onAction`), with the same authorization checks.

| `ask_card` field | Value |
|------------------|-------|
| `id` | The question or approval id; `ask_response` returns it |
| `chatId` | The Nanodeck chat (thread) the card belongs to, or `main` when it has none |
| `kind` | `question` for cards an agent asks, `approval` for cards the host builds |
| `title`, `text` | Card heading and body |
| `options` | `[{label, value}]` |
| `timeoutSec` | Only if the payload carries one; no current producer sets it |

- An approval that has `approve` and `reject` shows exactly **Approve** and
  **Reject**; "Reject with reason…" is not offered. Other host cards (channel
  registration) keep their own options.
- The same `id` can arrive again with new options (channel registration's
  "choose an agent" step): replace the card.
- There is no frame to update a card. When the host would redraw one (gateway
  approval decided or timed out), it sends `<title>: <resolution>` as an
  `agent_message`. A refused answer, or one to a request that no longer exists,
  also gets a short `agent_message`. Other expiries (a question the agent stopped
  waiting for) send nothing.
- `ask_response` is not acked and cards are not queued for replay: a press made
  while the link is down must be repeated, if the bridge does not resend it.
- A card that cannot be sent because the bridge is down is treated like any
  failed delivery: agent questions are retried; host approval requests fail and
  the agent is told.

### Who receives approval cards

Questions go to the chat the agent is talking in. **Approval cards go to an
approver**: the host picks an owner or admin, preferring one on the same channel
as the conversation that asked. So for approvals raised from Nanodeck chats to
show up in Nanodeck, `nanodeck:gianluca` needs a role (the user exists after the
first message from the web UI):

```bash
ncl roles grant --user nanodeck:gianluca --role owner
```

Use `--role admin --group <nano-ag-id>` to limit it to one agent group. Without
the role, approvals keep going to the other approvers (e.g. on Telegram).
An approval raised elsewhere reaches Nanodeck only if no approver on that
channel (or earlier in the list) is reachable.

The card lands in the requesting chat when the approval comes from a Nanodeck
chat; gateway (credential) approvals and approvals from other channels use
`chatId: main`.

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

## Telegram mirror

`src/modules/telegram-mirror/` mirrors one private Telegram chat to Nanodeck and
back. It has no settings of its own.

**Which chat.** A wired Telegram DM (not a group), preferring the owner's, then
the default bot instance, then the oldest. Nothing else reaches Nanodeck.

**Telegram → Nanodeck.** Inbound messages that the router does not drop, and the
agent's delivered replies, are sent as `mirror_message` frames (`role` `user` or
`agent`). The module only observes: routing and delivery are unchanged.

**Nanodeck → Telegram.** A `user_message` with `sessionId: "telegram-mirror"` is
posted to the Telegram chat as `[Nanodeck] <text>` and then routed as a Telegram
inbound message from that user. The agent answers in Telegram, in the Telegram
session, and the reply is mirrored back. If there is no wired Telegram DM, or the
echo fails, the message is left un-acked and the bridge redelivers it.

**Limits.**

- Best effort: mirror frames produced while the bridge is down are lost.
- Only text is mirrored. Files, edits and reactions are not.
- A voice note sent from Nanodeck into this chat reaches Telegram as the
  `[voice: …]` text; the audio goes to the agent, not to the Telegram chat.
- With Nanodeck disabled the module does nothing.

## Protocol frames

JSON text frames over the WebSocket (bridge↔adapter protocol v1). `mirror_message`
is defined in `src/modules/telegram-mirror/bridge.ts`.

| Direction | Frame | Meaning |
|-----------|-------|---------|
| bridge → adapter | `user_message {id, timestamp, text, sessionId?}` | User text, delivered at least once (max 8000 characters) |
| bridge → adapter | `user_message {id, timestamp, kind: "voice", duration_ms, mime, audio_path, sessionId?}` | Voice note |
| adapter → bridge | `ack {id}` | Message taken in charge |
| adapter → bridge | `transcript {id, text}` | Voice note transcribed |
| adapter → bridge | `transcript_error {id, error}` | Voice note not transcribed |
| adapter → bridge | `agent_message {id, timestamp, text, sessionId?}` | Agent reply, split above 32000 characters |
| bridge → adapter | `ack {id}` | `agent_message` stored |
| adapter → bridge | `mirror_message {id, sessionId: "telegram-mirror", role, text, ts}` | Telegram chat line; `ts` in milliseconds |
| both | `ping` / `pong` | Heartbeat, in addition to native WebSocket pings |
| bridge → adapter | `error {code, message, id?}` | Logged; the socket stays open |
| adapter → bridge | `ask_card {id, chatId, kind, title, text, options, timeoutSec?}` | Question or approval with buttons |
| bridge → adapter | `ask_response {id, chatId, value}` | Button pressed; `value` is one of the card's options |

`attachment`, `choice`, `card`, `voice` and unknown types are ignored. So are
binary frames. Incoming frames are capped at 64 KiB.

## Updating the host

To deploy new commits **of this fork** on the host, from the checkout root:

```bash
git pull --ff-only &&
pnpm install --frozen-lockfile &&
pnpm run build &&
pnpm exec tsx scripts/upgrade-state.ts set &&
bash setup/lib/restart.sh
```

- `pnpm install` is needed when dependencies changed (the fork added `ws`).
- The host refuses to start if the commit differs from the one recorded in
  `data/upgrade-state.json`; `upgrade-state.ts set` records the new one. Run it
  only after the earlier steps succeeded (the `&&` chain ensures that). See
  [upgrade-recovery.md](upgrade-recovery.md).
- `restart.sh` restarts the service and waits for the new host to answer. Then
  check `logs/nanoclaw.log` for `Nanodeck: connected`.
- This procedure does not rebuild the agent container image and is not meant for
  bringing in **upstream** releases: use `/update-nanoclaw` for those.

## Current status

As of 2026-12-23:

- Implemented: text chat, one session per chat, inbound voice notes, Telegram
  mirror, questions and approval cards (`ask_card` / `ask_response`, adapter
  side).
- Not implemented: `attachment`, `choice`, `card` and `voice` frames, outbound
  files, `status` frames, a limit on parallel sessions.
- `ask_card` / `ask_response` are tested against a fake bridge only; the bridge
  and web UI side was not checked.
- The Telegram channel adapter is not part of this repository. The mirror needs
  it installed on the host (`/add-telegram`). That install edits tracked files,
  which can make `git pull` stop on local changes: check `git status` first.
- Not verified: the state of the running host, and support for these frames on
  the Nanodeck side.

## Tests

`pnpm exec vitest run src/channels/nanodeck src/modules/telegram-mirror`

The adapter tests run against a fake `ws` bridge (Bearer header, ack, dedup,
reconnection, disabled-when-unset); the others cover session routing, voice
notes, audio expiry, the Telegram mirror, and questions and approvals through the
real response handlers.
