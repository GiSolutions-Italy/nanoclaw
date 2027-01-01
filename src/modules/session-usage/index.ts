/**
 * Claude 5-hour session usage, from the agent runner to Nanodeck.
 *
 * The runner writes a destination-less `session_usage` system row when the SDK
 * reports the consumption of the session window. The host forwards the three
 * validated numbers to the Nanodeck channel (see bridge.ts) and nothing else
 * of what the agent wrote. Best effort: with no Nanodeck channel, or an
 * invalid payload, the figure is dropped and nothing is retried or raised.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { getSessionUsageSink, type SessionUsage } from './bridge.js';

const isEpochMs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The three numbers, or null when any is not a finite number in range. */
export function parseSessionUsage(content: Record<string, unknown>): SessionUsage | null {
  const { utilization, resetsAt, observedAt } = content;
  if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 || utilization > 1) {
    return null;
  }
  if (!isEpochMs(resetsAt) || !isEpochMs(observedAt)) return null;
  return { utilization, resetsAt, observedAt };
}

/** Synchronous and non-throwing, so it never holds up other deliveries. */
export async function applySessionUsage(content: Record<string, unknown>): Promise<void> {
  try {
    const usage = parseSessionUsage(content);
    if (!usage) {
      log.debug('session_usage dropped: invalid values');
      return;
    }
    getSessionUsageSink()?.(usage);
  } catch (err) {
    log.warn('session_usage not forwarded', { err: err instanceof Error ? err.message : String(err) });
  }
}

registerDeliveryAction(
  'session_usage',
  (content) => applySessionUsage(content),
  unguarded('read-only telemetry: changes no state, grants nothing, and forwards only three validated numbers'),
);
