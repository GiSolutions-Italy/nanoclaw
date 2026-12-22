# Nanodeck channel

Nanodeck is a private web chat UI (repo `GiSolutions-Italy/nanodeck`). Its bridge
exposes a WebSocket endpoint that NanoClaw **dials out to**; the adapter lives in
`src/channels/nanodeck.ts` and speaks the bridge↔adapter protocol v1
(`docs/PROTOCOL.md` in the nanodeck repo).

It is a single-user channel: one private chat (`platform_id` = `main`), every
inbound message attributed to `nanodeck:gianluca`. Text only for now —
`attachment`, `choice`, `card` and `voice` frames, and non-text agent output, are
ignored (debug log only).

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
4. Wire it to the same agent group Telegram uses:
   ```bash
   ncl wirings create --messaging-group-id <nanodeck-mg-id> --agent-group-id <nano-ag-id> --session-mode agent-shared
   ```
   `agent-shared` makes Telegram and Nanodeck converge on **one** session (same
   conversation and memory on both). Omit `--session-mode` for the default
   `shared`: a separate session per chat, same agent group (same memory files).
   Caveat: an `agent-shared` session keeps at most one chat, which may not be
   the one it is answering — check where replies land on first use, and switch
   back to `shared` if they go to the wrong channel.
5. Optional — let the agent address Nanodeck explicitly (e.g. scheduled tasks):
   ```bash
   ncl destinations add --agent-group-id <nano-ag-id> --local-name nanodeck --target-type channel --target-id <nanodeck-mg-id>
   ```

Verify with `ncl wirings list` and by sending a message from the web UI.

## Tests

`pnpm exec vitest run src/channels/nanodeck.test.ts` — runs the adapter against a
fake `ws` bridge: Bearer header, ack, dedup, reconnection, disabled-when-unset.
