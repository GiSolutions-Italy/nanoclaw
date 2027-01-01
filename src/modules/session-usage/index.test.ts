import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

import { getDeliveryAction } from '../../delivery.js';
import type { Session } from '../../types.js';
import { setSessionUsageSink, type SessionUsage } from './bridge.js';
import { parseSessionUsage } from './index.js';

const session = {} as Session;
const good = { action: 'session_usage', utilization: 0.42, resetsAt: 1_798_770_000_000, observedAt: 1_798_760_000_000 };

afterEach(() => setSessionUsageSink(null));

describe('session_usage delivery action', () => {
  it('is registered', () => {
    expect(getDeliveryAction('session_usage')).toBeDefined();
  });

  it('forwards only the three numbers, dropping anything else the agent added', async () => {
    const got: SessionUsage[] = [];
    setSessionUsageSink((u) => got.push(u));
    await getDeliveryAction('session_usage')!({ ...good, extra: 'x', type: 'evil', id: 'a' }, session);
    expect(got).toEqual([{ utilization: 0.42, resetsAt: 1_798_770_000_000, observedAt: 1_798_760_000_000 }]);
    expect(Object.keys(got[0]).sort()).toEqual(['observedAt', 'resetsAt', 'utilization']);
  });

  it('accepts the bounds 0 and 1', () => {
    expect(parseSessionUsage({ ...good, utilization: 0 })).not.toBeNull();
    expect(parseSessionUsage({ ...good, utilization: 1 })).not.toBeNull();
  });

  it.each([
    ['string utilization', { utilization: '0.4' }],
    ['negative', { utilization: -0.01 }],
    ['above 1', { utilization: 1.5 }],
    ['NaN', { utilization: NaN }],
    ['Infinity resetsAt', { resetsAt: Infinity }],
    ['zero resetsAt', { resetsAt: 0 }],
    ['string observedAt', { observedAt: '1' }],
    ['missing observedAt', { observedAt: undefined }],
  ])('drops invalid values (%s) without calling the sink or throwing', async (_l, patch) => {
    const sink = vi.fn();
    setSessionUsageSink(sink);
    await expect(getDeliveryAction('session_usage')!({ ...good, ...patch }, session)).resolves.toBeUndefined();
    expect(sink).not.toHaveBeenCalled();
  });

  it('discards silently when Nanodeck is not configured', async () => {
    await expect(getDeliveryAction('session_usage')!(good, session)).resolves.toBeUndefined();
  });

  it('swallows a failing sink', async () => {
    setSessionUsageSink(() => {
      throw new Error('boom');
    });
    await expect(getDeliveryAction('session_usage')!(good, session)).resolves.toBeUndefined();
  });
});
