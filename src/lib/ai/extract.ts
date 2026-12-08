/**
 * The one way this app asks Claude to turn text into structured fields.
 *
 * Feature-agnostic: the close-out note uses it first, document → ledger reuses it.
 * A feature hands over a prompt version, a system prompt, one tool (the "form" the
 * model must fill in, described as a JSON schema) and the input text. It gets back
 * the filled-in form plus an ExtractionRecord: everything about the call that we
 * would want to look at later (what came back, which model, how long, how many
 * tokens, what it cost).
 *
 * How the structure is guaranteed. Current Claude models reject a request that
 * forces a tool call (`tool_choice: tool` returns a 400 on Opus 5.5, Sonnet 5.5
 * and Fable), so the tool is marked `strict: true` instead, which guarantees that
 * any call matches the schema exactly, and the prompt tells the model to always
 * call it. A reply with no tool call is recorded as `no_tool_call`, never guessed at.
 *
 * It never throws for a bad model reply. Every outcome, including an API error,
 * comes back as a record with a status, so a failed call is still logged.
 */
import { randomUUID } from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import { getAnthropic } from '../anthropic'
import { costUsd, defaultModel } from './models'
import { jsonlSink, type ExtractionSink } from './extraction-log'
import { isOpenRouterModel, openRouterClient, OpenRouterError } from './openrouter'

export type ExtractionStatus =
  | 'ok'
  | 'no_tool_call' // the model answered in prose instead of filling in the form
  | 'invalid_output' // it filled in the form, but our own checks rejected the values
  | 'truncated' // the reply hit the max_tokens cap and was cut off
  | 'refusal' // a safety classifier declined the request
  | 'error' // the API call itself failed (network, rate limit, bad key)

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * One row per model call. Flat on purpose: it maps one-to-one onto a future
 * `Extraction` database table (JSON columns for rawOutput and parsed).
 */
export type ExtractionRecord = {
  id: string
  createdAt: string // ISO timestamp
  feature: string // e.g. "closeout"
  promptVersion: string // e.g. "closeout-v1"; bump it whenever the prompt or schema changes
  environment: string // "app" | "eval" | "dry-run"
  subjectType: string | null // what the call was about, e.g. "cleaning"
  subjectId: string | null
  evalRunId: string | null
  modelRequested: string
  modelServed: string | null // what the API says actually answered
  effort: Effort | null
  status: ExtractionStatus
  stopReason: string | null
  input: string // the text we sent
  rawOutput: unknown // the model's reply content, untouched
  parsed: unknown // the validated fields, or null
  confidence: string | null // the model's own rating; unproven until evals calibrate it
  latencyMs: number | null // the final attempt only, retries and waits excluded
  attempts: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null
  requestId: string | null
  errorMessage: string | null
}

export type ExtractionResult<T> =
  | { ok: true; data: T; record: ExtractionRecord }
  | { ok: false; data: null; record: ExtractionRecord }

/** The slice of the SDK client the wrapper uses. Evals pass a fake one for dry runs. */
export type MessagesClient = {
  messages: {
    create(
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { maxRetries?: number; timeout?: number },
    ): PromiseLike<Anthropic.Message>
  }
}

/** A feature's own check on the tool input. Return the typed value, or throw with the reason. */
export type Validator<T> = (toolInput: unknown) => T

export type ExtractionRequest<T> = {
  feature: string
  promptVersion: string
  system: string
  /** JSON-schema tool. Needs `additionalProperties: false` and every property in `required`. */
  tool: Anthropic.Tool
  input: string
  validate: Validator<T>
  /** Picks the confidence value out of the validated result, if the feature has one. */
  confidenceOf?: (data: T) => string | null
  model?: string
  /** How hard the model thinks. Low is right for short extraction; null leaves it out. */
  effort?: Effort | null
  maxTokens?: number
  timeoutMs?: number
  maxAttempts?: number
  environment?: string
  subjectType?: string
  subjectId?: string
  evalRunId?: string
  client?: MessagesClient
  /** Where the record goes. Defaults to a JSON-lines file; pass null to write nothing. */
  sink?: ExtractionSink | null
}

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504, 529])
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function runExtraction<T>(req: ExtractionRequest<T>): Promise<ExtractionResult<T>> {
  const model = req.model ?? defaultModel()
  const effort = req.effort === undefined ? 'low' : req.effort
  const maxAttempts = req.maxAttempts ?? 3

  const record: ExtractionRecord = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    feature: req.feature,
    promptVersion: req.promptVersion,
    environment: req.environment ?? 'app',
    subjectType: req.subjectType ?? null,
    subjectId: req.subjectId ?? null,
    evalRunId: req.evalRunId ?? null,
    modelRequested: model,
    modelServed: null,
    effort,
    status: 'error',
    stopReason: null,
    input: req.input,
    rawOutput: null,
    parsed: null,
    confidence: null,
    latencyMs: null,
    attempts: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    requestId: null,
    errorMessage: null,
  }

  const finish = async (data: T | null): Promise<ExtractionResult<T>> => {
    const sink = req.sink === undefined ? jsonlSink() : req.sink
    if (sink) {
      try {
        await sink(record)
      } catch (err) {
        // Losing a log line must not lose the cleaner's note.
        console.error('[ai] could not write the extraction record:', err)
      }
    }
    return data !== null && record.status === 'ok'
      ? { ok: true, data, record }
      : { ok: false, data: null, record }
  }

  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: req.maxTokens ?? 16000,
    system: req.system,
    tools: [{ ...req.tool, strict: true }],
    messages: [{ role: 'user', content: req.input }],
    ...(effort && !isOpenRouterModel(model) ? { output_config: { effort } } : {}),
  }

  let response: Anthropic.Message | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    record.attempts = attempt
    const started = Date.now()
    try {
      // A model id with a company prefix ("google/...") goes through OpenRouter; see openrouter.ts.
      const client = req.client ?? (isOpenRouterModel(model) ? openRouterClient() : getAnthropic())
      // The SDK's own retries are off so that latency is one attempt, not a sum.
      response = await client.messages.create(body, { maxRetries: 0, timeout: req.timeoutMs ?? 60_000 })
      record.latencyMs = Date.now() - started
      break
    } catch (err) {
      record.latencyMs = Date.now() - started
      const status = err instanceof Anthropic.APIError || err instanceof OpenRouterError ? err.status : undefined
      const connection = err instanceof Anthropic.APIConnectionError || (err instanceof OpenRouterError && err.status === undefined)
      record.errorMessage = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      const retryable = connection || (status !== undefined && RETRYABLE.has(status))
      if (!retryable || attempt === maxAttempts) return finish(null)
      await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250)
    }
  }
  if (!response) return finish(null)

  record.errorMessage = null
  record.modelServed = response.model
  record.stopReason = response.stop_reason
  record.rawOutput = response.content
  record.requestId = (response as { _request_id?: string | null })._request_id ?? null
  const usage = {
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
  }
  Object.assign(record, usage)
  // OpenRouter reports each call's own price; for Claude direct, work it out from the price table.
  const reported = (response as { _cost_usd?: number | null })._cost_usd
  record.costUsd = typeof reported === 'number' ? reported : costUsd(response.model, usage)

  if (response.stop_reason === 'refusal') {
    record.status = 'refusal'
    return finish(null)
  }
  if (response.stop_reason === 'max_tokens') {
    record.status = 'truncated'
    return finish(null)
  }

  const call = response.content.find(
    (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use' && block.name === req.tool.name,
  )
  if (!call) {
    record.status = 'no_tool_call'
    return finish(null)
  }

  try {
    const data = req.validate(call.input)
    record.parsed = data
    record.confidence = req.confidenceOf ? req.confidenceOf(data) : null
    record.status = 'ok'
    return finish(data)
  } catch (err) {
    record.status = 'invalid_output'
    record.errorMessage = err instanceof Error ? err.message : String(err)
    return finish(null)
  }
}
