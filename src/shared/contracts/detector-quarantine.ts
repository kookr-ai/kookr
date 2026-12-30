/**
 * Shared types and bounds for noisy anomaly-detector quarantine persistence
 * (Wave 3, I-06). Kept in its own contract file so server stores, routes, and
 * dashboard panels share one definition without widening core contract fanout.
 */

export type QuarantineTtlDays = 7 | 14;

export interface QuarantineEntry {
  detectorType: string;
  fireRate: number;
  fires: number;
  checks: number;
  shadowedAtIso: string;
  expiresAtIso: string;
  ttlDays: QuarantineTtlDays;
  /** Set when an operator manually restored this detector until `expiresAtIso`. */
  restoredAtIso?: string;
}

export const SAFE_DETECTOR_TYPE_PATTERN = /^[a-z0-9_.:-]{1,64}$/i;
export const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidQuarantineTtlDays(value: unknown): value is QuarantineTtlDays {
  return value === 7 || value === 14;
}

export function isSafeObjectKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_OBJECT_KEYS.has(key) && !(key in Object.prototype);
}
