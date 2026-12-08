/**
 * Eval runner. Runs every case in a golden set through the real call wrapper,
 * scores each answer field by field, and writes a dated run log.
 *
 *   npm run eval -- --dry-run                      no API key, no cost: checks the set, the scoring and the plumbing
 *   npm run eval -- --yes                          a real, paid run on the default model
 *   npm run eval -- --model claude-haiku-5-5,claude-sonnet-5-5 --yes     compare models on the same set
 *
 * Flags: --suite closeout · --set <file> · --model a,b · --effort low|medium|high|none
 *        --reps N (run each case N times) · --limit N (first N cases only) · --concurrency N
 *        --out <folder> · --dry-run · --yes (required for a paid run)
 *
 * Details and how to read the output: evals/README.md.
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { closeoutSuite } from './closeout/suite'
import { translateSuite } from './translate/suite'
import { isOpenRouterModel } from '../src/lib/ai/openrouter'
import { cannedClient, pct, percentile, pool, wilson, type Check, type EvalSuite } from './lib/harness'
import type { Effort, ExtractionRecord, ExtractionResult } from '../src/lib/ai/extract'
import { aiLogDir, jsonlSink } from '../src/lib/ai/extraction-log'
import { defaultModel, PRICES, PRICES_AS_OF } from '../src/lib/ai/models'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SUITES: Record<string, EvalSuite<any, any>> = { closeout: closeoutSuite, translate: translateSuite }

/**
 * pass / fail          the model answered and the answer was scored
 * model_failure        the model's reply was unusable (no form filled in, invalid values, refusal): counts as a fail
 * truncated / infra_error   our side or the network, not the model: reported, never counted in a pass rate
 */
type Outcome = 'pass' | 'fail' | 'model_failure' | 'truncated' | 'infra_error'

type Row = {
  caseId: string
  rep: number
  model: string
  tags: Record<string, string>
  outcome: Outcome
  checks: Check[]
  output: unknown
  record: ExtractionRecord
}

function parseArgs(argv: string[]) {
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) flags.set(arg.slice(2), 'true')
    else flags.set(arg.slice(2), argv[++i])
  }
  const known = ['suite', 'set', 'model', 'effort', 'reps', 'limit', 'concurrency', 'out', 'dry-run', 'yes']
  const unknown = Array.from(flags.keys()).filter((key) => !known.includes(key))
  if (unknown.length) throw new Error(`unknown flag(s): ${unknown.map((k) => `--${k}`).join(', ')}`)
  const int = (name: string, fallback: number) => {
    const value = flags.has(name) ? Number(flags.get(name)) : fallback
    if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number of 1 or more`)
    return value
  }
  const effort = flags.get('effort') ?? 'low'
  if (!['low', 'medium', 'high', 'xhigh', 'max', 'none'].includes(effort)) throw new Error('--effort must be low, medium, high, xhigh, max or none')
  return {
    suite: flags.get('suite') ?? 'closeout',
    set: flags.get('set'),
    models: (flags.get('model') ?? defaultModel()).split(',').map((m) => m.trim()).filter(Boolean),
    effort: (effort === 'none' ? null : effort) as Effort | null,
    reps: int('reps', 1),
    limit: flags.has('limit') ? int('limit', 1) : null,
    concurrency: int('concurrency', 4),
    out: flags.get('out') ?? path.join(aiLogDir(), 'evals'),
    dryRun: flags.get('dry-run') === 'true',
    yes: flags.get('yes') === 'true',
  }
}

function toRow<C, O>(suite: EvalSuite<C, O>, c: C, rep: number, result: ExtractionResult<O>): Row {
  const base = { caseId: suite.id(c), rep, model: result.record.modelRequested, tags: suite.tags(c), record: result.record }
  if (result.ok) {
    const checks = suite.score(c, result.data)
    const outcome: Outcome = checks.every((check) => check.pass || !check.gating) ? 'pass' : 'fail'
    return { ...base, outcome, checks, output: result.data }
  }
  const status = result.record.status
  const outcome: Outcome = status === 'error' ? 'infra_error' : status === 'truncated' ? 'truncated' : 'model_failure'
  return { ...base, outcome, checks: [], output: null }
}

function summarize(rows: Row[]) {
  const counted = rows.filter((r) => r.outcome === 'pass' || r.outcome === 'fail' || r.outcome === 'model_failure')
  const scored = rows.filter((r) => r.outcome === 'pass' || r.outcome === 'fail')
  const passed = rows.filter((r) => r.outcome === 'pass').length
  const tally = (key: (r: Row) => string | null) => {
    const groups: Record<string, { pass: number; n: number }> = {}
    for (const row of counted) {
      const k = key(row)
      if (k === null) continue
      groups[k] ??= { pass: 0, n: 0 }
      groups[k].n++
      if (row.outcome === 'pass') groups[k].pass++
    }
    return groups
  }
  const checks: Record<string, { pass: number; n: number }> = {}
  for (const row of scored) {
    for (const check of row.checks) {
      checks[check.name] ??= { pass: 0, n: 0 }
      checks[check.name].n++
      if (check.pass) checks[check.name].pass++
    }
  }
  // Every gating check on every answered case, pooled: "what share of graded fields were right".
  const gatingChecks = scored.flatMap((row) => row.checks.filter((check) => check.gating))
  const fieldsRight = { pass: gatingChecks.filter((check) => check.pass).length, n: gatingChecks.length }

  // Consistency across --reps: did a case get the same verdict, and fail the same checks, every time?
  const byCase = new Map<string, Row[]>()
  for (const row of rows) byCase.set(row.caseId, [...(byCase.get(row.caseId) ?? []), row])
  const repeated = Array.from(byCase.values()).filter((group) => group.length > 1)
  const failedChecks = (row: Row) => row.outcome + ':' + row.checks.filter((c) => !c.pass && c.gating).map((c) => c.name).sort().join('|')
  const consistency = repeated.length
    ? {
        cases: repeated.length,
        sameVerdict: repeated.filter((group) => new Set(group.map((r) => r.outcome)).size === 1).length,
        sameFailures: repeated.filter((group) => new Set(group.map(failedChecks)).size === 1).length,
        flaky: repeated.filter((group) => new Set(group.map((r) => r.outcome)).size > 1).map((group) => group[0].caseId),
      }
    : null

  const byTag: Record<string, Record<string, { pass: number; n: number }>> = {}
  for (const tag of Array.from(new Set(rows.flatMap((r) => Object.keys(r.tags))))) byTag[tag] = tally((r) => r.tags[tag] ?? null)

  const answered = rows.filter((r) => r.record.modelServed !== null)
  const latencies = answered.map((r) => r.record.latencyMs).filter((v): v is number => v !== null)
  const costs = answered.map((r) => r.record.costUsd)
  const costKnown = costs.every((v) => v !== null)
  const totalCost = costKnown ? costs.reduce<number>((sum, v) => sum + (v ?? 0), 0) : null
  const mean = (values: (number | null)[]) => (values.length ? Math.round(values.reduce<number>((s, v) => s + (v ?? 0), 0) / values.length) : null)

  return {
    calls: rows.length,
    counted: counted.length,
    passed,
    passRate: counted.length ? passed / counted.length : null,
    passRateRange95: wilson(passed, counted.length),
    outcomes: {
      pass: passed,
      fail: rows.filter((r) => r.outcome === 'fail').length,
      model_failure: rows.filter((r) => r.outcome === 'model_failure').length,
      truncated: rows.filter((r) => r.outcome === 'truncated').length,
      infra_error: rows.filter((r) => r.outcome === 'infra_error').length,
    },
    modelFailureKinds: rows.filter((r) => r.outcome === 'model_failure').reduce<Record<string, number>>((acc, r) => {
      acc[r.record.status] = (acc[r.record.status] ?? 0) + 1
      return acc
    }, {}),
    checks,
    fieldsRight,
    consistency,
    byTag,
    byConfidence: tally((r) => r.record.confidence),
    servedByAnotherModel: answered.filter((r) => !String(r.record.modelServed).startsWith(r.record.modelRequested)).length,
    retriedCalls: rows.filter((r) => r.record.attempts > 1).length,
    costUsd: { total: totalCost, perCall: totalCost !== null && answered.length ? totalCost / answered.length : null },
    latencyMs: { p50: percentile(latencies, 50), p90: percentile(latencies, 90), max: percentile(latencies, 100) },
    tokensPerCall: { input: mean(answered.map((r) => r.record.inputTokens)), output: mean(answered.map((r) => r.record.outputTokens)) },
  }
}

function printSummary(model: string, s: ReturnType<typeof summarize>, rows: Row[]) {
  const range = s.passRateRange95 ? ` (plausible range ${Math.round(s.passRateRange95.low * 100)}–${Math.round(s.passRateRange95.high * 100)}%)` : ''
  console.log(`\n── ${model} ──`)
  console.log(`Cases fully right: ${s.passed}/${s.counted} = ${pct(s.passed, s.counted)}${range}`)
  console.log(`Graded checks right, all fields pooled: ${s.fieldsRight.pass}/${s.fieldsRight.n} = ${pct(s.fieldsRight.pass, s.fieldsRight.n)}`)
  if (s.consistency) {
    const c = s.consistency
    console.log(`Consistency over repeated runs: ${c.sameVerdict}/${c.cases} cases got the same verdict every time; ${c.sameFailures}/${c.cases} failed exactly the same checks every time`)
    if (c.flaky.length) console.log(`  Flaky (passed on some runs, failed on others): ${c.flaky.join(', ')}`)
  }
  console.log('Field by field (of the cases the model answered):')
  for (const [name, c] of Object.entries(s.checks)) console.log(`  ${pct(c.pass, c.n).padStart(4)}  ${c.pass}/${c.n}  ${name}`)
  for (const [tag, groups] of Object.entries(s.byTag)) {
    console.log(`By ${tag}: ${Object.entries(groups).map(([k, c]) => `${k} ${c.pass}/${c.n}`).join(' · ')}`)
  }
  const conf = Object.entries(s.byConfidence)
  if (conf.length) console.log(`By the model's own confidence: ${conf.map(([k, c]) => `${k} ${c.pass}/${c.n}`).join(' · ')}`)
  const o = s.outcomes
  if (o.model_failure) console.log(`Unusable replies (counted as fails): ${JSON.stringify(s.modelFailureKinds)}`)
  if (o.truncated || o.infra_error) console.log(`NOT counted: ${o.truncated} cut off, ${o.infra_error} API/network errors`)
  if (s.servedByAnotherModel) console.log(`WARNING: ${s.servedByAnotherModel} call(s) were answered by a different model than requested`)
  const cost = s.costUsd.total === null ? 'unknown (no price row for this model)' : `$${s.costUsd.total.toFixed(4)} total, $${(s.costUsd.perCall ?? 0).toFixed(5)} per call`
  console.log(`Cost: ${cost} · Latency: median ${s.latencyMs.p50} ms, 90th percentile ${s.latencyMs.p90} ms, slowest ${s.latencyMs.max} ms`)
  console.log(`Tokens per call: ${s.tokensPerCall.input} in, ${s.tokensPerCall.output} out · calls that needed a retry: ${s.retriedCalls}`)
  const failures = rows.filter((r) => r.outcome !== 'pass')
  if (failures.length) console.log('Not passing:')
  for (const row of failures) {
    const why = row.checks.length
      ? row.checks.filter((c) => !c.pass && c.gating).map((c) => `${c.name}: ${c.detail}`).join(' | ')
      : `${row.record.status}${row.record.errorMessage ? `: ${row.record.errorMessage}` : ''}`
    console.log(`  ${row.caseId}${row.rep > 1 ? ` (rep ${row.rep})` : ''} — ${why}`)
  }
}

/** A dry run proves the harness, not the model: every answer is canned. */
async function dryRun<C, O>(suite: EvalSuite<C, O>, cases: C[], model: string, runId: string) {
  const options = { model, effort: null, environment: 'dry-run', evalRunId: runId, sink: null }
  const failures: string[] = []
  const expect = (label: string, ok: boolean, detail = '') => {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` — ${detail}`}`)
    if (!ok) failures.push(label)
  }
  const runAll = (answer: (c: C) => unknown) =>
    pool(cases, 4, async (c) => toRow(suite, c, 1, await suite.run(c, { ...options, client: cannedClient(suite.toolName, () => ({ toolInput: answer(c) })) })))

  console.log('\n1. Right answers must score as right (the "oracle"):')
  const oracleRows = await runAll((c) => suite.oracle(c))
  const oracleBad = oracleRows.filter((r) => r.outcome !== 'pass')
  expect(`all ${cases.length} cases pass with a correct canned answer`, oracleBad.length === 0, oracleBad.map((r) => `${r.caseId}: ${r.checks.filter((c) => !c.pass && c.gating).map((c) => `${c.name} (${c.detail})`).join(', ') || r.record.status}`).join('; '))

  console.log('2. A blank answer must score as wrong (the "null baseline"):')
  const blankRows = await runAll(() => suite.blank())
  const shouldFail = cases.filter((c) => !suite.expectsBlank(c)).map((c) => suite.id(c))
  const wronglyPassed = blankRows.filter((r) => r.outcome === 'pass' && shouldFail.includes(r.caseId)).map((r) => r.caseId)
  const wronglyFailed = blankRows.filter((r) => r.outcome !== 'pass' && !shouldFail.includes(r.caseId)).map((r) => r.caseId)
  expect(`a blank answer fails all ${shouldFail.length} cases that expect something`, wronglyPassed.length === 0, wronglyPassed.join(', '))
  expect(`a blank answer passes the ${cases.length - shouldFail.length} case(s) where blank is right`, wronglyFailed.length === 0, wronglyFailed.join(', '))

  console.log('3. Broken replies must be labelled, not scored:')
  const one = cases[0]
  const statusOf = async (reply: Parameters<typeof cannedClient>[1]) =>
    toRow(suite, one, 1, await suite.run(one, { ...options, client: cannedClient(suite.toolName, reply) }))
  const probes: [string, Parameters<typeof cannedClient>[1], Outcome, string][] = [
    ['prose instead of the form', () => ({ text: 'Sure! Here is a summary.' }), 'model_failure', 'no_tool_call'],
    ['values our validator rejects', () => ({ toolInput: suite.invalid() }), 'model_failure', 'invalid_output'],
    ['a refusal', () => ({ stopReason: 'refusal' }), 'model_failure', 'refusal'],
    ['a reply cut off at the token cap', () => ({ toolInput: suite.oracle(one), stopReason: 'max_tokens' }), 'truncated', 'truncated'],
    ['an API error', () => ({ throws: new Error('simulated network failure') }), 'infra_error', 'error'],
  ]
  for (const [label, reply, outcome, status] of probes) {
    const row = await statusOf(reply)
    expect(`${label} → ${status}`, row.outcome === outcome && row.record.status === status, `got ${row.outcome}/${row.record.status}`)
  }
  const sample = oracleRows[0].record
  expect('every record carries model, prompt version, tokens, latency and cost', Boolean(sample.modelServed && sample.promptVersion && sample.inputTokens && sample.latencyMs !== null) && (sample.costUsd !== null || !PRICES[model]))

  return { oracleRows, failures }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const suite = SUITES[args.suite]
  if (!suite) throw new Error(`unknown suite "${args.suite}". Known: ${Object.keys(SUITES).join(', ')}`)

  const setPath = path.resolve(args.set ?? suite.defaultSetPath)
  const setText = fs.readFileSync(setPath, 'utf8')
  let cases = suite.parseSet(JSON.parse(setText))
  const allCases = cases.length
  if (args.limit) cases = cases.slice(0, args.limit)

  const startedAt = new Date()
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const runId = `${stamp}-${suite.name}${args.dryRun ? '-dry-run' : ''}`
  console.log(`Suite ${suite.name} · prompt ${suite.promptVersion} · ${cases.length} of ${allCases} cases from ${path.relative(process.cwd(), setPath)}`)
  const counts = (key: string) => {
    const groups: Record<string, number> = {}
    for (const c of cases) groups[suite.tags(c)[key]] = (groups[suite.tags(c)[key]] ?? 0) + 1
    return Object.entries(groups).map(([k, n]) => `${k} ${n}`).join(' · ')
  }
  console.log(`  by language: ${counts('language')}\n  by category: ${counts('category')}\n  by source:   ${counts('source')}`)

  const meta = {
    runId,
    suite: suite.name,
    promptVersion: suite.promptVersion,
    dryRun: args.dryRun,
    startedAt: startedAt.toISOString(),
    goldenSet: { path: setPath, sha256: crypto.createHash('sha256').update(setText).digest('hex'), cases: cases.length },
    effort: args.effort,
    reps: args.reps,
    pricesAsOf: PRICES_AS_OF,
  }
  const write = (body: object) => {
    fs.mkdirSync(args.out, { recursive: true })
    const file = path.join(args.out, `${runId}.json`)
    fs.writeFileSync(file, JSON.stringify({ ...meta, finishedAt: new Date().toISOString(), ...body }, null, 2))
    console.log(`\nRun log: ${file}`)
  }

  if (args.dryRun) {
    console.log('\nDRY RUN: no model is called. Answers are canned, and token counts, cost and latency are made up.')
    const model = args.models[0]
    const { oracleRows, failures } = await dryRun(suite, cases, model, runId)
    write({ note: 'Dry run. Rows are canned correct answers; numbers say nothing about any model.', dryRunFailures: failures, models: [{ model, summary: summarize(oracleRows) }], rows: oracleRows })
    if (failures.length) {
      console.error(`\nDRY RUN FAILED: ${failures.length} check(s). The harness needs fixing before any paid run.`)
      process.exit(1)
    }
    console.log('\nDRY RUN PASSED: the golden set is valid and the scoring and plumbing behave.')
    return
  }

  const calls = cases.length * args.reps
  const viaOpenRouter = args.models.filter(isOpenRouterModel)
  console.log(`\nThis run calls ${viaOpenRouter.length ? 'the Anthropic API and OpenRouter' : 'the Anthropic API'} and costs money.`)
  // OpenRouter publishes its prices; fetch them so the estimate covers its models too.
  const routerPrices: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {}
  if (viaOpenRouter.length) {
    try {
      const list = (await (await fetch('https://openrouter.ai/api/v1/models')).json()) as { data?: { id: string; pricing?: { prompt?: string; completion?: string } }[] }
      for (const m of list.data ?? []) {
        const input = Number(m.pricing?.prompt), output = Number(m.pricing?.completion)
        if (Number.isFinite(input) && Number.isFinite(output)) routerPrices[m.id] = { inputPerMTok: input * 1e6, outputPerMTok: output * 1e6 }
      }
    } catch {
      console.log('  (could not fetch OpenRouter prices; its models show no estimate)')
    }
    const unknown = viaOpenRouter.filter((m) => !routerPrices[m])
    if (Object.keys(routerPrices).length && unknown.length) {
      console.error(`\nOpenRouter does not list: ${unknown.join(', ')}. Check the id at openrouter.ai/models. Nothing was called.`)
      process.exit(1)
    }
  }
  for (const model of args.models) {
    const price = PRICES[model] ?? routerPrices[model]
    const inputTokens = cases.reduce((sum, c) => sum + Math.ceil((suite.fixedPromptChars + suite.input(c).length) / 3) + 400, 0) * args.reps
    const outputTokens = calls * 400 // a guess: the filled-in form plus the model's brief thinking
    const estimate = price ? `about $${((inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1e6).toFixed(2)}` : 'unknown (no price row)'
    const asOf = isOpenRouterModel(model) ? "OpenRouter's current" : `${PRICES_AS_OF}`
    console.log(`  ${model}: ${calls} calls, ${estimate} (a rough estimate from ${asOf} prices, not a quote)`)
  }
  if (viaOpenRouter.length) console.log("  OpenRouter also charges a fee when you buy credit; it isn't in these numbers.")
  const missing = [
    ...(args.models.some((m) => !isOpenRouterModel(m)) && !process.env.ANTHROPIC_API_KEY ? ['ANTHROPIC_API_KEY'] : []),
    ...(viaOpenRouter.length && !process.env.OPENROUTER_API_KEY ? ['OPENROUTER_API_KEY'] : []),
  ]
  if (missing.length) {
    console.error(`\n${missing.join(' and ')} not set, so nothing was called. Use --dry-run to test without a key.`)
    process.exit(1)
  }
  if (!args.yes) {
    console.error('\nNothing was called. Add --yes to go ahead.')
    process.exit(1)
  }

  const sink = jsonlSink()
  const perModel: { model: string; summary: ReturnType<typeof summarize> }[] = []
  const allRows: Row[] = []
  for (const model of args.models) {
    const jobs = cases.flatMap((c) => Array.from({ length: args.reps }, (_, i) => ({ c, rep: i + 1 })))
    const rows = await pool(jobs, args.concurrency, async ({ c, rep }) =>
      toRow(suite, c, rep, await suite.run(c, { model, effort: args.effort, environment: 'eval', evalRunId: runId, sink })),
    )
    const summary = summarize(rows)
    printSummary(model, summary, rows)
    perModel.push({ model, summary })
    allRows.push(...rows)
  }
  write({ models: perModel, rows: allRows })
  if (cases.length < 50) console.log(`Note: with ${cases.length} cases, one case is worth ${Math.round(100 / cases.length)} points. Treat small differences as noise.`)
}

if (fs.existsSync('.env')) {
  // Scripts do not load .env on their own the way `next dev` does.
  for (const line of fs.readFileSync('.env', 'utf8').split('\n')) {
    const match = line.match(/^\s*(ANTHROPIC_API_KEY|OPENROUTER_API_KEY|ANTHROPIC_MODEL|AI_LOG_DIR)\s*=\s*(.*)\s*$/)
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
