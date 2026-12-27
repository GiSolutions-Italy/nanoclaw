/**
 * Cards on Nanodeck: an `ask_question` with options becomes a `choice_request`
 * frame (buttons); a send_card card becomes the `card` of an `agent_message`
 * (docs/PROTOCOL.md in the nanodeck repo), with plain text as the fallback.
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

/** The bridge's limits on a card: past any of them it rejects the whole frame (`invalid_card`). */
const LIMITS = {
  parts: 10,
  fields: 10,
  tables: 1,
  rows: 30,
  columns: 6,
  charts: 2,
  actions: 10,
  slices: 8,
  series: 8,
  categories: 30,
  text: 2_500,
  total: 12_000,
  value: 1e15,
};

const WEB_URL = /^https?:\/\/[^\s\u0000-\u001f\u007f]+$/i;

/** The card can't be expressed in the protocol; it goes as text instead. */
class Unfit extends Error {}

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Unfit(why);
}

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const absent = (value: unknown): boolean => value === undefined || value === null || value === '';

function list(value: unknown, what: string, max: number, min = 0): unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max, `${what}: ${min} to ${max} items`);
  return value;
}

function isWebUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !WEB_URL.test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export type ProtocolCard = Record<string, unknown>;

function convertCard(card: Record<string, unknown>): ProtocolCard {
  let total = 0;
  let fields = 0;
  let tables = 0;
  let charts = 0;
  /** Every string of the card counts towards the total; only cells and headers may be empty. */
  const text = (value: unknown, what: string, allowEmpty = false): string => {
    check(typeof value === 'string' && (allowEmpty || value.trim()), `${what}: text required`);
    check(value.length <= LIMITS.text, `${what}: over ${LIMITS.text} characters`);
    total += value.length;
    check(total <= LIMITS.total, `over ${LIMITS.total} characters in all`);
    return value;
  };
  const scalar = (value: unknown, what: string, allowEmpty = false) =>
    text(Number.isFinite(value) ? String(value) : value, what, allowEmpty);
  const datum = (label: unknown, value: unknown) => {
    check(typeof value === 'number' && Math.abs(value) <= LIMITS.value, 'chart value out of range');
    return { label: text(label, 'chart label'), value };
  };

  const chart = (value: unknown): Record<string, unknown> => {
    const { type, segments, categories, series, xLabel, yLabel } = record(value);
    if (type === 'pie') {
      return {
        type,
        segments: list(segments, 'slices', LIMITS.slices, 1).map((s) => {
          const slice = datum(record(s).label, record(s).value);
          check(slice.value > 0, 'a slice must be above 0');
          return slice;
        }),
      };
    }
    check(type === 'bar' || type === 'line' || type === 'area', 'unknown chart type');
    const names = list(categories, 'categories', LIMITS.categories, 1).map((c) => text(c, 'category'));
    check(new Set(names).size === names.length, 'repeated category');
    return {
      type,
      categories: names,
      series: list(series, 'series', LIMITS.series, 1).map((s) => {
        const values = list(record(s).values, 'series values', names.length, names.length);
        return { name: text(record(s).name, 'series name'), data: values.map((v, i) => datum(names[i], v)) };
      }),
      ...(!absent(xLabel) && { xLabel: text(xLabel, 'xLabel') }),
      ...(!absent(yLabel) && { yLabel: text(yLabel, 'yLabel') }),
    };
  };

  const part = (child: Record<string, unknown>): Record<string, unknown> => {
    const props = record(child.props);
    switch (child.type) {
      case 'Text': {
        const { content, style } = props;
        check(absent(style) || style === 'plain' || style === 'bold' || style === 'muted', 'unknown text style');
        return { type: 'text', content: text(content, 'text'), ...(!absent(style) && { style }) };
      }
      case 'Fields': {
        const children = list(child.children, 'fields', LIMITS.fields, 1).map((f) => {
          const { label, value } = record(record(f).props);
          return { label: text(label, 'field label'), value: scalar(value, 'field value') };
        });
        fields += children.length;
        check(fields <= LIMITS.fields, `over ${LIMITS.fields} fields`);
        return { type: 'fields', children };
      }
      case 'Table': {
        check(++tables <= LIMITS.tables, 'more than one table');
        const { headers, rows, align, caption } = props;
        const head = list(headers, 'headers', LIMITS.columns, 1).map((h) => text(h, 'header', true));
        const body = list(rows, 'rows', LIMITS.rows).map((row) =>
          list(row, 'row', head.length, head.length).map((cell) => scalar(cell, 'cell', true)),
        );
        const aligns =
          align === undefined || align === null
            ? null
            : list(align, 'align', head.length).map((a) => {
                check(a === 'left' || a === 'center' || a === 'right', 'unknown alignment');
                return a;
              });
        return {
          type: 'table',
          headers: head,
          rows: body,
          ...(aligns && { align: aligns }),
          ...(!absent(caption) && { caption: text(caption, 'caption') }),
        };
      }
      case 'Chart':
        check(++charts <= LIMITS.charts, `over ${LIMITS.charts} charts`);
        return { type: 'chart', title: text(props.title, 'chart title'), chart: chart(props.chart) };
      case 'Divider':
        return { type: 'divider' };
      default:
        throw new Unfit('unknown part');
    }
  };

  const children = (Array.isArray(card.children) ? card.children : []).flatMap((child: unknown) => {
    if (isCardPart(child)) return [part(child)];
    const content = typeof child === 'string' ? child : str(record(child).text);
    return content.trim() ? [{ type: 'text', content: text(content, 'text') }] : [];
  });
  check(children.length <= LIMITS.parts, `over ${LIMITS.parts} parts`);
  // Only link buttons: there is no callback for the rest.
  const actions = (Array.isArray(card.actions) ? card.actions : []).flatMap((action: unknown) => {
    const { label, url } = record(action);
    if (!str(label).trim() || !isWebUrl(url)) return [];
    return [{ label: text(label, 'button label'), url: text(url, 'button url') }];
  });
  check(actions.length <= LIMITS.actions, `over ${LIMITS.actions} buttons`);

  const result = {
    ...(!absent(card.title) && { title: text(card.title, 'title') }),
    ...(!absent(card.description) && { description: text(card.description, 'description') }),
    ...(children.length > 0 && { children }),
    ...(actions.length > 0 && { actions }),
  };
  check(Object.keys(result).length > 0, 'empty card');
  return result;
}

/**
 * A card message in the protocol's format. Null when the content is not a card;
 * `{ reason }` when it is one the protocol can't take.
 */
export function protocolCard(content: Record<string, unknown>): { card: ProtocolCard } | { reason: string } | null {
  if (content.type !== 'card' || content.operation || !isRecord(content.card)) return null;
  try {
    return { card: convertCard(content.card) };
  } catch (err) {
    if (err instanceof Unfit) return { reason: err.message };
    throw err;
  }
}
