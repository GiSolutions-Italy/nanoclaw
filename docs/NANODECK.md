# Nanodeck: local changes of this fork

This fork (`GiSolutions-Italy/nanoclaw`) adds the following to upstream NanoClaw
(base: upstream commit `eab51591`, version 2026.11.0):

| Change | Files |
|--------|-------|
| Nanodeck web channel adapter | `src/channels/nanodeck.ts`, one import in `src/channels/index.ts` |
| One agent session per Nanodeck chat | `src/channels/nanodeck.ts` |
| Inbound voice notes | `src/channels/nanodeck-voice.ts` |
| File attachments, both ways | `src/channels/nanodeck-attachments.ts`, `files` in the post-delivery hook (`src/delivery.ts`) |
| Buttons and approval cards | `src/channels/nanodeck.ts`, `src/channels/nanodeck-cards.ts` |
| Model-written chat titles | `src/channels/nanodeck-title.ts` |
| Stop button and `reply_to` | `src/channels/nanodeck-cancel.ts`, `inReplyTo` passed to channels (`src/delivery.ts`, `src/channels/channel-registry.ts`, `adapter.ts`), two queries in `src/db/sessions.ts`, `in_reply_to` on cards and questions (`container/agent-runner/src/mcp-tools/interactive.ts`) |
| Telegram mirror module | `src/modules/telegram-mirror/`, one import in `src/modules/index.ts` |
| Dependencies | `ws`, `@types/ws` (`package.json`, `pnpm-lock.yaml`) |
| Tests | `src/channels/nanodeck*.test.ts`, `src/modules/telegram-mirror/index.test.ts` |

## Nanodeck channel

Nanodeck is a private web chat UI (repo `GiSolutions-Italy/nanodeck`). Its bridge
exposes a WebSocket endpoint that NanoClaw **dials out to**; the adapter lives in
`src/channels/nanodeck.ts` and speaks the bridge↔adapter protocol v1
(`docs/PROTOCOL.md` in the nanodeck repo).

It is a single-user channel: one private chat (`platform_id` = `main`), every
inbound message attributed to `nanodeck:gianluca`.

## Channel features

| Feature | In this fork |
|---------|--------------|
| Text chat | Yes |
| [Parallel chats](#parallel-chats) | Yes, one agent session per chat with a `per-thread` wiring |
| [Chat titles](#chat-titles) | Yes, needs a logged-in `claude` CLI on the host |
| Inbound [voice notes](#voice-notes) | Yes |
| [Telegram mirror](#telegram-mirror) | Yes, both ways, text only |
| [Approval buttons, choice questions and cards](#buttons-and-cards) | Yes |
| [Telegram notifications](#telegram-notifications) | Yes, on request of the bridge (`telegram_notify`). No browser push: that belongs to the Nanodeck side (not verified) |

Not supported: the protocol's `attachment`, `choice`, `card` and `voice` frame
types (debug log only) and reactions. Choice questions and cards
do not use the `choice` and `card` frames: see
[Buttons and cards](#buttons-and-cards).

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

## Chat titles

The bridge sends `title_request {id, sessionId, text}` for the first message of
a chat. The adapter answers `title {id, title}` with a summary of at most 5
words (a longer reply is cut to the first 5), in the language of the message.

The model call is `claude -p` **on the host**, outside every agent session and
container: the chat's history and the agent see nothing of it. The message goes
in on stdin, and the CLI runs with no tools, MCP servers, hooks, skills or
project settings, and saves no transcript. Calls run one at a time, 60 s each at
most. If one fails (or the reply is empty) nothing is sent, the host log says
`chat title not generated`, and the bridge keeps its truncated title.

**Required on the host.** No credential is configured here, and the gateway's
vault is not used (it serves agent containers only):

1. The `claude` CLI installed where the service user can run it (the generated
   service `PATH` includes `~/.local/bin`, `/usr/local/bin` and `/usr/bin`).
2. That user logged in to it (`claude auth login`, or `claude setup-token`).

```
NANODECK_CLAUDE_BIN=claude      # or an absolute path
NANODECK_TITLE_MODEL=haiku
```

The CLI must support `--safe-mode` and `--tools` (checked with 2.1.355). Each
title is billed to the host's Claude account.

## Buttons and cards

Two frames carry buttons: `choice_request` (the card, adapter → bridge) and
`choice_response` (the click, bridge → adapter). There is no `card_response`
frame, and `card` is one of the ignored frame types. Cards without buttons are a
field of `agent_message`: see [Cards without buttons](#cards-without-buttons).

The host side is the same as on Telegram (`chat-sdk-bridge.ts`): the host sends
an `ask_question`, the click comes back through `onAction`, and the core
response handlers authorize and apply it.

**Card with buttons** (an agent's `ask_user_question`, or an admin approval):

```json
{"type": "choice_request", "id": "appr-…", "sessionId": "<chat id>",
 "title": "…", "question": "…",
 "options": [{"label": "Approve", "value": "approve"}, {"label": "Reject", "value": "reject"}],
 "kind": "approval"}
```

- `id` is the host's question id, so a click still works after a host restart
  (gateway approvals excepted, see [Timeouts](#timeouts)). The same `id` can be
  sent again with new options (the "choose an agent" step of a channel
  registration): the bridge must then replace the card.
- `sessionId` is **omitted** on an agent question that belongs to no Nanodeck
  chat. The bridge refuses such a request (`unknown_session`), so it is not shown.
- An approval card that belongs to no Nanodeck chat (asked from Telegram or by a
  scheduled task, say) is placed by the adapter: see
  [Approval cards without a chat](#approval-cards-without-a-chat).
- `kind: "approval"` marks host-built admin cards; agent questions have no
  `kind`. Approval cards can have more than two buttons ("Reject with reason…";
  the next message typed in Nanodeck within 5 minutes is then taken as the
  reason, otherwise the request is rejected without one).
- `question` can contain untrusted values (command arguments, sender names):
  the bridge should show approval text as plain text.
- While the bridge is down the card is not queued by the adapter: the delivery
  fails and follows the host's normal failure handling.

### Approval cards without a chat

The bridge requires an existing chat, and the protocol has no frame to create
one. The adapter therefore tries, in order:

1. the Nanodeck chats heard from since start (latest first), then those of
   stored sessions (at most 5 in all);
2. the next one each time the bridge answers `unknown_session` (deleted chat);
3. the `telegram-mirror` chat, sending a short `mirror_message` first so that
   the bridge creates it. Nothing is posted to Telegram.

A brand-new ordinary chat per card would need a new bridge frame.

### Clicks

```json
{"type": "choice_response", "id": "…", "sessionId": "…", "value": "approve"}
```

The adapter calls `onAction(id, value, "nanodeck:gianluca", {instance:
"nanodeck", platformId: "main", threadId, messageId})`. `threadId` is the
frame's `sessionId`, or else the chat the card was sent to. `messageId` is the
adapter's own id for the card, absent after a restart. `value` is the option's
value itself (Telegram buttons carry the option's index, which its bridge turns
back into the value). The adapter sends no `ack`.

A frame without a string `id` and `value` is dropped. So is a `value` the card
does not offer, checked against the adapter's memory of the card (last 500) or,
failing that, the stored one.

There is no frame to update a card: the bridge marks it answered itself. What
the user is told depends on the outcome of the click:

| Outcome | Reply in Nanodeck |
|---------|-------------------|
| `accepted` | None from the adapter |
| `refused` (the clicker may not answer) | `agent_message`: "Only an approver can answer this." |
| `closed` (the session that asked is gone, or similar) | `agent_message`: "No longer available" |
| `ignored` (nothing was decided) | None |

### Unknown ids

A click whose `id` matches no pending request (never sent, already answered, or
expired and removed) is still passed to `onAction`. No handler claims it: the
host logs `Unclaimed response`, the outcome is `ignored`, and **nothing is sent
back**. The bridge must not take silence as proof that the click had an effect.

### Timeouts

The adapter has no timer of its own; it depends on who asked.

- **Agent questions.** `ask_user_question` waits 300 s unless the agent sets
  `timeout`, then returns an error to the agent. Nothing is sent to Nanodeck, so
  the buttons stay. A later click is still accepted by the host and wakes the
  session, but the waiting tool call is over and the answer does not reach the
  agent.
- **Gateway approvals** expire after 120 s, or at the deadline the gateway
  provides (at most 1 hour). The outcome (approved, rejected, timed out)
  arrives as an
  `agent_message`, where Telegram would edit the card. A click after that is an
  unknown id. A host restart can also close them, with the same kind of message.
- **Other admin approvals** (for example `install_packages`) have no timeout on
  the buttons. Only the reason window of "Reject with reason…" expires.

A gateway request that needs its own presentation (`displayFields`) is not
shown on Nanodeck, and so is not approved.

### Cards without buttons

A `send_card` card goes as one `agent_message`, with no `text`:

```json
{"type": "agent_message", "id": "a-…", "timestamp": "…", "sessionId": "<chat id>",
 "card": {"title": "…", "children": [{"type": "text", "content": "…"}]},
 "fallbackText": "…"}
```

- The card is converted to the protocol's format (`nanodeck-cards.ts`). Text
  children become `text` parts; numbers in fields and tables become strings;
  chart series become `{label, value}` pairs; only actions with a label and an
  `http`/`https` URL are kept.
- `fallbackText` is the agent's own, or else the card as text; at most 32000
  characters, and shortened further if the frame would pass 64 KiB.
- The card goes **as text** instead (title, description, content, `label: url`
  links; a chart keeps only its title) when it breaks a protocol limit (for
  example more than 8 slices or series, which `send_card` allows), has an
  unknown part, does not fit in a frame even with a shortened fallback, has
  files attached, or is for the `telegram-mirror` chat. The host log says
  `card sent as text` with the reason (not for files or the mirror chat).
- If the bridge answers `error` `invalid_card` or `invalid_text`, the card is
  not retried: the fallback text is sent once and the reason is logged. The
  adapter remembers unacked cards in memory only (last 500), so a restart before
  the answer loses that text.

A question with no options is sent as text (title and question).

### Who receives approvals

Approval cards go to an admin or owner, preferring
one on the channel the request came from. For them to reach Nanodeck, the
Nanodeck user needs a role (it exists after its first message):

```bash
ncl roles grant --user nanodeck:gianluca --role owner
```

With a Telegram owner as well, requests from Telegram still go to Telegram.
Cards sent to Telegram are not mirrored to Nanodeck.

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

## Stop button

The adapter declares `hello {capabilities: ["cancel"]}` on every connection. On
`cancel {sessionId, id}`:

- A message still waiting in the adapter (voice note being transcribed, files
  downloading, behind one of these) is dropped, never reaching the agent.
- Otherwise the host marks it failed in the session, so it is not run again,
  **kills the chat's container** and removes the session's pending questions.
  The conversation resumes from its stored continuation on the next message,
  which waits until the old container is gone.
- Replies, cards and questions of that message not yet sent are discarded.
- The answer is `cancel_result {sessionId, id, ok}`; a repeated or unknown `id`
  is `ok: true`.

`ok` is `false` when the adapter cannot promise the agent stopped: the chat has
no session of its own (a `shared` wiring: stopping it would cut off other
chats), the container did not exit within 15 s, the message could not be found
10 s after being passed on, or it was typed on Telegram before a host restart.

Limits:

- In the `telegram-mirror` chat the whole Telegram session is stopped.
- What the agent already did (commands, files, messages to other channels) stays
  done, and work it handed to other agents goes on.
- Admin approvals raised by the turn (`install_packages`, gateway requests) are
  closed by the bridge but stay pending on the host until they expire, if they
  do.

`reply_to` (the id of the user message answered) is set on `agent_message`,
`choice_request` and agent `mirror_message`, from the outbound row's
`in_reply_to`. It is left out when that names an agent-to-agent message
(`a2a-…`), which is no user message.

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

## Telegram notifications

The bridge can ask for a Telegram message about a Nanodeck chat:

```json
{"type": "telegram_notify", "id": "…", "chatId": "…", "title": "<chat title>", "preview": "…", "ts": 1766570000000}
```

The `telegram-mirror` module posts it, through the Telegram channel, to the same
chat the mirror uses:

```
[Nanodeck] <title>
<preview>
```

Then the adapter answers `{"type": "telegram_notify_ack", "id": "…"}` with the
same `id`.

- **No ack means not sent** (Telegram not installed or refusing the message, no
  wired DM): the error is logged and the retry, once, is up to the bridge.
- `id`, `title` and `preview` are required strings, `id` non-empty and at most
  200 characters; an invalid frame is logged and not acked. `preview` is cut at
  140 characters, `title` at 200. `chatId` and `ts` are not used.
- A repeated `id` that was already sent is acked again, not sent again (last
  2000 ids, in memory: a retry after a host restart can duplicate).
- The notification reaches neither the agent nor the mirror, so a reply to it on
  Telegram is an ordinary message: the agent does not know what it refers to.

## Protocol frames

JSON text frames over the WebSocket (bridge↔adapter protocol v1). `mirror_message`
is defined in `src/modules/telegram-mirror/bridge.ts`.

| Direction | Frame | Meaning |
|-----------|-------|---------|
| bridge → adapter | `user_message {id, timestamp, text, sessionId?}` | User text, delivered at least once (max 8000 characters) |
| bridge → adapter | `user_message {…, attachments: [{id, name, mime, size, path}], text_is_placeholder?}` | Attached files |
| bridge → adapter | `user_message {id, timestamp, kind: "voice", duration_ms, mime, audio_path, sessionId?}` | Voice note |
| adapter → bridge | `ack {id}` | Message taken in charge |
| adapter → bridge | `transcript {id, text}` | Voice note transcribed |
| adapter → bridge | `transcript_error {id, error}` | Voice note not transcribed |
| adapter → bridge | `agent_message {id, timestamp, text, sessionId?, attachments?: [{id}]}` | Agent reply, split above 32000 characters |
| adapter → bridge | `agent_message {id, timestamp, sessionId?, card, fallbackText}` | [Card without buttons](#cards-without-buttons) |
| bridge → adapter | `ack {id}` | `agent_message` stored |
| adapter → bridge | `hello {capabilities: ["cancel"]}` | [Stop button](#stop-button) supported |
| bridge → adapter | `cancel {sessionId, id}` | Stop the turn of a user message |
| adapter → bridge | `cancel_result {sessionId, id, ok}` | Stopped, or not guaranteed |
| adapter → bridge | `choice_request {id, sessionId?, title, question, options: [{label, value}], kind?}` | Card with buttons; `kind` is `approval` or absent |
| bridge → adapter | `choice_response {id, sessionId?, value}` | Button click |
| adapter → bridge | `mirror_message {id, sessionId: "telegram-mirror", role, text, ts, attachments?: [{id}]}` | Telegram chat line; `ts` in milliseconds |
| bridge → adapter | `title_request {id, sessionId, text}` | Ask for a chat title |
| adapter → bridge | `title {id, title}` | At most 5 words; not sent on failure |
| bridge → adapter | `telegram_notify {id, chatId, title, preview, ts}` | Post a notification on Telegram |
| adapter → bridge | `telegram_notify_ack {id}` | Notification sent |
| adapter → bridge | `session_usage {utilization, resetsAt, observedAt}` | [Claude 5-hour session usage](#session-usage); no id, no reply |
| both | `ping` / `pong` | Heartbeat, in addition to native WebSocket pings |
| bridge → adapter | `error {code, message, id?}` | Logged; the socket stays open. A rejected card is resent as text |

`attachment`, `choice`, `card`, `voice` (reserved) and unknown types are ignored. So are
binary frames. Incoming frames are capped at 64 KiB.

## Session usage

The adapter tells the bridge how much of the Claude 5-hour session is used:

```json
{"type": "session_usage", "utilization": 0.42, "resetsAt": 1798770000000, "observedAt": 1798760000000}
```

- `utilization` is the share used, 0 to 1. `resetsAt` and `observedAt` are Unix
  milliseconds; `observedAt` is when the agent runner received the figure.
- The figure comes from the SDK's rate-limit events during agent turns (no extra
  request to Claude). The frame has no id and gets no reply. A bridge that does
  not know it answers `error {code: "unsupported_type"}`, which is only logged.
- The host forwards only these three validated numbers (see
  `src/modules/session-usage/`). Nothing is sent when the event carries no
  5-hour data or the values are invalid.
- The adapter keeps the latest figure in memory, by `observedAt` across all
  agents, and sends it first on every (re)connection. While the bridge is
  unreachable a figure is kept, never queued or retried; with Nanodeck not
  configured it is dropped.

## Attachments

Files travel over HTTP on the adapter port (same Bearer token); frames only
reference them.

**Received.** Each `path` of a `user_message` is downloaded and saved in the
session inbox; the agent sees `/workspace/inbox/<message>/<file>`. With
`text_is_placeholder` the text is ignored.

- The ack follows the download. A failed download (network, timeout, 401, 429,
  5xx) leaves the message un-acked, so it is retried when the bridge reconnects.
- A file that can never be fetched (404, malformed reference) is named in the
  message as `[attachment not available: …]`, which is then acked.
- In the Telegram chat, the `[Nanodeck]` echo lists the file names; the files are
  not sent to Telegram.

**Sent.** The agent's files (`send_file`) are uploaded with
`POST /attachments?sessionId=<chat>`, then referenced by id in `agent_message`,
or in `mirror_message` for replies in the Telegram chat.

- Files of any format are uploaded. `Content-Type` follows the extension for
  images, audio, PDF, text, Markdown, CSV and JSON; any other extension, or none,
  is sent as `application/octet-stream`. The bridge decides what it accepts: one
  that answers 415 leaves the file named in the text, as below.
- The bridge ties every file to a chat. A message with files that names none
  (scheduled task, or sent from a conversation on another channel) goes to the
  latest Nanodeck chat known, then to older ones if the bridge has deleted it,
  and last to the `telegram-mirror` chat (same order as
  [approval cards](#approval-cards-without-a-chat)). A reply that does name a
  chat is never moved to another one.
- A file that is not attached (type not accepted by the bridge, empty, too large,
  upload failed, unreadable) is named in the text: `⚠️ File non allegato: …`.
  It is not retried.
- More than 5 files are spread over several messages.
- Files the user sends **from Telegram** are not mirrored.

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

As of 2026-12-27:

- Implemented: text chat, parallel chats (one session per chat), inbound voice
  notes, file attachments, Telegram mirror and notifications, approval buttons, choice
  questions and cards.
- Not implemented: browser push notifications, `attachment`, `choice`, `card` and
  `voice` frames, mirroring files sent from Telegram, `status` frames, a limit on parallel sessions.
- The Telegram channel adapter is not part of this repository. The mirror needs
  it installed on the host (`/add-telegram`). That install edits tracked files,
  which can make `git pull` stop on local changes: check `git status` first.
- Not verified: the state of the running host, and support for these frames on
  the Nanodeck side.

## Tests

`pnpm exec vitest run src/channels/nanodeck src/modules/telegram-mirror`

The adapter tests run against a fake `ws` bridge (Bearer header, ack, dedup,
reconnection, disabled-when-unset); the others cover session routing, buttons
and approvals, voice notes, audio expiry and the Telegram mirror.
