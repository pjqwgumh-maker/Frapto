// SPDX-License-Identifier: Apache-2.0
//
// The numbers that steer compaction. Everything derives from the size of the context window, which Relay does
// not report per route (3b-1 plan, "Relay requests" 1): the user sets it, and a window that is too large only
// means compaction comes late (the reactive path in the loop then catches an overflow).

export interface ContextSettings {
  /** The model's context window, in tokens. Default 128_000. */
  windowTokens: number;
  /** Compact automatically when the next request is estimated above this share of the window (spec 7.4). */
  triggerRatio: number;
  /** Above this share a failed summary is followed by elision, then by stopping. */
  hardRatio: number;
  /** The newest tokens that are never summarised. Default 25% of the window. */
  keepRecentTokens: number;
  /** The most the summary may use; also the request's `maxTokens`. */
  summaryMaxTokens: number;
  /** The most the summariser is sent. Default 50% of the window. */
  summarizerInputTokens: number;
  /** undefined = the conversation's own route. */
  summarizerRoute: string | undefined;
  summarizerTimeoutMs: number;
  /** After a failure or a success, no automatic retry until the history has grown by this much. Default 10%. */
  minGrowthTokens: number;
  maxAutoPerTurn: number;
  autoCompact: boolean;
}

export const DEFAULT_WINDOW_TOKENS = 128_000;
const MAX_WINDOW_TOKENS = 2_000_000;
const MAX_TIMER_MS = 2_147_483_647;

function check(key: string, ok: boolean): void {
  // only the key name: the value may come from a config file and is not echoed
  if (!ok) throw new RangeError(`context settings: ${key} is not valid`);
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Settings with every default filled in. Throws a RangeError naming the key (never the value) for nonsense. */
export function defaultContextSettings(o: Partial<ContextSettings> = {}): ContextSettings {
  const windowTokens = o.windowTokens ?? DEFAULT_WINDOW_TOKENS;
  check(
    'windowTokens',
    isNum(windowTokens) && windowTokens >= 1 && windowTokens <= MAX_WINDOW_TOKENS,
  );
  const triggerRatio = o.triggerRatio ?? 0.8;
  const hardRatio = o.hardRatio ?? 0.95;
  check('triggerRatio', isNum(triggerRatio) && triggerRatio >= 0.5 && triggerRatio <= 0.9);
  check('hardRatio', isNum(hardRatio) && hardRatio > 0.5 && hardRatio <= 1);
  check('triggerRatio', triggerRatio < hardRatio);
  const keep = o.keepRecentTokens;
  const keepRecentTokens =
    keep === undefined || keep === 0 ? Math.floor(windowTokens * 0.25) : keep;
  check(
    'keepRecentTokens',
    isNum(keepRecentTokens) && keepRecentTokens >= 0 && keepRecentTokens < windowTokens,
  );
  const summaryMaxTokens = o.summaryMaxTokens ?? 2_000;
  check(
    'summaryMaxTokens',
    isNum(summaryMaxTokens) && summaryMaxTokens >= 1 && summaryMaxTokens <= windowTokens,
  );
  const summarizerInputTokens = o.summarizerInputTokens ?? Math.floor(windowTokens * 0.5);
  check('summarizerInputTokens', isNum(summarizerInputTokens) && summarizerInputTokens >= 1);
  const summarizerTimeoutMs = o.summarizerTimeoutMs ?? 120_000;
  check(
    'summarizerTimeoutMs',
    isNum(summarizerTimeoutMs) && summarizerTimeoutMs >= 1 && summarizerTimeoutMs <= MAX_TIMER_MS,
  );
  const minGrowthTokens = o.minGrowthTokens ?? Math.floor(windowTokens * 0.1);
  check('minGrowthTokens', isNum(minGrowthTokens) && minGrowthTokens >= 0);
  const maxAutoPerTurn = o.maxAutoPerTurn ?? 3;
  check(
    'maxAutoPerTurn',
    Number.isInteger(maxAutoPerTurn) && maxAutoPerTurn >= 0 && maxAutoPerTurn <= 100,
  );
  const route = o.summarizerRoute;
  check('summarizerRoute', route === undefined || typeof route === 'string');
  return {
    windowTokens,
    triggerRatio,
    hardRatio,
    keepRecentTokens,
    summaryMaxTokens,
    summarizerInputTokens,
    summarizerRoute: route === undefined || route === '' ? undefined : route,
    summarizerTimeoutMs,
    minGrowthTokens,
    maxAutoPerTurn,
    autoCompact: o.autoCompact ?? true,
  };
}
