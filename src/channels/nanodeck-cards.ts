/**
 * ask_question payloads (agent questions and host approval cards) as Nanodeck
 * `ask_card` frames.
 */
import { normalizeOptions, type RawOption } from './ask-question.js';

export type AskCardKind = 'approval' | 'question';

export interface AskCard {
  id: string;
  kind: AskCardKind;
  title: string;
  text: string;
  options: Array<{ label: string; value: string }>;
  timeoutSec?: number;
}

/** An approval that can be approved or rejected shows exactly those two. */
const APPROVAL_CHOICES = [
  { label: 'Approve', value: 'approve' },
  { label: 'Reject', value: 'reject' },
];

/** The card for an ask_question payload, or null when it lacks an id, title or options. */
export function toAskCard(content: Record<string, unknown>): AskCard | null {
  const { questionId, title, question, options, timeoutSec } = content;
  if (typeof questionId !== 'string' || !questionId || typeof title !== 'string' || !title) return null;
  if (!Array.isArray(options) || options.length === 0) return null;

  // Delivery stamps fromAgent on everything an agent sends, so an agent cannot
  // pass its own question off as an approval.
  const kind: AskCardKind = content.fromAgent ? 'question' : 'approval';
  let choices = normalizeOptions(options as RawOption[]).map(({ label, value }) => ({ label, value }));
  if (kind === 'approval' && APPROVAL_CHOICES.every((a) => choices.some((c) => c.value === a.value))) {
    choices = APPROVAL_CHOICES;
  }

  return {
    id: questionId,
    kind,
    title,
    text: typeof question === 'string' ? question : '',
    options: choices,
    ...(typeof timeoutSec === 'number' && timeoutSec > 0 ? { timeoutSec } : {}),
  };
}

/** The line that stands in for an in-place card update (there is no frame for one). */
export function terminalCardText(content: Record<string, unknown>): string | null {
  const card = content.terminalCard as { title?: unknown; resolution?: unknown } | undefined;
  if (content.operation !== 'edit' || typeof card?.title !== 'string' || typeof card.resolution !== 'string') {
    return null;
  }
  return `${card.title}: ${card.resolution}`;
}
