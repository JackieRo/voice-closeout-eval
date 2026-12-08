/**
 * The close-out eval: what a golden case looks like and how an answer is scored.
 * The file format is explained for humans in evals/README.md.
 */
import {
  ATTENTION_TAGS,
  CLOSEOUT_PROMPT_VERSION,
  CLOSEOUT_SYSTEM_PROMPT,
  CLOSEOUT_TOOL,
  CLOSEOUT_TOOL_NAME,
  extractCloseout,
  type AttentionTag,
  type Closeout,
} from '../../src/features/closeout/extract'
import { canPairAll, type Check, type EvalSuite } from '../lib/harness'

const LANGUAGES = ['en', 'es', 'mixed'] as const
const CATEGORIES = ['easy', 'ambiguous', 'nothing-to-report', 'multiple-items', 'off-topic', 'unreadable', 'charges', 'todo-kinds'] as const
const FOLLOW_UPS = ['required', 'forbidden', 'either'] as const

export type CloseoutCase = {
  id: string
  /** "drafted" = written by Claude, to be replaced. Anything else names where a real phrase came from. */
  source: string
  language: (typeof LANGUAGES)[number]
  category: (typeof CATEGORIES)[number]
  comment?: string
  input: string
  /** Second pass: the question Lista asked about this note, and her reply. */
  answered?: { question: string; answer: string }
  expected: {
    laundryLoads: number | null
    /** Did she bring up laundry at all? Leave out to skip the check. */
    laundryMentioned?: boolean
    /** One entry per expected item: the tags we accept, and words one of which must appear in it. */
    needsAttention: { tags: AttentionTag[]; keywords: string[]; /** Fine either way: counted only if the model lists it. */ optional?: boolean }[]
    notes: {
      /** true = must be empty, false = must not be empty, left out = not checked. */
      empty?: boolean
      /** Each inner list is "any one of these words"; every inner list must be satisfied. */
      mustMention?: string[][]
      /** Words that must not appear, e.g. the host's name from a greeting. */
      mustNotMention?: string[]
    }
    /** Did she ask the host something or request something outside this cleaning? Leave out to skip the check. */
    askedHost?: boolean
    /** How many suggestions for the house (ideas) she made. Leave out to skip the check. */
    ideaCount?: number
    followUp: (typeof FOLLOW_UPS)[number]
    /** When a question is required: words, one of which it must contain (e.g. to check it is about laundry). */
    followUpMentions?: string[]
  }
}

/** Lower-case, accents removed, so "Jabón" matches "jabon". */
const plain = (text: string) => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
const mentions = (text: string, words: string[]) => words.some((word) => plain(text).includes(plain(word)))
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && v.trim() !== '')

function parseSet(raw: unknown): CloseoutCase[] {
  const cases = (raw as { cases?: unknown })?.cases
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('golden set: "cases" must be a non-empty list')
  const problems: string[] = []
  const seenIds = new Set<string>()
  const seenInputs = new Set<string>()

  cases.forEach((entry, index) => {
    const c = entry as Partial<CloseoutCase>
    const where = typeof c?.id === 'string' && c.id ? c.id : `case #${index + 1}`
    const bad = (message: string) => problems.push(`${where}: ${message}`)
    if (typeof c !== 'object' || c === null) return bad('is not an object')
    if (typeof c.id !== 'string' || !c.id) bad('needs an "id"')
    else if (seenIds.has(c.id)) bad('duplicate id')
    else seenIds.add(c.id)
    if (typeof c.source !== 'string' || !c.source) bad('needs a "source" ("drafted" for anything Claude wrote)')
    if (!LANGUAGES.includes(c.language as never)) bad(`"language" must be one of ${LANGUAGES.join(', ')}`)
    if (!CATEGORIES.includes(c.category as never)) bad(`"category" must be one of ${CATEGORIES.join(', ')}`)
    if (typeof c.input !== 'string' || c.input.trim() === '') bad('needs a non-empty "input"')
    else if (seenInputs.has(plain(c.input + JSON.stringify(c.answered ?? '')))) bad('same input as an earlier case')
    else seenInputs.add(plain(c.input + JSON.stringify(c.answered ?? '')))
    if (c.answered !== undefined && !(typeof c.answered?.question === 'string' && c.answered.question && typeof c.answered?.answer === 'string' && c.answered.answer)) {
      bad('"answered" needs a "question" and an "answer"')
    }

    const e = c.expected
    if (typeof e !== 'object' || e === null) return bad('needs "expected"')
    if (e.laundryLoads !== null && (!Number.isInteger(e.laundryLoads) || (e.laundryLoads as number) < 0)) {
      bad('"expected.laundryLoads" must be a whole number or null')
    }
    if (e.laundryMentioned !== undefined && typeof e.laundryMentioned !== 'boolean') bad('"expected.laundryMentioned" must be true or false')
    if (e.laundryLoads !== null && e.laundryMentioned === false) bad('laundryLoads has a number but laundryMentioned is false')
    if (e.followUpMentions !== undefined && !isStringList(e.followUpMentions)) bad('"expected.followUpMentions" must list at least one word')
    if (e.followUpMentions !== undefined && e.followUp !== 'required') bad('"followUpMentions" only makes sense when followUp is required')
    if (!Array.isArray(e.needsAttention)) bad('"expected.needsAttention" must be a list (empty if none)')
    else {
      e.needsAttention.forEach((item, i) => {
        if (!isStringList(item?.tags) || !item.tags.every((t) => ATTENTION_TAGS.includes(t))) {
          bad(`needsAttention[${i}].tags must list one or more of ${ATTENTION_TAGS.join(', ')}`)
        }
        if (!isStringList(item?.keywords)) bad(`needsAttention[${i}].keywords must list at least one word`)
      })
    }
    if (e.askedHost !== undefined && typeof e.askedHost !== 'boolean') bad('"expected.askedHost" must be true or false')
    if (typeof e.notes !== 'object' || e.notes === null) bad('"expected.notes" must be an object ({} to skip the check)')
    else {
      if (e.notes.empty !== undefined && typeof e.notes.empty !== 'boolean') bad('"expected.notes.empty" must be true or false')
      if (e.notes.mustMention !== undefined && !(Array.isArray(e.notes.mustMention) && e.notes.mustMention.every(isStringList))) {
        bad('"expected.notes.mustMention" must be a list of word lists')
      }
      if (e.notes.mustNotMention !== undefined && !isStringList(e.notes.mustNotMention)) bad('"expected.notes.mustNotMention" must list at least one word')
      if (e.notes.empty === true && e.notes.mustMention?.length) bad('notes cannot be both empty and mention something')
    }
    if (!FOLLOW_UPS.includes(e.followUp as never)) bad(`"expected.followUp" must be one of ${FOLLOW_UPS.join(', ')}`)
  })

  if (problems.length) throw new Error(`golden set has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`)
  return cases as CloseoutCase[]
}

function score(c: CloseoutCase, out: Closeout): Check[] {
  const e = c.expected
  const checks: Check[] = []
  const add = (name: string, pass: boolean, detail: string, gating = true) => checks.push({ name, pass, detail, gating })

  add('laundry loads (exact)', out.laundryLoads === e.laundryLoads, `expected ${e.laundryLoads}, got ${out.laundryLoads}`)
  // A wrong number misleads the host; a blank only means the cleaner is asked or it stays "Not counted".
  // Priority order, set by the product owner (2026-12-07): never miss a repair or supply, never invent a charge, laundry right or blank, notes faithful.
  add('laundry: never a wrong number (serious)', out.laundryLoads === null || out.laundryLoads === e.laundryLoads, out.laundryLoads !== null && out.laundryLoads !== e.laundryLoads ? `expected ${e.laundryLoads}, got ${out.laundryLoads}` : 'ok')

  if (e.laundryMentioned !== undefined) {
    add('laundry mentioned (yes/no)', out.laundryMentioned === e.laundryMentioned, `expected ${e.laundryMentioned}, got ${out.laundryMentioned}`)
  }

  const items = out.needsAttention
  // An optional item (e.g. a screen she put back next to the broken crank) counts only when listed.
  const wanted = e.needsAttention.filter((want) => !want.optional || items.some((got) => mentions(got.item, want.keywords)))
  // Missed and extra items are split because they are not equally bad (product decision, 2026-12-07):
  // a missed repair or supply reaches the next guests; an extra item is only noise on her list.
  // Both are implied by the count and keyword checks below, so the pass rate does not change.
  const missed = wanted.filter((want) => !items.some((got) => mentions(got.item, want.keywords)))
  const extra = items.filter((got) => !wanted.some((want) => mentions(got.item, want.keywords)))
  add('needs attention: nothing missed (serious)', missed.length === 0, missed.length ? `missed ${missed.length}: [${missed.map((m) => m.keywords[0]).join(', ')}]` : 'none missed')
  add('needs attention: nothing extra', extra.length === 0, extra.length ? `extra ${extra.length}: [${extra.map((x) => x.item).join(' · ')}]` : 'none extra')
  add('needs attention: count', items.length === wanted.length, `expected ${wanted.length}, got ${items.length}`)
  add(
    'needs attention: tags',
    items.length === wanted.length && canPairAll(wanted, items, (want, got) => want.tags.includes(got.tag)),
    `expected [${wanted.map((i) => i.tags.join('|')).join(', ')}], got [${items.map((i) => i.tag).join(', ')}]`,
  )
  add(
    'needs attention: right items (keyword check)',
    items.length === wanted.length && canPairAll(wanted, items, (want, got) => mentions(got.item, want.keywords)),
    `got [${items.map((i) => i.item).join(' · ')}]`,
  )

  // Since closeout-v3 the notes are her own words, copied by code, so there is nothing to grade.
  // The expected.notes entries stay in the golden set for older prompt versions' records.
  if (e.askedHost !== undefined) {
    add('asked the host something (yes/no)', out.askedHost === e.askedHost, `expected ${e.askedHost}, got ${out.askedHost}`)
  }

  if (e.ideaCount !== undefined) {
    add('ideas: count', out.ideas.length === e.ideaCount, `expected ${e.ideaCount}, got ${out.ideas.length}${out.ideas.length ? `: [${out.ideas.join(' · ')}]` : ''}`)
  }

  const asked = out.followUpQuestion !== null
  const questionMarks = (out.followUpQuestion?.match(/\?/g) ?? []).length
  const aboutRight = !e.followUpMentions || !asked || mentions(out.followUpQuestion ?? '', e.followUpMentions)
  add(
    'follow-up question',
    (e.followUp === 'either' || (e.followUp === 'required') === asked) && questionMarks <= 1 && aboutRight,
    `expected ${e.followUp}${e.followUpMentions ? ` about ${e.followUpMentions.join(' / ')}` : ''}, ${asked ? `asked: "${out.followUpQuestion}"` : 'did not ask'}`,
  )

  add('language label (not gating)', out.language === c.language, `expected ${c.language}, got ${out.language}`, false)
  return checks
}

const expectsBlank = (c: CloseoutCase) =>
  c.expected.laundryLoads === null &&
  c.expected.laundryMentioned !== true &&
  c.expected.needsAttention.length === 0 &&
  c.expected.askedHost !== true &&
  !c.expected.ideaCount &&
  c.expected.followUp !== 'required'

export const closeoutSuite: EvalSuite<CloseoutCase, Closeout> = {
  name: 'closeout',
  promptVersion: CLOSEOUT_PROMPT_VERSION,
  toolName: CLOSEOUT_TOOL_NAME,
  defaultSetPath: 'evals/closeout/golden-set.json',
  fixedPromptChars: CLOSEOUT_SYSTEM_PROMPT.length + JSON.stringify(CLOSEOUT_TOOL).length,
  parseSet,
  id: (c) => c.id,
  input: (c) => c.input,
  tags: (c) => ({ language: c.language, category: c.category, pass: c.answered ? 'second (after her answer)' : 'first', source: c.source === 'drafted' || c.source === 'reworded' ? c.source : c.source.startsWith('dictated') ? c.source : 'real' }),
  run: (c, options) => extractCloseout(c.input, { ...options, answered: c.answered }),
  score,
  oracle: (c) => ({
    laundry_loads: c.expected.laundryLoads,
    laundry_mentioned: c.expected.laundryMentioned ?? c.expected.laundryLoads !== null,
    needs_attention: c.expected.needsAttention.filter((item) => !item.optional).map((item) => ({ item: item.keywords[0], tag: item.tags[0] })),
    ideas: Array.from({ length: c.expected.ideaCount ?? 0 }, (_, i) => `idea ${i + 1}`),
    asked_host: c.expected.askedHost ?? false,
    follow_up_question: c.expected.followUp === 'required' ? `${c.expected.followUpMentions?.[0] ?? ''}?` : null,
    confidence: 'high',
    language: c.language,
  }),
  blank: () => ({
    laundry_loads: null,
    laundry_mentioned: false,
    needs_attention: [],
    ideas: [],
    asked_host: false,
    follow_up_question: null,
    confidence: 'low',
    language: 'unclear',
  }),
  expectsBlank,
  invalid: () => ({
    laundry_loads: -3,
    laundry_mentioned: true,
    needs_attention: [],
    ideas: [],
    asked_host: false,
    follow_up_question: null,
    confidence: 'high',
    language: 'en',
  }),
}
