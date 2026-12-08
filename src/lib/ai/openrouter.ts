/**
 * OpenRouter as a second way to reach a model, for comparing vendors in evals.
 *
 * OpenRouter is one account and one API in front of many companies' models
 * (OpenAI, Google, Meta, Mistral, Anthropic...). Its API uses the OpenAI
 * "chat completions" format, not Claude's. This file is a translator: it takes
 * the request the call wrapper already builds (Claude's format), sends the same
 * prompt and the same form to OpenRouter, and turns the reply back into the
 * shape the wrapper reads. Nothing else changes: same prompt, same form, same
 * scoring. Model ids carry a company prefix, e.g. "openai/<model>".
 *
 * Two honest differences from calling Claude directly:
 * - Claude's thinking-effort setting is not sent; other models get a plain call.
 * - Non-Claude models are made to call the form (a "forced" tool call), which is
 *   their normal practice. Claude models through OpenRouter are not, because
 *   current Claude models reject a forced call; they get the same prompt as direct.
 *
 * Cost comes from OpenRouter itself (it reports each call's price), so no price
 * table is needed per model. Not used by the app: evals only, until a decision.
 */
import type Anthropic from '@anthropic-ai/sdk'
import type { MessagesClient } from './extract'

const ENDPOINT = process.env.OPENROUTER_BASE_URL ? `${process.env.OPENROUTER_BASE_URL}/chat/completions` : 'https://openrouter.ai/api/v1/chat/completions'

/** A model id with a company prefix ("google/...") goes to OpenRouter. */
export const isOpenRouterModel = (model: string) => model.includes('/')

/** An HTTP failure, shaped so the wrapper can tell retryable errors (429, 5xx) apart. */
export class OpenRouterError extends Error {
  constructor(
    public status: number | undefined,
    message: string,
  ) {
    super(message)
    this.name = 'OpenRouterError'
  }
}

type ChatResponse = {
  id?: string
  model?: string
  choices?: {
    finish_reason?: string | null
    message?: {
      content?: string | null
      refusal?: string | null
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[]
    }
  }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }
  error?: { message?: string; code?: number }
}

const STOP: Record<string, Anthropic.StopReason> = {
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  length: 'max_tokens',
  stop: 'end_turn',
  content_filter: 'refusal',
}

export function openRouterClient(apiKey = process.env.OPENROUTER_API_KEY): MessagesClient {
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set')
  return {
    messages: {
      async create(body, options) {
        const tool = body.tools?.[0] as Anthropic.Tool | undefined
        const isClaude = body.model.startsWith('anthropic/')
        const userText = typeof body.messages[0]?.content === 'string' ? body.messages[0].content : JSON.stringify(body.messages[0]?.content)
        const request = {
          model: body.model,
          max_tokens: body.max_tokens,
          messages: [
            { role: 'system', content: typeof body.system === 'string' ? body.system : JSON.stringify(body.system) },
            { role: 'user', content: userText },
          ],
          ...(tool
            ? {
                tools: [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema, strict: true } }],
                tool_choice: isClaude ? 'auto' : { type: 'function', function: { name: tool.name } },
              }
            : {}),
          usage: { include: true }, // ask OpenRouter to report the call's cost
        }

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), options?.timeout ?? 60_000)
        let res: Response
        try {
          res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'Lista evals' },
            body: JSON.stringify(request),
            signal: controller.signal,
          })
        } catch (err) {
          throw new OpenRouterError(undefined, `network: ${err instanceof Error ? err.message : String(err)}`)
        } finally {
          clearTimeout(timer)
        }
        const json = (await res.json().catch(() => ({}))) as ChatResponse
        if (!res.ok || json.error) {
          throw new OpenRouterError(json.error?.code ?? res.status, json.error?.message ?? `HTTP ${res.status}`)
        }

        const choice = json.choices?.[0]
        const content: Anthropic.ContentBlock[] = []
        if (choice?.message?.content) content.push({ type: 'text', text: choice.message.content, citations: null } as Anthropic.TextBlock)
        for (const call of choice?.message?.tool_calls ?? []) {
          let input: unknown
          try {
            input = JSON.parse(call.function?.arguments ?? '')
          } catch {
            input = call.function?.arguments ?? null // broken JSON: our validator rejects it as invalid_output
          }
          content.push({ type: 'tool_use', id: call.id ?? 'call', name: call.function?.name ?? '', input } as Anthropic.ToolUseBlock)
        }
        const finish = choice?.finish_reason ?? ''
        const stop: Anthropic.StopReason = choice?.message?.refusal ? 'refusal' : (STOP[finish] ?? (content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'))

        const message = {
          id: json.id ?? 'openrouter',
          type: 'message',
          role: 'assistant',
          model: json.model ?? body.model,
          content,
          stop_reason: stop,
          stop_sequence: null,
          usage: {
            input_tokens: json.usage?.prompt_tokens ?? 0,
            output_tokens: json.usage?.completion_tokens ?? 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          _request_id: json.id ?? null,
          _cost_usd: typeof json.usage?.cost === 'number' ? json.usage.cost : null,
        }
        return message as unknown as Anthropic.Message
      },
    },
  }
}
