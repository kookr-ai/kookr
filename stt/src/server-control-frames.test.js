import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('./backends/index.js', () => ({
  createTranscriptionBackend: () => ({ name: 'whisper', transcribe: vi.fn() }),
}));
vi.mock('./vad.js', () => ({
  loadVAD: vi.fn(),
  detectSpeech: vi.fn().mockResolvedValue({ hasSpeech: true }),
}));
vi.mock('./model-loader.js', () => ({
  loadModel: vi.fn(),
  isModelLoaded: () => false,
  getModelVersion: () => 'unused',
  getRuntimeInfo: () => ({ backend: 'wasm', device: 'cpu' }),
}));
vi.mock('./warmup.js', () => ({
  warmupTranscriptionBackend: vi.fn().mockResolvedValue({ ok: true }),
}));

let stt;
let client;

afterEach(async () => {
  client?.terminate();
  client = undefined;
  if (stt) {
    for (const ws of stt.wss.clients) ws.terminate();
    await new Promise((resolve) => stt.wss.close(resolve));
    await new Promise((resolve) => stt.httpServer.close(resolve));
    stt = undefined;
  }
  vi.unstubAllEnvs();
});

test('ignores non-object JSON control frames without crashing or rejecting', async () => {
  vi.stubEnv('PORT', '0');
  stt = await import('./server.js');
  const listening = once(stt.httpServer, 'listening');
  await stt.startServer();
  await listening;

  client = new WebSocket(`ws://127.0.0.1:${stt.httpServer.address().port}`);
  await once(client, 'open');

  const unhandled = [];
  const onRejection = (err) => unhandled.push(err);
  process.on('unhandledRejection', onRejection);
  try {
    for (const frame of ['null', 'true', 'false', '42', '"ping"', '[]']) {
      const pong = new Promise((resolve, reject) => {
        const onMessage = (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.type === 'pong') {
            client.off('message', onMessage);
            resolve(message);
          }
        };
        client.once('error', reject);
        client.on('message', onMessage);
      });

      client.send(frame);
      client.send(JSON.stringify({ type: 'ping' }));
      expect(await pong).toEqual({ type: 'pong' });
    }
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('docker-compose binds kookr-stt to localhost by default', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  expect(compose).toContain('"${KOOKR_STT_BIND_HOST:-127.0.0.1}:${KOOKR_STT_PORT:-8003}:8003"');
});
