# Nanodeck: local changes of this fork

This fork (`GiSolutions-Italy/nanoclaw`) adds the following to upstream NanoClaw
(base: upstream commit `eab51591`, version 2026.11.0):

| Change | Files |
|--------|-------|
| Nanodeck web channel adapter | `src/channels/nanodeck.ts`, one import in `src/channels/index.ts` |
| One agent session per Nanodeck chat | `src/channels/nanodeck.ts` |
| Inbound voice notes | `src/channels/nanodeck-voice.ts` |
| Choice questions and approval cards | `src/channels/nanodeck-choice.ts`; a `timeoutSec` field in `src/gateway-approval-coordinator.ts` and `container/agent-runner/src/mcp-tools/interactive.ts` |
| Telegram mirror module | `src/modules/telegram-mirror/`, one import in `src/modules/index.ts` |
| Dependencies | `ws`, `@types/ws` (`package.json`, `pnpm-lock.yaml`) |
| Tests | `src/channels/nanodeck*.test.ts`, `src/modules/telegram-mirror/index.test.ts` |

## Nanodeck channel

Nanodeck is a private web chat UI (repo `GiSolutions-Italy/nanodeck`). Its bridge
exposes a WebSocket endpoint that NanoClaw **dials out to**; the adapter lives in
`src/channels/nanodeck.ts` and speaks the bridge↔adapter protocol v1
(`docs/PROTOCOL.md` in the nanodeck repo).

It is a single-user channel: one private chat (`platform_id` = `main`), every
inbound message attributed to `nanodeck:gianluca`. Text and inbound voice notes
are supported, as are questions with options (see
[Choice questions](#choice-questions)); `attachment`, `choice`, `card` and
`voice` frame types, and other non-text agent output, are ignored (debug log
only).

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

## Choice questions

`ask_user_question` and approval cards delivered to Nanodeck leave as
`choice_request`; the bridge answers with `choice_response`.

```json
{"type": "choice_request", "id": "msg-…", "sessionId": "chat-a", "title": "Confirm",
 "question": "Delete it?", "options": [{"label": "Delete", "value": "del"}], "timeoutSec": 300}
{"type": "choice_response", "id": "msg-…", "value": "del"}
```

| Field | Meaning |
|-------|---------|
| `id` | The host's question or approval id. A later `choice_request` with the same id replaces the earlier one |
| `sessionId` | Nanodeck chat; absent when the question belongs to no chat (the bridge picks one) |
| `title`, `question` | Text to show; `question` may contain Markdown and may be empty |
| `options` | `label` is the button text, `value` is what to send back, unchanged |
| `timeoutSec` | Seconds, from receipt, for which the adapter accepts an answer |
| `value` (response) | Must equal one of the `value`s offered |

**Answers** reach the host exactly like a Telegram button click, as
`nanodeck:gianluca`. Core decides who may answer and what happens next. There is
no reply frame; the bridge should close the question once it has sent the answer.

- Refused (not an approver): a text `agent_message` says so and the question
  stays answerable.
- Request gone: a text `agent_message` says `No longer available`.
- Nothing decided (for example a failed write): the same answer can be sent again.

**Ignored** (log only, nothing sent back): unknown `id`, expired `id`, a `value`
that was not offered, a repeated answer, a malformed frame.

**Timeouts.** `ask_user_question` sends its own timeout (default 300 s). Gateway
approvals send the time left before the host expires them, and on expiry a text
`agent_message` reports the outcome. Other approval cards have no host deadline:
they get 86400 s. A timeout answers nothing on the user's behalf; after it the
adapter just rejects the answer (the bridge should disable the buttons), and a
module approval stays pending in the host (`ncl approvals list`).

**Limits.** Open questions are held in memory. After a host restart, an answer is
checked against the host database, so a still-pending question remains
answerable, without its `sessionId` and without the earlier timeout. A
`choice_request` is not acked or resent by the adapter: once written to the
socket it counts as delivered.

**Which questions arrive here.** An agent's question goes to the chat it is
working in. Approval cards go to an approver's DM, preferring the channel the
request came from, so they reach Nanodeck only if `nanodeck:gianluca` is an
owner or admin (`ncl roles grant --user nanodeck:gianluca --role owner`, or
`--role admin --group <agent-group-id>`). Otherwise they keep going to Telegram,
and a click from Nanodeck would be refused. Questions from the mirrored Telegram
session stay in Telegram: the mirror copies text only.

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
| adapter → bridge | `choice_request {id, sessionId?, title, question, options, timeoutSec}` | Question with options |
| bridge → adapter | `choice_response {id, value}` | Its answer |
| adapter → bridge | `mirror_message {id, sessionId: "telegram-mirror", role, text, ts}` | Telegram chat line; `ts` in milliseconds |
| both | `ping` / `pong` | Heartbeat, in addition to native WebSocket pings |
| bridge → adapter | `error {code, message, id?}` | Logged; the socket stays open |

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
  mirror, choice questions and approval cards.
- Not implemented: `attachment`, `choice`, `card` and `voice` frames, outbound
  files, `status` frames, a limit on parallel sessions.
- The Telegram channel adapter is not part of this repository. The mirror needs
  it installed on the host (`/add-telegram`). That install edits tracked files,
  which can make `git pull` stop on local changes: check `git status` first.
- Not verified while writing this document: build and tests, the state of the
  running host, and support for these frames on the Nanodeck side.

## Tests

`pnpm exec vitest run src/channels/nanodeck src/modules/telegram-mirror`

The adapter tests run against a fake `ws` bridge (Bearer header, ack, dedup,
reconnection, disabled-when-unset); the others cover session routing, voice
notes, audio expiry, choice questions and the Telegram mirror.
