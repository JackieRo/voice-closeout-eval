/**
 * Eval report: turns the run logs you already have into one page you can read,
 * a grid like Promptfoo's (one row per note, one column per model and prompt
 * version), so you never re-run a model just to look at the results. Free: it
 * calls no model.
 *
 *   npm run eval:report                         every run log in .ai-logs/evals/ (dry runs skipped)
 *   npm run eval:report -- <file.json> <file.json>   only these runs
 *   npm run eval:report -- --since 2026-12-07   only runs started on or after that day
 *   npm run eval:report -- --suite translate     the translate eval (writes report-translate.html)
 *
 * It writes .ai-logs/evals/report.html and prints the path. That folder is
 * git-ignored on purpose: the page shows the notes' words, so it never leaves
 * the computer. Open it in a browser; it needs no internet.
 *
 * When the same model and prompt version ran more than once (a re-run after a
 * speed-limit error, say), the newest answer for each note wins, and an error
 * never replaces a real answer. Runs with --reps > 1 get their own column, so
 * the consistency runs sit beside the single runs instead of mixing into them.
 */
import fs from 'fs'
import path from 'path'
import { aiLogDir } from '../src/lib/ai/extraction-log'

type Check = { name: string; pass: boolean; detail: string; gating: boolean }
type Row = {
  caseId: string
  rep: number
  model: string
  tags: Record<string, string>
  outcome: string
  checks: Check[]
  output: unknown
  record: { input: string; costUsd: number | null; latencyMs: number | null; errorMessage: string | null; promptVersion: string; createdAt: string }
}
type RunLog = { runId: string; suite?: string; promptVersion: string; dryRun: boolean; startedAt: string; reps: number; rows: Row[] }

const ANSWERED = new Set(['pass', 'fail', 'model_failure'])

function parseArgs(argv: string[]) {
  const files: string[] = []
  let since: string | null = null
  let suite = 'closeout'
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--since') since = argv[++i] ?? null
    else if (argv[i] === '--suite') suite = argv[++i] ?? 'closeout'
    else if (argv[i].startsWith('--')) throw new Error(`unknown flag ${argv[i]}`)
    else files.push(argv[i])
  }
  return { files, since, suite }
}

function loadRuns(files: string[], since: string | null, suite: string): RunLog[] {
  const dir = path.join(aiLogDir(), 'evals')
  const list = files.length
    ? files
    : fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f))
      : []
  const runs = list
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')) as RunLog)
    .filter((run) => !run.dryRun && Array.isArray(run.rows))
    .filter((run) => !since || run.startedAt >= since)
    .filter((run) => (run.suite ?? 'closeout') === suite)
  return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
}

/** Column key: model, prompt version, and ×N for repeat runs. */
function columnOf(row: Row, run: RunLog): string {
  const short = row.model.replace(/^[^/]+\//, '')
  return `${short} · ${row.record.promptVersion ?? run.promptVersion}${run.reps > 1 ? ` · ×${run.reps}` : ''}`
}

type Cell = { rows: Row[] }

function build(runs: RunLog[]) {
  const columns: string[] = []
  const cells = new Map<string, Map<string, Cell>>() // caseId → column → cell
  const cases = new Map<string, { tags: Record<string, string>; input: string }>()
  for (const run of runs) {
    // Group this run's rows by column and case, then let them replace older answers.
    const grouped = new Map<string, Row[]>()
    for (const row of run.rows) {
      const key = `${columnOf(row, run)}\u0000${row.caseId}`
      grouped.set(key, [...(grouped.get(key) ?? []), row])
      if (!cases.has(row.caseId)) cases.set(row.caseId, { tags: row.tags, input: row.record.input.replace(/<\/?cleaner_note>/g, '').trim() })
    }
    for (const [key, rows] of grouped) {
      const [column, caseId] = key.split('\u0000')
      if (!columns.includes(column)) columns.push(column)
      const byColumn = cells.get(caseId) ?? new Map<string, Cell>()
      const existing = byColumn.get(column)
      const answered = rows.some((r) => ANSWERED.has(r.outcome))
      const existingAnswered = existing?.rows.some((r) => ANSWERED.has(r.outcome))
      if (!existing || answered || !existingAnswered) byColumn.set(column, { rows })
      cells.set(caseId, byColumn)
    }
  }
  return { columns, cells, cases }
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string)

function summaryFor(column: string, cells: Map<string, Map<string, Cell>>, cases: Map<string, { tags: Record<string, string> }>) {
  let pass = 0, answered = 0, errors = 0, cost = 0, costN = 0, missed = 0, hasMissedCheck = false, wrongLaundry = 0, hasLaundryCheck = false
  const latencies: number[] = []
  const byCategory = new Map<string, { pass: number; n: number }>()
  for (const [caseId, byColumn] of cells) {
    const cell = byColumn.get(column)
    if (!cell) continue
    for (const row of cell.rows) {
      if (row.record.costUsd !== null) { cost += row.record.costUsd; costN++ }
      if (row.record.latencyMs !== null) latencies.push(row.record.latencyMs)
      if (!ANSWERED.has(row.outcome)) { errors++; continue }
      answered++
      const mc = row.checks.find((k) => k.name.startsWith('needs attention: nothing missed'))
      if (mc) { hasMissedCheck = true; if (!mc.pass) missed++ }
      const lc = row.checks.find((k) => k.name.startsWith('laundry: never a wrong number'))
      if (lc) { hasLaundryCheck = true; if (!lc.pass) wrongLaundry++ }
      const ok = row.outcome === 'pass'
      if (ok) pass++
      const cat = cases.get(caseId)?.tags.category ?? 'other'
      const t = byCategory.get(cat) ?? { pass: 0, n: 0 }
      t.n++; if (ok) t.pass++
      byCategory.set(cat, t)
    }
  }
  latencies.sort((a, b) => a - b)
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null
  return { pass, answered, errors, missed: hasMissedCheck ? missed : null, wrongLaundry: hasLaundryCheck ? wrongLaundry : null, costPerNote: costN ? cost / costN : null, median, byCategory }
}

function loadAnswerKey(suite: string): Map<string, { expected: unknown; comment?: string }> {
  const key = new Map<string, { expected: unknown; comment?: string }>()
  const file = path.join(process.cwd(), `evals/${suite}/golden-set.json`)
  if (!fs.existsSync(file)) return key
  const set = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases?: { id: string; expected: unknown; comment?: string }[] }
  for (const c of set.cases ?? []) key.set(c.id, { expected: c.expected, comment: c.comment })
  return key
}

function render(runs: RunLog[], suite: string) {
  const { columns, cells, cases } = build(runs)
  const answerKey = loadAnswerKey(suite)
  const caseIds = Array.from(cases.keys())
  const summaries = columns.map((c) => summaryFor(c, cells, cases))
  const categories = Array.from(new Set(Array.from(cases.values()).map((c) => c.tags.category ?? 'other'))).sort()

  const pctText = (p: number, n: number) => (n ? `${Math.round((p / n) * 100)}%` : '–')
  const head = `<tr><th>Model · prompt</th><th>Fully right</th>${categories.map((c) => `<th>${esc(c)}</th>`).join('')}<th>Missed repair or supply</th><th>Wrong laundry number</th><th>Errors (not counted)</th><th>Cost per note</th><th>Median speed</th></tr>`
  const body = columns.map((c, i) => {
    const s = summaries[i]
    const bar = s.answered ? Math.round((s.pass / s.answered) * 100) : 0
    return `<tr><td class="col">${esc(c)}</td><td><div class="bar"><span style="width:${bar}%"></span></div>${s.pass}/${s.answered} · <b>${pctText(s.pass, s.answered)}</b></td>${categories
      .map((cat) => { const t = s.byCategory.get(cat); return `<td class="${t && t.n && t.pass / t.n < 0.6 ? 'weak' : ''}">${t ? `${t.pass}/${t.n}` : '–'}</td>` })
      .join('')}<td class="${s.missed ? 'weak' : ''}">${s.missed === null ? '– (older run)' : s.missed}</td><td class="${s.wrongLaundry ? 'weak' : ''}">${s.wrongLaundry === null ? '– (older run)' : s.wrongLaundry}</td><td>${s.errors || ''}</td><td>${s.costPerNote === null ? '–' : '$' + s.costPerNote.toFixed(4)}</td><td>${s.median === null ? '–' : (s.median / 1000).toFixed(1) + ' s'}</td></tr>`
  }).join('')

  const gridHead = `<tr><th class="note">Note</th>${columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`
  const gridRows = caseIds.map((id) => {
    const info = cases.get(id)!
    const byColumn = cells.get(id)!
    const verdicts: string[] = []
    const tds = columns.map((c) => {
      const cell = byColumn.get(c)
      if (!cell) return '<td class="none">not run</td>'
      const answered = cell.rows.filter((r) => ANSWERED.has(r.outcome))
      const passes = answered.filter((r) => r.outcome === 'pass').length
      const cls = !answered.length ? 'err' : passes === answered.length ? 'pass' : passes === 0 ? 'fail' : 'mixed'
      verdicts.push(cls)
      const label = !answered.length ? 'ERROR' : cell.rows.length > 1 ? `${passes}/${answered.length} pass` : passes ? 'PASS' : 'FAIL'
      const first = answered[0] ?? cell.rows[0]
      const failed = (answered.find((r) => r.outcome !== 'pass') ?? first).checks.filter((k) => !k.pass && k.gating)
      const details = cell.rows.map((r, n) => `<div class="try">${cell.rows.length > 1 ? `<b>Try ${n + 1}: ${esc(r.outcome)}</b>` : ''}<ul>${r.checks
        .map((k) => `<li class="${k.pass ? 'ok' : 'no'}">${k.pass ? '✓' : '✗'} ${esc(k.name)}: ${esc(k.detail)}</li>`).join('')}</ul>${r.record.errorMessage ? `<p class="errmsg">${esc(r.record.errorMessage)}</p>` : ''}<pre>${esc(JSON.stringify(r.output, null, 2))}</pre></div>`).join('')
      return `<td class="${cls}"><details><summary><b>${label}</b>${failed.length ? `<span class="why">${esc(failed.map((k) => k.name.replace(/ \(.*\)/, '')).join(', '))}</span>` : ''}</summary>${details}</details></td>`
    }).join('')
    const different = new Set(verdicts).size > 1 ? ' different' : ''
    const anyFail = verdicts.some((v) => v !== 'pass') ? ' hasfail' : ''
    const allFail = verdicts.length > 0 && verdicts.every((v) => v === 'fail') ? ' allfail' : ''
    const key = answerKey.get(id)
    const keyHtml = key ? `<details class="key"><summary>Answer key</summary>${key.comment ? `<p class="why2">${esc(key.comment)}</p>` : ''}<pre>${esc(JSON.stringify(key.expected, null, 2))}</pre></details>` : ''
    return `<tr class="r${different}${anyFail}${allFail}"><td class="note"><div class="id">${esc(id)} <span class="tag">${esc(info.tags.category)}</span> <span class="tag">${esc(info.tags.language)}</span> <span class="tag">${esc(info.tags.source)}</span></div><div class="input">${esc(info.input)}</div>${keyHtml}</td>${tds}</tr>`
  }).join('')

  const runList = runs.map((r) => `<li>${esc(r.runId)} · ${esc(r.promptVersion)}${r.reps > 1 ? ` · ×${r.reps}` : ''} · ${r.rows.length} answers</li>`).join('')

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Eval report: ${esc(runs[0]?.runId.split('-').slice(-1)[0] ?? '')}</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font:14px/1.45 -apple-system,system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}p.lead{color:#555;margin:0 0 16px;max-width:900px}
table{border-collapse:collapse;background:#fff}th,td{border:1px solid #e3e3e3;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f2f2f2;font-weight:600;position:sticky;top:0;z-index:1}
.summary td.col{font-weight:600;white-space:nowrap}.summary td:nth-child(2){white-space:nowrap}.weak{background:#fdecea}
.bar{width:90px;height:8px;background:#eee;border-radius:4px;display:inline-block;margin-right:6px;vertical-align:middle}.bar span{display:block;height:100%;background:#3a8f5c;border-radius:4px}
.grid td{min-width:150px;max-width:260px}.grid td.note{min-width:320px;max-width:420px}
.id{font-weight:600;font-size:12px}.tag{font-weight:400;color:#666;background:#f0f0f0;border-radius:3px;padding:0 4px}.input{margin-top:4px;color:#333}
td.pass{background:#e8f5ec}td.fail{background:#fde8e6}td.mixed{background:#fff5d6}td.err{background:#eee;color:#666}td.none{color:#aaa}
summary{cursor:pointer}summary .why{display:block;font-size:12px;color:#8a2b20}
.try ul{margin:6px 0;padding-left:16px}.try li{font-size:12px}.try li.no{color:#8a2b20}.try li.ok{color:#2d6b45}
pre{font-size:11px;background:#f6f6f6;padding:6px;white-space:pre-wrap;max-height:260px;overflow:auto}.errmsg{font-size:12px;color:#666}
.filters{margin:8px 0}.filters button{margin-right:6px;padding:4px 10px;border:1px solid #ccc;border-radius:14px;background:#fff;cursor:pointer}.filters button.on{background:#1d1d1f;color:#fff;border-color:#1d1d1f}
input#q{padding:5px 8px;border:1px solid #ccc;border-radius:6px;width:240px;margin-left:8px}
.key{margin-top:6px;font-size:12px}.why2{font-size:12px;color:#555}.legend span{display:inline-block;padding:1px 8px;margin-right:6px;border-radius:3px}
</style></head><body>
<h1>${suite === 'translate' ? 'Translate' : 'Voice close-out'} eval report</h1>
<p class="lead">Built from ${runs.length} run log${runs.length === 1 ? '' : 's'} already on this computer; no model was called to make it. "Fully right" means every graded check on the note passed. Errors (for example a speed-limit refusal) got no answer, so they count neither way. Category cells under 60% are shaded. With 69 notes, one note is about 1.5 points.</p>
<table class="summary">${head}${body}</table>
<h2>Every note</h2>
<p class="legend"><span class="pass" style="background:#e8f5ec">pass</span><span style="background:#fde8e6">fail</span><span style="background:#fff5d6">passed some tries, not all</span><span style="background:#eee">error, no answer</span> Click a cell for each check and the model's full answer.</p>
<div class="filters"><button data-f="all" class="on">All</button><button data-f="hasfail">Any failure</button><button data-f="different">Models disagree</button><button data-f="allfail">Every model failed</button><input id="q" placeholder="Search notes or ids"></div>
<table class="grid">${gridHead}${gridRows}</table>
<h2>Runs included</h2><ul>${runList}</ul>
<script>
const rows=[...document.querySelectorAll('tr.r')];let f='all';
function apply(){const q=document.getElementById('q').value.toLowerCase();rows.forEach(r=>{const okF=f==='all'||r.classList.contains(f);const okQ=!q||r.cells[0].textContent.toLowerCase().includes(q);r.style.display=okF&&okQ?'':'none'})}
document.querySelectorAll('.filters button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.filters button').forEach(x=>x.classList.remove('on'));b.classList.add('on');f=b.dataset.f;apply()});
document.getElementById('q').oninput=apply;
</script></body></html>`
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const runs = loadRuns(args.files, args.since, args.suite)
  if (!runs.length) {
    console.error('No run logs found (dry runs are skipped). Run an eval first, or name the files.')
    process.exit(1)
  }
  const out = path.join(aiLogDir(), 'evals', args.suite === 'closeout' ? 'report.html' : `report-${args.suite}.html`)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, render(runs, args.suite))
  console.log(`Report built from ${runs.length} run(s): ${out}`)
  console.log('Open it with:  open ' + out)
}

main()
