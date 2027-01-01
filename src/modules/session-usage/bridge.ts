/**
 * Contract between the Nanodeck channel and the session-usage module. Kept
 * free of runtime imports so the channel does not pull in the delivery loop.
 *
 * Wire frame, adapter → bridge (shared with the nanodeck repo):
 *
 *   { type: 'session_usage', utilization: 0.42, resetsAt: 1798770000000, observedAt: 1798760000000 }
 *
 * `utilization` is the share of the Claude 5-hour session used, 0..1.
 * `resetsAt` and `observedAt` are milliseconds since the epoch; `observedAt`
 * is when the agent runner received the figure. The frame has no id and gets
 * no reply; a bridge that does not know it answers `unsupported_type`, which
 * the channel only logs.
 */

export interface SessionUsage {
  utilization: number;
  resetsAt: number;
  observedAt: number;
}

/**
 * Takes a usage figure. Never throws and never waits: the figure is sent now
 * when the link is up, otherwise kept (the most recent `observedAt` wins) and
 * sent on reconnection.
 */
export type SessionUsageSink = (usage: SessionUsage) => void;

let sink: SessionUsageSink | null = null;

/** The Nanodeck channel registers itself on setup. */
export function setSessionUsageSink(next: SessionUsageSink | null): void {
  sink = next;
}

/** Null when the Nanodeck channel is not configured or not running. */
export function getSessionUsageSink(): SessionUsageSink | null {
  return sink;
}
