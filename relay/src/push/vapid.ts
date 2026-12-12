// web-push 4 is ESM with named exports only. Its setVapidDetails/generateRequestDetails are exported unbound
// (they lose `this`), and @types/web-push still declares them callable; pass vapidDetails per send instead.
// The sender in fanout.ts is covered by a no-injected-sender test in relay/__tests__/push.test.ts.
import * as webpush from 'web-push';

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  version: number;
  rotatedAt: string;
}

export interface VapidKeyStore {
  current(): VapidKeyPair;
  rotate(now?: Date): VapidKeyPair;
}

export function createVapidKeyStore(initial?: Pick<VapidKeyPair, 'publicKey' | 'privateKey'>): VapidKeyStore {
  let version = 1;
  let pair = makePair(version, initial);

  return {
    current: () => pair,
    rotate(now = new Date()): VapidKeyPair {
      version += 1;
      pair = makePair(version, undefined, now);
      return pair;
    },
  };
}

function makePair(
  version: number,
  initial?: Pick<VapidKeyPair, 'publicKey' | 'privateKey'>,
  now = new Date(),
): VapidKeyPair {
  const generated = initial ?? webpush.generateVAPIDKeys();
  return {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    version,
    rotatedAt: now.toISOString(),
  };
}
