// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpenArtifactsStatus } from '../../shared/contracts/open-artifacts.js';
import {
  OPEN_ARTIFACTS_BANNER_DISMISS_KEY,
  OpenArtifactsInstallBanner,
} from './OpenArtifactsInstallBanner.js';
import { OPEN_ARTIFACTS_UPDATED_EVENT } from '../api/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function statusWith(cliInstalled: boolean): OpenArtifactsStatus {
  return {
    nodeVersion: '24.11.1',
    nodeOk: true,
    cliInstalled,
    cliVersion: cliInstalled ? '0.38.1' : null,
    cliPath: null,
    sharedSkillInstalled: false,
    sharedSkillVersion: null,
    configuredPort: null,
    daemon: { running: false, url: null, port: null, version: null, portConflictWithKookr: false },
    harnesses: [],
    summary: { installedCount: 0, totalDetectedInstallable: 0, ready: cliInstalled },
    manualCliCommand: 'npm install -g @openartifactsai/cli',
    recommendedPortCommand: 'open-artifacts config set serverPort 4820 && open-artifacts daemon restart',
    checkedAt: '2026-12-27T18:30:00.000Z',
  };
}

describe('OpenArtifactsInstallBanner', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  test('renders when CLI is not installed and invokes onOpenWizard', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusWith(false))));
    const onOpenWizard = vi.fn();
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard }));
    });
    await act(async () => {});

    expect(container.textContent).toContain('Open Artifacts not installed');
    const setupBtn = container.querySelector('.btn-install') as HTMLButtonElement;
    expect(setupBtn).not.toBeNull();
    setupBtn.click();
    expect(onOpenWizard).toHaveBeenCalledTimes(1);
  });

  test('stays hidden when CLI is already installed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusWith(true))));
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard: vi.fn() }));
    });
    await act(async () => {});
    expect(container.textContent).toBe('');
  });

  test('persists dismissal to localStorage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusWith(false))));
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard: vi.fn() }));
    });
    await act(async () => {});
    await act(async () => {
      (container.querySelector('.toast-dismiss') as HTMLButtonElement).click();
    });
    expect(window.localStorage.getItem(OPEN_ARTIFACTS_BANNER_DISMISS_KEY)).toBe('1');
    expect(container.textContent).toBe('');
  });

  test('hides immediately when the wizard emits an installed status update', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusWith(false))));
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard: vi.fn() }));
    });
    await act(async () => {});
    expect(container.textContent).toContain('Open Artifacts not installed');

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_ARTIFACTS_UPDATED_EVENT, { detail: statusWith(true) }));
    });
    expect(container.textContent).toBe('');
  });

  test('stays silent if status request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard: vi.fn() }));
    });
    await act(async () => {});
    expect(container.textContent).toBe('');
  });

  test('ignores a stale mount GET once an updated status event has arrived', async () => {
    let resolveStatus!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveStatus = resolve; })));
    await act(async () => {
      root.render(React.createElement(OpenArtifactsInstallBanner, { onOpenWizard: vi.fn() }));
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_ARTIFACTS_UPDATED_EVENT, { detail: statusWith(true) }));
    });
    expect(container.textContent).toBe('');

    await act(async () => {
      resolveStatus(jsonResponse(statusWith(false)));
    });
    await act(async () => {});
    expect(container.textContent).toBe('');
  });
});
