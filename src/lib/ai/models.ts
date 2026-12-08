/**
 * Which Claude model the app calls, and what each one costs.
 *
 * Call sites never name a model. They take `defaultModel()`, which reads the
 * ANTHROPIC_MODEL env var, so switching models is a config change, not a code change.
 *
 * Prices are US dollars per million tokens (a token is roughly three quarters of a
 * word), copied from Anthropic's published first-party rates on PRICES_AS_OF.
 * Check them before quoting a cost to anyone: they change.
 */

export const DEFAULT_MODEL = 'claude-opus-5-5'

export function defaultModel(): string {
  return process.env.ANTHROPIC_MODEL || DEFAULT_MODEL
}

export const PRICES_AS_OF = '2026-11-03'

type Price = { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number }

/** Only models worth comparing for short text extraction. Add a row to compare another. */
export const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  // Haiku 5.5 costs more per token on prompts over 100K tokens. Ours are a few hundred.
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  'claude-fable-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
}

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/**
 * Cost of one call in dollars, from the token counts the API reported.
 * Returns null for a model with no price row, so an unknown model shows as
 * "cost unknown" instead of a made-up number.
 */
export function costUsd(model: string, usage: TokenUsage): number | null {
  const price = PRICES[model]
  if (!price) return null
  const cacheRead = price.cacheReadPerMTok ?? price.inputPerMTok * 0.1
  const cacheWrite = price.inputPerMTok * 1.25
  const dollars =
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      usage.cacheReadTokens * cacheRead +
      usage.cacheWriteTokens * cacheWrite) /
    1_000_000
  return Math.round(dollars * 1e8) / 1e8
}
