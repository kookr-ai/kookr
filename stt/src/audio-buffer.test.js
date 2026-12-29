/**
 * Tests for AudioBuffer — alignment safety and data integrity.
 *
 * Node.js `ws` library returns pooled Buffers whose byteOffset can be odd.
 * AudioBuffer.addChunk() must handle this without crashing.
 */

import { describe, test, expect } from 'vitest';
import { AudioBuffer, DEFAULT_MAX_BUFFER_SECONDS } from './audio-buffer.js';

// -- Helpers ------------------------------------------------------------------

/** Create a Buffer containing a known Int16 PCM pattern (ascending ramp). */
function createPCMBuffer(sampleCount) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    buf.writeInt16LE((i * 100) % 32000, i * 2); // ramp with wrap to stay in Int16 range
  }
  return buf;
}

/**
 * Simulate a Node.js pooled Buffer with a specific byteOffset.
 *
 * Node.js Buffer.allocUnsafe() for small sizes uses an internal 8 KB pool.
 * The returned Buffer is a view into that pool with an arbitrary byteOffset.
 * We replicate this by slicing from a larger buffer.
 */
function createPooledBuffer(data, desiredByteOffset) {
  const backing = Buffer.alloc(desiredByteOffset + data.byteLength);
  data.copy(backing, desiredByteOffset);
  return backing.subarray(desiredByteOffset);
}

// -- Tests --------------------------------------------------------------------

describe('AudioBuffer', () => {
  describe('happy path', () => {
    test('aligned buffer (byteOffset=0) works correctly', () => {
      const ab = new AudioBuffer();
      const pcm = createPCMBuffer(50);

      expect(pcm.byteOffset).toBe(0);
      ab.addChunk(pcm);

      const audio = ab.getAudio();
      expect(audio.length).toBe(50);
      expect(audio[0]).toBeCloseTo(0);
      expect(audio[1]).toBeCloseTo(100 / 32768, 4);
    });

    test('even byteOffset (2, 4, 6...) works correctly', () => {
      const ab = new AudioBuffer();
      const rawData = createPCMBuffer(50);
      const pooled = createPooledBuffer(rawData, 2);

      expect(pooled.byteOffset % 2).toBe(0);
      ab.addChunk(pooled);
      expect(ab.getAudio().length).toBe(50);
    });

    test('multiple chunks accumulate correctly', () => {
      const ab = new AudioBuffer();
      ab.addChunk(createPCMBuffer(100));
      ab.addChunk(createPCMBuffer(200));
      ab.addChunk(createPCMBuffer(50));

      expect(ab.getAudio().length).toBe(350);
      expect(ab.duration()).toBeCloseTo(350 / 16000, 4);
    });
  });

  describe('alignment safety (fixed)', () => {
    test('odd byteOffset (1) no longer crashes — data is preserved', () => {
      const ab = new AudioBuffer();
      const rawData = createPCMBuffer(50);
      const unaligned = createPooledBuffer(rawData, 1);

      expect(unaligned.byteOffset % 2).toBe(1);

      // Should NOT throw — the fix copies to an aligned buffer
      ab.addChunk(unaligned);
      expect(ab.getAudio().length).toBe(50);

      // Verify data integrity: first sample should match original
      expect(ab.getAudio()[0]).toBeCloseTo(0);
      expect(ab.getAudio()[1]).toBeCloseTo(100 / 32768, 4);
    });

    test('odd byteOffset (3) no longer crashes', () => {
      const ab = new AudioBuffer();
      const rawData = createPCMBuffer(50);
      const unaligned = createPooledBuffer(rawData, 3);

      expect(unaligned.byteOffset % 2).toBe(1);
      ab.addChunk(unaligned);
      expect(ab.getAudio().length).toBe(50);
    });

    test('mixed aligned/unaligned chunks all preserved', () => {
      const ab = new AudioBuffer();

      // Chunk 1: aligned
      ab.addChunk(createPCMBuffer(1000));

      // Chunk 2: unaligned — now handled safely
      const rawData = createPCMBuffer(1000);
      const unaligned = createPooledBuffer(rawData, 1);
      ab.addChunk(unaligned);

      // Chunk 3: aligned
      ab.addChunk(createPCMBuffer(1000));

      // All 3000 samples preserved — zero audio loss
      expect(ab.getAudio().length).toBe(3000);
    });
  });

  describe('rolling-window bound', () => {
    test('trims oldest samples once the window is exceeded', () => {
      // Window of 100 samples; feed 250 in chunks of 50.
      const ab = new AudioBuffer(16000, 100);
      for (let i = 0; i < 5; i++) ab.addChunk(createPCMBuffer(50));

      expect(ab._totalSamples).toBe(100);
      expect(ab.getAudio().length).toBe(100);
    });

    test('keeps the most recent samples (front is dropped, tail preserved)', () => {
      const ab = new AudioBuffer(16000, 3);

      // Distinct single-sample chunks so we can identify which survive.
      const mk = (v) => {
        const b = Buffer.alloc(2);
        b.writeInt16LE(v, 0);
        return b;
      };
      ab.addChunk(mk(1000));
      ab.addChunk(mk(2000));
      ab.addChunk(mk(3000));
      ab.addChunk(mk(4000));
      ab.addChunk(mk(5000));

      const audio = ab.getAudio();
      expect(audio.length).toBe(3);
      // Oldest (1000, 2000) trimmed; newest three retained in order.
      expect(audio[0]).toBeCloseTo(3000 / 32768, 4);
      expect(audio[1]).toBeCloseTo(4000 / 32768, 4);
      expect(audio[2]).toBeCloseTo(5000 / 32768, 4);
    });

    test('slices a straddling chunk at the window boundary', () => {
      // Window 75; a single 100-sample chunk must be trimmed to its last 75.
      const ab = new AudioBuffer(16000, 75);
      ab.addChunk(createPCMBuffer(100));

      const audio = ab.getAudio();
      expect(audio.length).toBe(75);
      // Sample at original index 25 becomes index 0 after front trim.
      expect(audio[0]).toBeCloseTo(((25 * 100) % 32000) / 32768, 4);
    });

    test('does not trim when total is exactly at the cap (boundary)', () => {
      const ab = new AudioBuffer(16000, 100);
      ab.addChunk(createPCMBuffer(100));
      expect(ab._totalSamples).toBe(100);
      expect(ab.getAudio().length).toBe(100);
      expect(ab.trimmedSamples).toBe(0);
    });

    test('maxSamples <= 0 disables trimming (unbounded)', () => {
      const ab = new AudioBuffer(16000, 0);
      for (let i = 0; i < 10; i++) ab.addChunk(createPCMBuffer(1000));
      expect(ab.getAudio().length).toBe(10000);
      expect(ab.trimmedSamples).toBe(0);
    });

    test('negative maxSamples also disables trimming', () => {
      const ab = new AudioBuffer(16000, -1);
      for (let i = 0; i < 10; i++) ab.addChunk(createPCMBuffer(1000));
      expect(ab.getAudio().length).toBe(10000);
      expect(ab.trimmedSamples).toBe(0);
    });

    test('trimmedSamples reports how many front samples were dropped', () => {
      const ab = new AudioBuffer(16000, 100);
      for (let i = 0; i < 5; i++) ab.addChunk(createPCMBuffer(50)); // 250 total
      // Window keeps the last 100; 150 trimmed off the front.
      expect(ab.trimmedSamples).toBe(150);
      expect(ab.trimmedSamples + ab._totalSamples).toBe(250);
    });

    test('default cap derives from DEFAULT_MAX_BUFFER_SECONDS', () => {
      const ab = new AudioBuffer();
      expect(ab.maxSamples).toBe(DEFAULT_MAX_BUFFER_SECONDS * 16000);
    });

    test('clear() resets a trimmed buffer', () => {
      const ab = new AudioBuffer(16000, 100);
      for (let i = 0; i < 5; i++) ab.addChunk(createPCMBuffer(50));
      ab.clear();
      expect(ab.getAudio().length).toBe(0);
      expect(ab.duration()).toBe(0);
      expect(ab.trimmedSamples).toBe(0);
    });
  });

  describe('odd-length PCM chunk framing (#4687)', () => {
    test('carries a trailing byte across chunks and keeps integer sample counts and cache reuse', () => {
      const ab = new AudioBuffer(16000, 4);
      const samples = [1000, -2000, 3000, 4000, 5000];
      const full = Buffer.alloc(samples.length * 2);
      samples.forEach((v, i) => full.writeInt16LE(v, i * 2));

      // Split after 3 bytes (1 full sample + 1 leftover byte), then send the remaining 7 bytes.
      ab.addChunk(full.subarray(0, 3));
      expect(Number.isInteger(ab._totalSamples)).toBe(true);
      expect(ab._totalSamples).toBe(1);
      const firstAudio = ab.getAudio();
      expect(firstAudio.length).toBe(1);
      expect(ab.getAudio()).toBe(firstAudio);
      expect(firstAudio[0]).toBeCloseTo(1000 / 32768, 4);

      ab.addChunk(full.subarray(3));
      expect(ab.trimmedSamples).toBe(1);
      expect(Number.isInteger(ab.trimmedSamples)).toBe(true);
      expect(ab._totalSamples).toBe(4);
      const trimmed = ab.getAudio();
      expect(trimmed.length).toBe(4);
      expect(trimmed[0]).toBeCloseTo(-2000 / 32768, 4);
      expect(trimmed[1]).toBeCloseTo(3000 / 32768, 4);
      expect(trimmed[2]).toBeCloseTo(4000 / 32768, 4);
      expect(trimmed[3]).toBeCloseTo(5000 / 32768, 4);
    });

    test('reassembles two 1-byte chunks into the exact Int16 sample', () => {
      const ab = new AudioBuffer();
      const single = Buffer.alloc(2);
      single.writeInt16LE(16384, 0); // 0.5

      ab.addChunk(single.subarray(0, 1));
      expect(ab._totalSamples).toBe(0);
      expect(ab.duration()).toBe(0);

      ab.addChunk(single.subarray(1, 2));
      expect(ab._totalSamples).toBe(1);
      expect(ab.getAudio().length).toBe(1);
      expect(ab.getAudio()[0]).toBeCloseTo(0.5, 5);
    });

    test('handles odd byteOffset together with odd byteLength', () => {
      const ab = new AudioBuffer();
      const raw = Buffer.alloc(5);
      raw.writeInt16LE(1234, 0);
      raw.writeInt16LE(5678, 2);
      raw[4] = 0x00;
      const unaligned = createPooledBuffer(raw, 1);

      ab.addChunk(unaligned);
      expect(ab._totalSamples).toBe(2);
      expect(ab.getAudio()[0]).toBeCloseTo(1234 / 32768, 4);
      expect(ab.getAudio()[1]).toBeCloseTo(5678 / 32768, 4);

      ab.addChunk(Buffer.from([0x40])); // 0x4000 = 16384 -> 0.5
      expect(ab._totalSamples).toBe(3);
      expect(ab.getAudio()[2]).toBeCloseTo(0.5, 5);
    });

    test('clear() discards any pending trailing byte', () => {
      const ab = new AudioBuffer();
      ab.addChunk(Buffer.from([0xff]));
      ab.clear();
      const sample = Buffer.alloc(2);
      sample.writeInt16LE(8192, 0);
      ab.addChunk(sample);
      expect(ab.getAudio().length).toBe(1);
      expect(ab.getAudio()[0]).toBeCloseTo(0.25, 5);
    });
  });
});
