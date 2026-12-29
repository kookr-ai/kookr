// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useSTT } from './useSTT.js';

function createFakeMediaStream(): MediaStream {
  return {
    getTracks: () => [{ stop: vi.fn() }],
    getAudioTracks: () => [{ getSettings: () => ({ sampleRate: 16_000 }), muted: false, readyState: 'live', stop: vi.fn() }],
  } as unknown as MediaStream;
}

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
}

describe('useSTT audio cleanup', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.unstubAllGlobals();
  });

  test('swallows AudioContext.close() rejection during teardown without an unhandled rejection', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const close = vi.fn().mockRejectedValue(new Error('close failed'));
    vi.stubGlobal('WebSocket', FakeWebSocket);
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(createFakeMediaStream()) },
    });
    vi.stubGlobal('AudioContext', vi.fn().mockImplementation(function () {
      return {
        state: 'running',
        sampleRate: 16_000,
        destination: {},
        close,
        createMediaStreamSource: () => ({ connect: vi.fn() }),
        createScriptProcessor: () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }),
      };
    }));

    let latest: ReturnType<typeof useSTT> | null = null;
    function Harness() {
      latest = useSTT('ws://127.0.0.1:9999/stt', 'en', () => {}, 'owner-close-reject');
      return null;
    }

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(React.createElement(Harness));
      });
      await act(async () => {
        await latest!.start();
      });
      await act(async () => {
        root!.unmount();
      });
      root = null;

      await Promise.resolve();
      await Promise.resolve();
      expect(close).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
