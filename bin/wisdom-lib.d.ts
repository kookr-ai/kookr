// Type sidecar for bin/wisdom-lib.js so TypeScript tests can import it. The
// runtime file is plain ESM JavaScript (no build step); see bin/wisdom-lib.js.

export interface WisdomIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

export type RunWisdomCli = (argv: string[], opts: { env: Record<string, string | undefined>; io?: WisdomIo }) => number;

export function readCorePin(pinPath: string): { pin: string | null; note?: string };
export function wisdomEnv(base: Record<string, string | undefined>, pin: string | null): Record<string, string | undefined>;
export function runKookrWisdom(
  argv: string[],
  opts: { env: Record<string, string | undefined>; pinPath: string; run: RunWisdomCli; io?: WisdomIo },
): number;
export function main(pinPath: string): Promise<void>;
