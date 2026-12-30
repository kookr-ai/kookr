// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const getFindingEvidenceOperationsDiagnostics = vi.fn();
vi.mock('../api/index.js', () => ({
  getFindingEvidenceOperationsDiagnostics: (...args: unknown[]) =>
    getFindingEvidenceOperationsDiagnostics(...args),
}));

const { FindingEvidenceDiagnosticsPanel } = await import('./FindingEvidenceDiagnosticsPanel.js');

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('FindingEvidenceDiagnosticsPanel polling visibility', () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    setHidden(false);
    getFindingEvidenceOperationsDiagnostics.mockReset();
    getFindingEvidenceOperationsDiagnostics.mockResolvedValue({
      audit: { recordsCount: 1, reviewCandidatesCount: 0 },
      reviewLog: { recordsCount: 0, validReviews: 0, invalidAttempts: 0, diagnosticsCount: 0 },
      sampler: { status: 'unavailable' },
      proposals: { reports: [], diagnosticsCount: 0 },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    setHidden(false);
    vi.useRealTimers();
  });

  test('skips 30s polling while hidden and catches up once when visible again', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(React.createElement(FindingEvidenceDiagnosticsPanel));
    });
    expect(getFindingEvidenceOperationsDiagnostics).toHaveBeenCalledTimes(1);

    setHidden(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(getFindingEvidenceOperationsDiagnostics).toHaveBeenCalledTimes(1);

    await act(async () => {
      setHidden(false);
    });
    expect(getFindingEvidenceOperationsDiagnostics).toHaveBeenCalledTimes(2);
  });
});
