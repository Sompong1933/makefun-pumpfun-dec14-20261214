// Entry point for the Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
// The grader runs `node main.ts`; it speaks hello/batch/orders over stdio
// via the vendored make.fun SDK shim, with the strategy in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
