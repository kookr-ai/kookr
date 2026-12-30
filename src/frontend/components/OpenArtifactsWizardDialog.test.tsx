// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpenArtifactsStatus } from '../../shared/contracts/open-artifacts.js';
import { OpenArtifactsWizardDialog } from './OpenArtifactsWizardDialog.js';
import { OPEN_ARTIFACTS_UPDATED_EVENT } from '../api/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeStatus(overrides: Partial<OpenArtifactsStatus> = {}): OpenArtifactsStatus {
  return {
    nodeVersion: '24.11.1',
    nodeOk: true,
    cliInstalled: false,
    cliVersion: null,
    cliPath: null,
    sharedSkillInstalled: false,
    sharedSkillVersion: null,
    configuredPort: null,
    daemon: {
      running: false,
      url: null,
      port: null,
      version: null,
      portConflictWithKookr: false,
    },
    harnesses: [
      {
        id: 'antigravity',
        title: 'Antigravity',
        detected: true,
        detectedBy: 'config',
        pluginState: 'absent',
        installedVersion: null,
        pluginPath: null,
        installable: true,
        manualCommands: ['agy plugin install https://github.com/openartifactsai/open-artifacts-agy'],
        note: null,
      },
      {
        id: 'opencode',
        title: 'OpenCode',
        detected: true,
        detectedBy: 'cli',
        pluginState: 'absent',
        installedVersion: null,
        pluginPath: null,
        installable: false,
        manualCommands: [],
        note: 'OpenCode 1.19.6 detected — the native plugin requires OpenCode 2. Use the shared skill instead.',
      },
    ],
    summary: { installedCount: 0, totalDetectedInstallable: 1, ready: false },
    manualCliCommand: 'npm install -g @openartifactsai/cli',
    recommendedPortCommand: 'open-artifacts config set serverPort 4820 && open-artifacts daemon restart',
    checkedAt: '2026-12-27T18:30:00.000Z',
    ...overrides,
  };
}

describe('OpenArtifactsWizardDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function buttonByText(label: string): HTMLButtonElement {
    const btn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    );
    if (!btn) throw new Error(`Button "${label}" not found`);
    return btn as HTMLButtonElement;
  }

  test('renders detected status and runs Install CLI action', async () => {
    const afterInstall = makeStatus({
      cliInstalled: true,
      cliVersion: '0.38.1',
      cliPath: '/usr/local/bin/open-artifacts',
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/open-artifacts/status') return jsonResponse(makeStatus());
      if (url === '/api/open-artifacts/action' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ action: 'install-cli' });
        return jsonResponse({
          status: 'ok',
          action: 'install-cli',
          message: 'Installed Open Artifacts CLI v0.38.1.',
          openArtifacts: afterInstall,
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose: vi.fn() }));
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('Open Artifacts Setup');
    expect(document.body.textContent).toContain('OpenCode 1.19.6');

    await act(async () => {
      buttonByText('Install CLI').click();
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('Installed Open Artifacts CLI v0.38.1.');
    expect(document.body.textContent).toContain('Installed v0.38.1');
  });

  test('shows port conflict warning and displays blocked manual command honestly', async () => {
    const conflictStatus = makeStatus({
      cliInstalled: true,
      cliVersion: '0.38.1',
      daemon: {
        running: true,
        url: 'http://127.0.0.1:4801',
        port: 4801,
        version: '0.38.1',
        portConflictWithKookr: true,
      },
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/open-artifacts/status') return jsonResponse(conflictStatus);
      return jsonResponse({
        status: 'blocked',
        action: 'configure-port',
        message: 'Open Artifacts blocked this config edit (agentAccess: protected).',
        manualCommands: ['open-artifacts config set serverPort 4820', 'open-artifacts daemon restart'],
        openArtifacts: conflictStatus,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose: vi.fn() }));
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('Port conflict');
    await act(async () => {
      buttonByText('Use port 4820').click();
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('agentAccess: protected');
    expect(document.body.textContent).toContain('open-artifacts config set serverPort 4820');
  });

  test('ignores Escape while an action is running and toggles manual harness commands', async () => {
    let resolveAction!: (r: Response) => void;
    const onClose = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/open-artifacts/status') return jsonResponse(makeStatus());
        return new Promise<Response>((resolve) => {
          resolveAction = resolve;
        });
      }),
    );

    await act(async () => {
      root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose }));
    });
    await act(async () => {});

    await act(async () => {
      buttonByText('Manual').click();
    });
    expect(document.body.textContent).toContain('open-artifacts-agy');

    await act(async () => {
      buttonByText('Install CLI').click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveAction(
        jsonResponse({
          status: 'ok',
          action: 'install-cli',
          message: 'Done',
          openArtifacts: makeStatus({ cliInstalled: true, cliVersion: '0.38.1' }),
        }),
      );
    });
    await act(async () => {});
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('ignores a stale Re-check GET that settles after an action succeeds', async () => {
    let statusCalls = 0;
    let resolveRecheck!: (r: Response) => void;
    const updatedEvents: OpenArtifactsStatus[] = [];
    const onUpdated = (event: Event) => {
      updatedEvents.push((event as CustomEvent<OpenArtifactsStatus>).detail);
    };
    window.addEventListener(OPEN_ARTIFACTS_UPDATED_EVENT, onUpdated);

    const installed = makeStatus({
      cliInstalled: true,
      cliVersion: '0.38.1',
      cliPath: '/usr/local/bin/open-artifacts',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/open-artifacts/status' || url === '/api/open-artifacts/status?fresh=1') {
          statusCalls += 1;
          if (statusCalls === 1) return jsonResponse(makeStatus());
          return new Promise<Response>((resolve) => {
            resolveRecheck = resolve;
          });
        }
        if (url === '/api/open-artifacts/action' && init?.method === 'POST') {
          return jsonResponse({
            status: 'ok',
            action: 'install-cli',
            message: 'Installed Open Artifacts CLI v0.38.1.',
            openArtifacts: installed,
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    try {
      await act(async () => {
        root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose: vi.fn() }));
      });
      await act(async () => {});

      await act(async () => {
        buttonByText('Re-check').click();
      });
      await act(async () => {
        buttonByText('Install CLI').click();
      });
      await act(async () => {});

      expect(document.body.textContent).toContain('Installed v0.38.1');
      expect(buttonByText('Re-check').disabled).toBe(false);

      await act(async () => {
        resolveRecheck(jsonResponse(makeStatus()));
      });
      await act(async () => {});

      expect(document.body.textContent).toContain('Installed v0.38.1');
      expect(
        Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Install CLI'),
      ).toBe(false);
      expect(updatedEvents.at(-1)?.cliInstalled).toBe(true);
    } finally {
      window.removeEventListener(OPEN_ARTIFACTS_UPDATED_EVENT, onUpdated);
    }
  });

  test('renders warn feedback styling when an update cannot be verified', async () => {
    const outdatedStatus = makeStatus({
      cliInstalled: true,
      cliVersion: '0.38.1',
      harnesses: [
        {
          id: 'claude-code',
          title: 'Claude Code',
          detected: true,
          detectedBy: 'cli',
          pluginState: 'outdated',
          installedVersion: '0.30.0',
          pluginPath: '/p',
          installable: true,
          manualCommands: [
            'claude plugin marketplace update open-artifacts',
            'claude plugin update open-artifacts@open-artifacts',
          ],
          note: null,
        },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/open-artifacts/status') return jsonResponse(outdatedStatus);
        return jsonResponse({
          status: 'warn',
          action: 'install-harness',
          message: 'Could not verify whether the Open Artifacts plugin for Claude Code updated. Check manually.',
          manualCommands: [
            'claude plugin marketplace update open-artifacts',
            'claude plugin update open-artifacts@open-artifacts',
          ],
          openArtifacts: outdatedStatus,
        });
      }),
    );

    await act(async () => {
      root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose: vi.fn() }));
    });
    await act(async () => {});

    await act(async () => {
      buttonByText('Update').click();
    });
    await act(async () => {});

    const banner = document.body.querySelector('.open-artifacts-feedback');
    expect(banner?.className).toContain('open-artifacts-feedback--warn');
    expect(banner?.className).not.toContain('open-artifacts-feedback--ok');
    expect(banner?.textContent).toContain('Could not verify whether the Open Artifacts plugin for Claude Code updated.');
    expect(banner?.textContent).toContain('claude plugin update open-artifacts@open-artifacts');
  });

  test('shows structured loading skeletons while status loads, header ready pill, and sticky footer Re-check with fresh=1', async () => {
    let resolveInitial!: (r: Response) => void;
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requestedUrls.push(url);
        if (requestedUrls.length === 1) {
          return new Promise<Response>((resolve) => {
            resolveInitial = resolve;
          });
        }
        return jsonResponse(
          makeStatus({
            cliInstalled: true,
            cliVersion: '0.38.1',
            summary: { installedCount: 1, totalDetectedInstallable: 1, ready: true },
          }),
        );
      }),
    );

    await act(async () => {
      root.render(React.createElement(OpenArtifactsWizardDialog, { isOpen: true, onClose: vi.fn() }));
    });

    const skeleton = document.body.querySelector('.open-artifacts-skeleton');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.getAttribute('aria-busy')).toBe('true');
    expect(document.body.querySelectorAll('.open-artifacts-skeleton__card').length).toBe(5);

    await act(async () => {
      resolveInitial(
        jsonResponse(
          makeStatus({
            summary: { installedCount: 0, totalDetectedInstallable: 1, ready: false },
          }),
        ),
      );
    });
    await act(async () => {});

    expect(document.body.querySelector('.open-artifacts-skeleton')).toBeNull();
    expect(document.body.querySelector('.open-artifacts-ready-pill')?.textContent?.trim()).toBe('0 / 1 Ready');

    const footer = document.body.querySelector('.r3-dialog__footer');
    expect(footer).not.toBeNull();
    const footerButtons = Array.from(footer!.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(footerButtons).toEqual(['Re-check', 'Done']);

    await act(async () => {
      buttonByText('Re-check').click();
    });
    await act(async () => {});

    expect(requestedUrls).toEqual([
      '/api/open-artifacts/status',
      '/api/open-artifacts/status?fresh=1',
    ]);
    expect(document.body.querySelector('.open-artifacts-ready-pill')?.textContent?.trim()).toBe('1 / 1 Ready');
  });
});
