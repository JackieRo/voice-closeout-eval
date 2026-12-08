/**
 * The translate eval: does the host's translation of a cleaner's note keep every
 * fact, add nothing, and read as the host's language? (product decision, 2026-12-08.)
 *
 * A translation has many right wordings, so the checks look for what must survive
 * (numbers, items, every "no"), not for one exact sentence. Whether it reads
 * naturally still needs a person, or later a second model as a judge.
 */
import {
  TRANSLATE_PROMPT_VERSION,
  TRANSLATE_TOOL,
  TRANSLATE_TOOL_NAME,
  translateNote,
  translateSystemPrompt,
  type Translation,
} from '../../src/features/closeout/translate'
import type { Check, EvalSuite } from '../lib/harness'

export type TranslateCase = {
  id: string
  source: string
  language: 'en' | 'es' | 'mixed'
  input: string
  expected: {
    alreadyInTarget: boolean
    /** Each inner list is "any one of these"; every inner list must appear in the translation. */
    mustMention: string[][]
  }
}

// Curly apostrophes and quotes count as straight ones (a model wrote doesn’t, the key says doesn't).
const plain = (text: string) =>
  text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"')
const mentions = (text: string, words: string[]) => words.some((word) => plain(text).includes(plain(word)))

/** Common Spanish words that should not survive in an English translation. */
const SPANISH_TELLS = [' el ', ' la ', ' los ', ' las ', ' que ', ' de ', ' una ', ' pero ', ' tambien ', ' cargas ', ' huespedes ']

function parseSet(raw: unknown): TranslateCase[] {
  const cases = (raw as { cases?: unknown })?.cases
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('golden set: "cases" must be a non-empty list')
  const problems: string[] = []
  const ids = new Set<string>()
  cases.forEach((entry, index) => {
    const c = entry as Partial<TranslateCase>
    const where = c?.id || `case #${index + 1}`
    if (!c?.id || ids.has(c.id)) problems.push(`${where}: needs a unique "id"`)
    else ids.add(c.id)
    if (typeof c?.input !== 'string' || !c.input.trim()) problems.push(`${where}: needs "input"`)
    if (!['en', 'es', 'mixed'].includes(c?.language as string)) problems.push(`${where}: "language" must be en, es or mixed`)
    const e = c?.expected
    if (typeof e?.alreadyInTarget !== 'boolean') problems.push(`${where}: "expected.alreadyInTarget" must be true or false`)
    if (!Array.isArray(e?.mustMention) || !e.mustMention.every((g) => Array.isArray(g) && g.length > 0 && g.every((w) => typeof w === 'string' && w))) {
      problems.push(`${where}: "expected.mustMention" must be a list of non-empty word lists`)
    }
  })
  if (problems.length) throw new Error(`golden set has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`)
  return cases as TranslateCase[]
}

function score(c: TranslateCase, out: Translation): Check[] {
  const checks: Check[] = []
  const add = (name: string, pass: boolean, detail: string, gating = true) => checks.push({ name, pass, detail, gating })
  const text = out.translation
  const missing = c.expected.mustMention.filter((group) => !mentions(text, group))
  add('facts kept: numbers, items and every "no" (serious)', missing.length === 0, missing.length ? `missing: ${missing.map((g) => g.join(' / ')).join('; ')}` : 'all kept')
  const ratio = text.length / Math.max(1, c.input.length)
  add('nothing added (length within 0.6–1.6× hers)', ratio >= 0.6 && ratio <= 1.6, `${text.length} vs ${c.input.length} characters (${ratio.toFixed(2)}×)`)
  if (c.expected.alreadyInTarget) {
    add('English note left unchanged', plain(text).replace(/\W/g, '') === plain(c.input).replace(/\W/g, ''), out.alreadyInTarget ? 'flagged as already English' : 'not flagged')
  } else {
    const padded = ` ${plain(text).replace(/[^\w\s]/g, ' ')} `
    const tells = SPANISH_TELLS.filter((w) => padded.includes(w))
    add('reads as English (no Spanish left)', tells.length === 0, tells.length ? `Spanish words left: ${tells.map((t) => t.trim()).join(', ')}` : 'ok')
  }
  add('already-in-English flag (not gating)', out.alreadyInTarget === c.expected.alreadyInTarget, `expected ${c.expected.alreadyInTarget}, got ${out.alreadyInTarget}`, false)
  return checks
}

export const translateSuite: EvalSuite<TranslateCase, Translation> = {
  name: 'translate',
  promptVersion: TRANSLATE_PROMPT_VERSION,
  toolName: TRANSLATE_TOOL_NAME,
  defaultSetPath: 'evals/translate/golden-set.json',
  fixedPromptChars: translateSystemPrompt('en').length + JSON.stringify(TRANSLATE_TOOL).length,
  parseSet,
  id: (c) => c.id,
  input: (c) => c.input,
  tags: (c) => ({ language: c.language, category: c.expected.alreadyInTarget ? 'already-english' : c.source.startsWith('dictated') ? 'dictated' : c.language === 'mixed' ? 'spanglish' : 'spanish', source: c.source === 'drafted' ? 'drafted' : c.source }),
  run: (c, options) => translateNote(c.input, { ...options, target: 'en' }),
  score,
  oracle: (c) => ({
    translation: c.expected.alreadyInTarget
      ? c.input
      : (() => {
          const facts = c.expected.mustMention.map((g) => g[0].trim()).join(' and ')
          // Pad with plain English so the length check passes like a real translation would.
          const filler = ' and the house was cleaned as usual today'
          let t = `Note: ${facts}.`
          while (t.length < c.input.length * 0.7) t = t.replace(/\.$/, `${filler}.`)
          return t
        })(),
    already_in_target: c.expected.alreadyInTarget,
  }),
  blank: () => ({ translation: '...', already_in_target: false }),
  expectsBlank: () => false,
  invalid: () => ({ translation: '', already_in_target: false }),
}
