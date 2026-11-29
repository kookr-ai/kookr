#!/usr/bin/env node
// wisdom — the Conditional Wisdom CLI (issue #4316).
//
// Kookr runs the published `agent-wisdom` npm package the same way bin/nb.js
// runs `agent-notebook`. The logic lives in ./wisdom-lib.js; this entry only
// fixes which core pin applies: config/wisdom-core.fingerprint in the checkout
// this file belongs to, found from this file's own location. No environment
// variable and no working directory can point it elsewhere. See
// docs/reference/wisdom-store.md#locked-core.
import { fileURLToPath } from 'node:url';
import { main } from './wisdom-lib.js';

await main(fileURLToPath(new URL('../config/wisdom-core.fingerprint', import.meta.url)));
