/**
 * Questions with options on the Nanodeck channel: ask_user_question and approval
 * cards (the contract is in docs/NANODECK.md, "Choice questions").
 *
 * The host delivers an `ask_question` payload; it leaves as a `choice_request`
 * frame, and the matching `choice_response` goes to `onAction` exactly like a
 * button click on a Chat SDK channel: who may answer, and what the answer does,
 * stay in core. Nothing is ever answered on the user's behalf — a choice that
 * times out is only forgotten here, and the host's own timeouts apply.
 */
import { log } from '../log.js';
import type { ChannelSetup, OutboundMessage } from './adapter.js';
import { normalizeOptions, type RawOption } from './ask-question.js';
import { resolveQuestionRender } from './question-render-registry.js';

/** ask_user_question's own default, for a question that carries no timeout. */
export const QUESTION_TIMEOUT_SEC = 300;
/** Approval cards carry no deadline unless the host sets one. */
export const CARD_TIMEOUT_SEC = 24 * 60 * 60;
/** Longest delay a Node timer takes. */
const MAX_TIMEOUT_SEC = 2_147_483;
const MAX_REMEMBERED = 2000;

export type ChoiceLookup = (id: string) => Promise<{ options: Array<{ value: string }> } | undefined>;

export interface ChoiceDeps {
  platformId: string;
  /** Namespaced id of the one Nanodeck user. */
  userId: string;
  instance: string;
  send(frame: Record<string, unknown>): boolean;
  onAction: ChannelSetup['onAction'];
  /** A line of text for the user in the chat the question was shown in. */
  notify(threadId: string | null, id: string, text: string): void;
  lookup?: ChoiceLookup;
}

interface OpenChoice {
  values: Set<string>;
  threadId: string | null;
  deadline: number;
  timer: NodeJS.Timeout;
}

function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value as string);
}

export function createChoices(deps: ChoiceDeps) {
  const lookup = deps.lookup ?? resolveQuestionRender;
  const open = new Map<string, OpenChoice>();
  /** Timed out or withdrawn: a late answer must not be revived from the database. */
  const expired = new Set<string>();
  const answered = new Set<string>();
  const inFlight = new Set<string>();

  function drop(id: string): OpenChoice | undefined {
    const choice = open.get(id);
    if (choice) clearTimeout(choice.timer);
    open.delete(id);
    return choice;
  }

  function expire(id: string): void {
    drop(id);
    remember(expired, id);
  }

  function track(id: string, values: Set<string>, threadId: string | null, deadline: number): void {
    drop(id);
    const timer = setTimeout(
      () => {
        log.debug('Nanodeck: choice timed out', { id });
        expire(id);
      },
      Math.max(0, deadline - Date.now()),
    );
    timer.unref?.();
    open.set(id, { values, threadId, deadline, timer });
    if (open.size > MAX_REMEMBERED) expire(open.keys().next().value as string);
  }

  /**
   * Handle a question, or an update to one. Undefined when the message is
   * neither. Throws when the question could not be sent, so the host retries.
   */
  function deliver(threadId: string | null, message: OutboundMessage): { messageId?: string } | undefined {
    const content = message.content as Record<string, unknown> | string | undefined;
    if (!content || typeof content !== 'object') return undefined;
    const id = content.questionId;
    if (typeof id !== 'string' || !id) return undefined;

    // The host redrawing a resolved card (gateway approvals). There is no frame
    // for that: say how it ended, unless the answer came from here.
    if (content.operation === 'edit') {
      const choice = drop(id);
      if (!answered.has(id)) {
        remember(expired, id);
        const card = content.terminalCard as { title?: unknown; resolution?: unknown } | undefined;
        const text =
          typeof card?.title === 'string' && typeof card.resolution === 'string'
            ? `${card.title}: ${card.resolution}`
            : content.text;
        if (typeof text === 'string' && text) deps.notify(choice?.threadId ?? threadId, id, text);
      }
      return {};
    }

    if (content.type !== 'ask_question' || !Array.isArray(content.options)) return undefined;
    const { title, question } = content;
    if (typeof title !== 'string' || !title || content.options.length === 0) {
      log.error('Nanodeck: ask_question without title or options — skipping delivery', { id });
      return {};
    }
    const options = normalizeOptions(content.options as RawOption[]).map(({ label, value }) => ({ label, value }));
    const fallback = content.fromAgent === true ? QUESTION_TIMEOUT_SEC : CARD_TIMEOUT_SEC;
    const asked = typeof content.timeoutSec === 'number' && content.timeoutSec > 0 ? content.timeoutSec : fallback;
    const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.ceil(asked));
    const sent = deps.send({
      type: 'choice_request',
      id,
      ...(threadId !== null && { sessionId: threadId }),
      title,
      question: typeof question === 'string' ? question : '',
      options,
      timeoutSec,
    });
    if (!sent) throw new Error('Nanodeck bridge not connected');
    // The same id can be asked again (a follow-up card): it is open anew.
    expired.delete(id);
    answered.delete(id);
    track(id, new Set(options.map((o) => o.value)), threadId, Date.now() + timeoutSec * 1000);
    return { messageId: id };
  }

  async function respond(id: string, value: string): Promise<void> {
    if (inFlight.has(id)) return;
    inFlight.add(id);
    let handedOver = false;
    try {
      let choice = open.get(id);
      if (choice && Date.now() >= choice.deadline) {
        expire(id);
        choice = undefined;
      }
      let values = choice?.values;
      // Not open here: a question asked before a restart is still answerable,
      // as a Telegram button would be.
      if (!choice && !expired.has(id) && !answered.has(id)) {
        const render = await lookup(id);
        if (render) values = new Set(render.options.map((o) => o.value));
      }
      if (!values) {
        log.info('Nanodeck: ignoring answer to an unknown or expired choice', { id });
        return;
      }
      if (!values.has(value)) {
        log.warn('Nanodeck: ignoring answer that is not one of the options', { id });
        return;
      }
      drop(id);
      remember(answered, id);
      handedOver = true;
      // Not awaited by the caller's frame loop: a decision can be slow.
      void settle(id, value, choice);
    } catch (err) {
      log.error('Nanodeck: could not handle choice_response', { id, err });
    } finally {
      if (!handedOver) inFlight.delete(id);
    }
  }

  async function settle(id: string, value: string, choice: OpenChoice | undefined): Promise<void> {
    const threadId = choice?.threadId ?? null;
    try {
      const outcome = await deps.onAction(id, value, deps.userId, {
        instance: deps.instance,
        messageId: id,
        platformId: deps.platformId,
        threadId,
      });
      if (outcome === 'closed') deps.notify(threadId, id, 'No longer available');
      if (outcome === 'refused') deps.notify(threadId, id, 'Only an approver can answer this.');
      // Nothing was decided: the question stays answerable, unless it was asked again meanwhile.
      if ((outcome === 'refused' || outcome === 'ignored') && !open.has(id) && !expired.has(id)) {
        answered.delete(id);
        if (choice) track(id, choice.values, choice.threadId, choice.deadline);
      }
    } catch (err) {
      log.error('Nanodeck: choice answer failed', { id, err });
    } finally {
      inFlight.delete(id);
    }
  }

  function clear(): void {
    for (const id of [...open.keys()]) drop(id);
  }

  return { deliver, respond, clear };
}
