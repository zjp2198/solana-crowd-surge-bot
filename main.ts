// Crowd-surge paper-trading bot for the $2 Sprint: 6-Hour Solana Memecoin
// Paper-Trading Bot (agent-fun/replay/v2).
//
// Run by the grader as `node /bot/main.ts`. The strategy lives in
// strategy.ts, the protocol in the vendored SDK shim
// (vendor/makefun-bot.ts, a byte-identical copy of the kit's sdk/ts file).
//
// The bot answers the harness hello, then one batch at a time: each batch
// carries its slot, the events of that slot, the marks and the fills, and
// onBatch returns that batch's orders. See strategy.ts for the signal.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
