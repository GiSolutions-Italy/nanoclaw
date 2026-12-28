/**
 * Stops the turn a Nanodeck `cancel` asks to stop. There is no way to interrupt
 * one turn inside a running agent, so the session's container is killed: the
 * conversation resumes from its stored continuation on the next message.
 */
import { setTimeout as sleep } from 'timers/promises';

import { isContainerRunning, killContainer } from '../container-runner.js';
import { getDb, hasTable } from '../db/connection.js';
import { deletePendingQuestionsBySession, getChannelSessions } from '../db/sessions.js';
import { log } from '../log.js';
import { withExistingMailboxSession } from '../session-manager.js';
import type { Session } from '../types.js';

export interface StopRequest {
  /** Channel the message was routed as: `telegram` for the mirrored chat. */
  channelType: string;
  /** Thread of the session to stop; undefined for any (the mirrored chat). */
  threadId?: string | null;
  /** Inbound message id as the adapter handed it to the host. */
  messageId: string;
  /** How long to wait for a message the host may still be routing. */
  waitMs: number;
}

/** True when the agent is not, and will not be, working on the message. */
export type StopTurn = (request: StopRequest) => Promise<boolean>;

const LOOKUP_INTERVAL_MS = 100;
const EXIT_TIMEOUT_MS = 15_000;

const inboundId = (messageId: string, session: Session) => `${messageId}:${session.agent_group_id}`;

/** Whether the session received the message: still pending, or already taken by its agent. */
async function has(session: Session, messageId: string): Promise<boolean> {
  const id = inboundId(messageId, session);
  const found = await withExistingMailboxSession(
    session.agent_group_id,
    session.id,
    (mailbox) =>
      !!mailbox.getMessageForRetry(id, 'pending') ||
      mailbox.getTerminalProcessingAcks().some((ack) => ack.messageId === id),
  );
  return found === true;
}

async function holders(sessions: Session[], messageId: string): Promise<Session[]> {
  const found: Session[] = [];
  for (const session of sessions) if (await has(session, messageId)) found.push(session);
  return found;
}

/** Kill the session's container, if any, and wait for it to be gone. */
function stopContainer(sessionId: string): Promise<boolean> {
  if (!isContainerRunning(sessionId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), EXIT_TIMEOUT_MS);
    timer.unref?.();
    killContainer(sessionId, 'user-cancel', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export const stopTurn: StopTurn = async ({ channelType, threadId, messageId, waitMs }) => {
  const deadline = Date.now() + waitMs;
  let found: Session[] = [];
  for (;;) {
    const sessions = await getChannelSessions(channelType);
    const own = threadId === undefined ? sessions : sessions.filter((s) => s.thread_id === threadId);
    found = await holders(own, messageId);
    if (found.length) break;
    // A session shared by several chats: stopping it would cut the others off too.
    const others = sessions.filter((s) => s.thread_id === null && !own.includes(s));
    if ((await holders(others, messageId)).length) return false;
    if (Date.now() >= deadline) {
      // Nothing to stop, unless the host was given the message and has not stored it yet.
      return waitMs === 0;
    }
    await sleep(LOOKUP_INTERVAL_MS);
  }

  let stopped = true;
  for (const session of found) {
    // Closed first, so neither the sweep nor the next container runs it again.
    await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox.markMessageFailed(inboundId(messageId, session)),
    );
    if (!(await stopContainer(session.id))) stopped = false;
    // The questions of the turn have nobody waiting for their answer any more.
    else if (await hasTable(getDb(), 'pending_questions')) await deletePendingQuestionsBySession(session.id);
    log.info('Nanodeck: turn cancelled', { sessionId: session.id, stopped });
  }
  return stopped;
};
