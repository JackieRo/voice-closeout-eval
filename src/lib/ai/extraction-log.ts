/**
 * Where extraction records go until there is an `Extraction` table.
 *
 * One JSON object per line ("JSON lines") appended to `extractions.jsonl` in
 * AI_LOG_DIR, or `.ai-logs/` in the project folder, which git ignores. The file is
 * also the usage and cost log: `npm run ai:usage` adds it up.
 *
 * The records hold the cleaner's words, so the folder must stay out of git.
 * On Railway the disk is wiped on every deploy; that is acceptable only while no
 * real feature calls this. The database sink replaces it before one does.
 */
import fs from 'fs'
import path from 'path'
import type { ExtractionRecord } from './extract'

export type ExtractionSink = (record: ExtractionRecord) => void | Promise<void>

export function aiLogDir(): string {
  return process.env.AI_LOG_DIR || path.join(process.cwd(), '.ai-logs')
}

export function extractionLogPath(): string {
  return path.join(aiLogDir(), 'extractions.jsonl')
}

export function jsonlSink(file: string = extractionLogPath()): ExtractionSink {
  return (record) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(record) + '\n')
  }
}

export function readExtractionLog(file: string = extractionLogPath()): ExtractionRecord[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as ExtractionRecord)
}
