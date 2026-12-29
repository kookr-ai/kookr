/**
 * Parse a numeric CLI flag value strictly, rejecting empty or whitespace-only
 * strings before calling `Number(...)` (which otherwise coerces them to `0`).
 */
export function parseFiniteCliNumber(
  label: string,
  raw: string,
  makeError: (message: string) => Error,
): number {
  if (raw.trim() === '') {
    throw makeError(`${label} must be a number (got empty value)`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw makeError(`${label} must be a number (got ${raw})`);
  }
  return n;
}
