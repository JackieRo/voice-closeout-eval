/**
 * Shared pieces of the eval runner. Nothing in here knows about close-out notes:
 * a feature plugs in by writing an EvalSuite (see evals/closeout/suite.ts).
 *
 * An "eval" is a repeatable test of a model on a fixed list of inputs with known
 * right answers (the "golden set"), so that a change of prompt or model can be
 * judged by numbers instead of by impression.
 */
import type Anthropic from '@anthropic-ai/sdk'
import type { Effort, ExtractionResult, MessagesClient } from '../../src/lib/ai/extract'
import type { ExtractionSink } from '../../src/lib/ai/extraction-log'

/** One yes/no judgment about one field of one answer. */
export type Check = {
  name: string
  pass: boolean
  detail: string
  /** A gating check must pass for the case to pass. Others are reported only. */
  gating: boolean
}

export type RunOptions = {
  model: string
  effort: Effort | null
  environment: string
  evalRunId: string
  client?: MessagesClient
  sink: ExtractionSink | null
}

export interface EvalSuite<Case, Output> {
  name: string
  promptVersion: string
  toolName: string
  defaultSetPath: string
  /** Characters of prompt and schema sent with every call, for the cost estimate. */
  fixedPromptChars: number
  /** Validates a golden-set file. Throws one Error listing every problem found. */
  parseSet(raw: unknown): Case[]
  id(c: Case): string
  input(c: Case): string
  /** Labels to break results down by, e.g. { language: "es", category: "easy" }. */
  tags(c: Case): Record<string, string>
  run(c: Case, options: RunOptions): Promise<ExtractionResult<Output>>
  score(c: Case, output: Output): Check[]
  /** For dry runs: a raw model answer that is right for this case. */
  oracle(c: Case): unknown
  /** For dry runs: the raw "said nothing" answer, which should fail nearly every case. */
  blank(): unknown
  /** True when the right answer for this case is itself blank. */
  expectsBlank(c: Case): boolean
  /** For dry runs: a raw answer our validator must reject. */
  invalid(): unknown
}

// ── Canned model replies, so the whole pipeline can run with no API key ──

type Reply = { toolInput?: unknown; text?: string; stopReason?: Anthropic.Message['stop_reason']; throws?: Error }

/** A stand-in for the SDK client that answers from a function instead of the network. */
export function cannedClient(toolName: string, reply: (body: Anthropic.MessageCreateParamsNonStreaming) => Reply): MessagesClient {
  return {
    messages: {
      async create(body) {
        const r = reply(body)
        if (r.throws) throw r.throws
        const content: unknown[] = []
        if (r.text !== undefined) content.push({ type: 'text', text: r.text })
        if (r.toolInput !== undefined) content.push({ type: 'tool_use', id: 'toolu_canned', name: toolName, input: r.toolInput })
        const promptChars = JSON.stringify([body.system, body.tools, body.messages]).length
        return {
          id: 'msg_canned',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content,
          stop_reason: r.stopReason ?? (r.toolInput !== undefined ? 'tool_use' : 'end_turn'),
          stop_sequence: null,
          // Made-up token counts, so cost and latency maths has something to chew on.
          usage: { input_tokens: Math.ceil(promptChars / 4), output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        } as unknown as Anthropic.Message
      },
    },
  }
}

// ── Small statistics ──

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

/**
 * The range the true pass rate plausibly sits in, given how few cases there are
 * (a 95% Wilson interval). With 20 cases, 18 passing is "90%" but honestly
 * "somewhere between about 70% and 97%".
 */
export function wilson(pass: number, n: number): { low: number; high: number } | null {
  if (n === 0) return null
  const z = 1.96
  const p = pass / n
  const centre = p + (z * z) / (2 * n)
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  const denom = 1 + (z * z) / n
  return { low: Math.max(0, (centre - margin) / denom), high: Math.min(1, (centre + margin) / denom) }
}

export const pct = (pass: number, n: number): string => (n === 0 ? 'n/a' : `${Math.round((pass / n) * 100)}%`)

/** Runs tasks a few at a time, keeping results in input order. */
export async function pool<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return results
}

/** True when `matches` can pair every expected entry with a different actual entry. */
export function canPairAll<E, A>(expected: E[], actual: A[], matches: (e: E, a: A) => boolean): boolean {
  const used = new Array<boolean>(actual.length).fill(false)
  const place = (i: number): boolean => {
    if (i === expected.length) return true
    for (let j = 0; j < actual.length; j++) {
      if (used[j] || !matches(expected[i], actual[j])) continue
      used[j] = true
      if (place(i + 1)) return true
      used[j] = false
    }
    return false
  }
  return place(0)
}
