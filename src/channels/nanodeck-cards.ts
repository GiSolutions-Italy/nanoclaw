/**
 * Cards on Nanodeck: an `ask_question` with options becomes a `choice_request`
 * frame (buttons); a card without buttons is sent as plain text.
 */
import { normalizeOption, type RawOption } from './ask-question.js';
import { isCardPart, isRecord } from './card-parts.js';

export interface ChoiceCard {
  questionId: string;
  title: string;
  question: string;
  options: Array<{ label: string; value: string }>;
  /** Set on host-built cards: they are all admin approvals. */
  kind?: 'approval';
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const lines = (parts: string[]): string => parts.filter((p) => p.trim()).join('\n\n');

/** The buttons of an ask_question, or null when the content has none to show. */
export function choiceCard(content: Record<string, unknown>): ChoiceCard | null {
  if (content.type !== 'ask_question' || content.operation) return null;
  const { questionId, title, options } = content;
  if (typeof questionId !== 'string' || !questionId || !str(title) || !Array.isArray(options)) return null;
  const buttons = (options as RawOption[])
    .filter((o) => typeof o === 'string' || (isRecord(o) && typeof o.label === 'string'))
    .map(normalizeOption)
    .map(({ label, value }) => ({ label, value }));
  if (buttons.length === 0) return null;
  return {
    questionId,
    title: str(title),
    question: str(content.question),
    options: buttons,
    // Delivery stamps `fromAgent` on every question an agent asks, so an agent can't pose as an approval.
    ...(content.fromAgent === true ? {} : { kind: 'approval' as const }),
  };
}

/** One structured send_card part as text. A chart keeps only its title. */
function partText(part: Record<string, unknown>): string {
  const props = isRecord(part.props) ? part.props : {};
  switch (part.type) {
    case 'Text':
      return str(props.content);
    case 'Fields':
      return (Array.isArray(part.children) ? part.children : [])
        .map((f) => (isRecord(f) && isRecord(f.props) ? `${f.props.label}: ${f.props.value}` : ''))
        .join('\n');
    case 'Table': {
      const rows = [props.headers, ...(Array.isArray(props.rows) ? props.rows : [])]
        .filter(Array.isArray)
        .map((row) => (row as unknown[]).join(' | '));
      return [str(props.caption), ...rows].filter(Boolean).join('\n');
    }
    case 'Chart':
      return str(props.title);
    default:
      return '';
  }
}

/**
 * The text of a card with no buttons (send_card, or a question without
 * options), or null when the content is not a card. As on the other channels,
 * only link actions survive: there is no callback for the rest.
 */
export function cardText(content: Record<string, unknown>): string | null {
  if (content.operation) return null;
  if (content.type === 'ask_question') return lines([str(content.title), str(content.question)]);
  if (content.type !== 'card' || !isRecord(content.card)) return null;
  const card = content.card;
  const children = (Array.isArray(card.children) ? card.children : []).map((child) => {
    if (typeof child === 'string') return child;
    if (isCardPart(child)) return partText(child);
    return isRecord(child) ? str(child.text) : '';
  });
  const links = (Array.isArray(card.actions) ? card.actions : [])
    .map((a) => (isRecord(a) && str(a.label) && str(a.url) ? `${a.label}: ${a.url}` : ''))
    .filter(Boolean)
    .join('\n');
  return lines([str(card.title), str(card.description), ...children, links]) || str(content.fallbackText);
}
