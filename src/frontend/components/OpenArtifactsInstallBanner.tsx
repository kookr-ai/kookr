import React, { useEffect, useRef, useState } from 'react';
import type { OpenArtifactsStatus } from '../../shared/contracts/open-artifacts.js';
import { OPEN_ARTIFACTS_UPDATED_EVENT, getOpenArtifactsStatus } from '../api/index.js';

export const OPEN_ARTIFACTS_BANNER_DISMISS_KEY = 'kookr-open-artifacts-banner-dismissed';

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(OPEN_ARTIFACTS_BANNER_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

interface OpenArtifactsInstallBannerProps {
  onOpenWizard: () => void;
}

/**
 * One-time, dismissible nudge shown only when the Open Artifacts CLI is not
 * installed on this machine. Opening the wizard lets the user install the CLI,
 * avoid Kookr port conflicts, and wire up each detected agent harness.
 */
export function OpenArtifactsInstallBanner({ onOpenWizard }: OpenArtifactsInstallBannerProps) {
  const [status, setStatus] = useState<OpenArtifactsStatus | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(readDismissed);
  const updatedRef = useRef(false);

  useEffect(() => {
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<OpenArtifactsStatus>).detail;
      if (detail) {
        updatedRef.current = true;
        setStatus(detail);
      }
    };
    window.addEventListener(OPEN_ARTIFACTS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(OPEN_ARTIFACTS_UPDATED_EVENT, onUpdated);
  }, []);

  useEffect(() => {
    if (dismissed) return;
    let cancelled = false;
    (async () => {
      try {
        const next = await getOpenArtifactsStatus();
        if (!cancelled && !updatedRef.current && next) setStatus(next);
      } catch {
        // Backend unreachable or older server — stay silent.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dismissed]);

  if (dismissed || !status || status.cliInstalled) return null;

  function dismiss() {
    try {
      window.localStorage.setItem(OPEN_ARTIFACTS_BANNER_DISMISS_KEY, '1');
    } catch {
      // Storage unavailable (private mode) — dismiss for this session only.
    }
    setDismissed(true);
  }

  return (
    <div
      className="open-artifacts-install-banner"
      data-testid="open-artifacts-install-banner"
    >
      <div className="toast toast-info" role="status" aria-live="polite" aria-atomic="true">
        <span className="toast-message">
          <span>
            Open Artifacts not installed — enable local interactive slides, designs, docs &amp;
            dashboards across your coding agents.
          </span>
          <span className="toast-details">
            <button
              type="button"
              className="btn-install"
              onClick={onOpenWizard}
              aria-label="Set up Open Artifacts"
            >
              Set up Open Artifacts
            </button>
          </span>
        </span>
        <button
          type="button"
          className="toast-dismiss"
          onClick={dismiss}
          aria-label="Dismiss Open Artifacts install notice"
        >
          &times;
        </button>
      </div>
    </div>
  );
}
