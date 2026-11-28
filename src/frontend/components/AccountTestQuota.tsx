import React, { useEffect, useReducer } from 'react';
import type { ClaudeAccountTestResponse } from '../../shared/contracts/claude-accounts.js';
import { nearLimitWindows, testQuotaStatus } from '../store/claude-accounts.js';
import { QuotaRows } from './QuotaRows.js';

/**
 * A reading turns stale once QuotaRows greys it out: when its whole-second age
 * passes 300, so at 301 s. The note below uses the same moment.
 */
const STALE_AFTER_MS = 301_000;

/**
 * A tested account's 5-hour/7-day usage (issue #4251): the host's quota bars,
 * fed from the last Test instead of the live host poll, with when it was
 * measured and Claude Code's "close to the limit" warning. Renders nothing when
 * the test reported no usage. Used by Settings → Accounts and the footer popover.
 */
export function AccountTestQuota({ test }: { test: ClaudeAccountTestResponse | undefined }): React.ReactElement | null {
  const quota = testQuotaStatus(test);
  const updatedAt = quota?.updatedAt;
  // Nothing re-renders a Settings page left open, so re-render once at the
  // moment the reading turns stale (issue #4305).
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (updatedAt === undefined) return undefined;
    const untilStale = updatedAt + STALE_AFTER_MS - Date.now();
    if (untilStale <= 0) return undefined;
    const timer = setTimeout(rerender, untilStale);
    return () => clearTimeout(timer);
  }, [updatedAt]);
  if (!test || !quota) return null;
  const near = nearLimitWindows(test.quota);
  const measured = new Date(quota.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const stale = Date.now() - quota.updatedAt >= STALE_AFTER_MS;
  return (
    <div className="claude-account-quota" data-testid={`claude-account-quota-${test.name}`}>
      <QuotaRows quota={quota} />
      {near.length > 0 && (
        <div className="settings-desc claude-account-quota-warning" data-testid={`claude-account-quota-warning-${test.name}`}>
          {near.length === 1
            ? `${near[0]} quota is close to its limit.`
            : `${near.join(' and ')} quotas are close to their limits.`}
        </div>
      )}
      <div className="settings-desc claude-account-quota-measured">
        Measured by the test at {measured}.{stale ? ' Test again for current usage.' : ''}
      </div>
    </div>
  );
}
