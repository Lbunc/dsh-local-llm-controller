#!/usr/bin/env node
/**
 * Generate a self-contained report from an existing request log.
 *
 * Usage:
 *   node lib/report-cli.mjs --requests <requests-*.jsonl> \
 *     [--session <session.v4.jsonl.zstd>] [--server-log <llama-server-*.log>] \
 *     [--out <report.html>] [--title <title>] [--context-window <tokens>]
 *
 * The request log is required.  Session and server logs are optional; when
 * present they add prune/compaction/model/restart markers.  Older logs without
 * the new diagnostic fields still work.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildReportHtml } from './report.js'

function fail(msg) {
  console.error('report-cli: ' + msg)
  process.exit(1)
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) fail('missing value after ' + a)
      i += 1
      return argv[i]
    }
    if (a === '--requests' || a === '-r') out.requests = next()
    else if (a === '--session' || a === '-s') out.session = next()
    else if (a === '--server-log' || a === '--server') out.serverLog = next()
    else if (a === '--out' || a === '-o') out.out = next()
    else if (a === '--title') out.title = next()
    else if (a === '--context-window') out.contextWindow = Number(next())
    else if (a === '--runs') out.runs = Number(next())
    else if (a === '--help' || a === '-h') out.help = true
    else if (a.startsWith('-')) fail('unknown option ' + a)
    else out._.push(a)
  }
  return out
}

function usage() {
  console.log(`Usage:
  node lib/report-cli.mjs --requests <requests-*.jsonl> [options]

Options:
  -r, --requests <file>       request JSONL (required)
  -s, --session <file>        DSH session .jsonl / .jsonl.zstd (optional)
      --server-log <file>     llama-server log (optional; restart/context markers;
                              .part2/.part3 shards of the same run are merged automatically)
  -o, --out <file>            output HTML (default: <requests-dir>/reports/report-<run>-custom.html)
      --title <text>          report title
      --context-window <n>    override context window for percentage buckets
      --runs <n>              optional run count shown in the header
`)
}

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

/** zstd frame scanner: DSH session files are concatenated frames, not one frame. */
function readZstdFrames(file) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    fail('this Node.js does not expose zlib.zstdDecompressSync; use a plain JSONL session or Node 22+')
  }
  const buf = fs.readFileSync(file)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  for (let i = 0; i <= buf.length - 4; i += 1) {
    if (buf[i] === magic[0] && buf[i + 1] === magic[1] && buf[i + 2] === magic[2] && buf[i + 3] === magic[3]) starts.push(i)
  }
  if (!starts.length) fail('no zstd frames found: ' + file)
  const chunks = []
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(start, end)))
    } catch (e) {
      // A false magic inside compressed data is possible; ignore that slice.
    }
  }
  if (!chunks.length) fail('could not decompress session: ' + file)
  return Buffer.concat(chunks).toString('utf8')
}

function readSessionEvents(file) {
  if (!file) return []
  const text = /\.zst(?:d)?$/i.test(file) ? readZstdFrames(file) : fs.readFileSync(file, 'utf8')
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch (e) { return null }
  }).filter(Boolean)
}

function schemaHash(tools) {
  if (!Array.isArray(tools)) return null
  const canonical = JSON.stringify(tools)
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 12)
}

function enrichWithSession(records, events) {
  const headers = events
    .filter((e) => e && e.type === 'request/header')
    .map((e) => ({
      time: typeof e.time === 'number' ? e.time : Date.parse(e.time),
      tools: e.data && e.data.header && e.data.header.tools,
      maxTokens: e.data && e.data.header && e.data.header.config && e.data.header.config.maxTokens,
    }))
    .filter((h) => Number.isFinite(h.time))
    .sort((a, b) => a.time - b.time)
  for (const r of records) {
    if (!r || r.kind !== 'request') continue
    const start = Date.parse(r.startedAt || r.ts)
    if (!Number.isFinite(start)) continue
    let best = null
    for (const h of headers) {
      if (h.time <= start && (!best || h.time > best.time)) best = h
    }
    if (!best) continue
    if (!r.toolSchemaHash && best.tools) r.toolSchemaHash = schemaHash(best.tools)
    if (r.maxTokens == null && best.maxTokens != null) r.maxTokens = best.maxTokens
  }
  return records
}

/** Every shard of one run's server log, in order.
 *
 *  `SplitLog` writes `llama-server-<run>.log` then `.part2`, `.part3`, … at
 *  128 MiB.  A verbose run easily outgrows part 1, so pointing `--server-log`
 *  at any shard (or at part 1) must pull in the whole run — otherwise the
 *  f_sim/f_keep lines living in a later shard silently vanish from the report.
 *  Accepts a `.partN` path by mapping back to part 1 first. */
export function serverLogParts(file) {
  const m = /\.part(\d+)$/i.exec(file)
  const base = m ? file.slice(0, m.index) : file
  const parts = []
  if (fs.existsSync(base)) parts.push(base)
  for (let n = 2; n <= 999; n += 1) {
    const p = base + '.part' + n
    if (!fs.existsSync(p)) break
    parts.push(p)
  }
  return parts
}

export function readServerLog(file) {
  const parts = serverLogParts(file)
  if (!parts.length) throw new Error('server log not found: ' + file)
  const texts = []
  for (const p of parts) {
    try { texts.push(fs.readFileSync(p, 'utf8')) } catch (e) { /* skip unreadable shard */ }
  }
  return { text: texts.join('\n'), files: parts }
}

export function serverEvents(file) {
  if (!file) return { events: [], contextWindow: null, selects: [], files: [] }
  const { text, files } = readServerLog(file)
  const events = []
  const selects = []
  let contextWindow = null
  let sawStart = false
  for (const line of text.split(/\r?\n/)) {
    const m = /^\[([^\]]+)\]\s+(.*)$/.exec(line)
    if (!m) continue
    const time = Date.parse(m[1])
    if (!Number.isFinite(time)) continue
    const body = m[2]
    const ctx = /n_ctx_slot\s*=\s*(\d+)/.exec(body)
    // First occurrence only: at trace/debug verbosity the server can repeat
    // this line (e.g. on shutdown), and the last one would be the wrong value.
    if (ctx && contextWindow == null) contextWindow = Number(ctx[1])
    // "selected slot by LCP similarity, f_sim_best = 0.969 (> 0.100 thold), f_keep = 0.973"
    // is emitted for the task that starts immediately after it: evidence that
    // the server saw a reusable prefix, independent of whether it was used.
    const sel = /selected slot by LCP similarity, f_sim_best = ([0-9.]+) \([^)]*\), f_keep = ([0-9.]+)/.exec(body)
    if (sel) selects.push({ time, fSim: Number(sel[1]), fKeep: Number(sel[2]) })
    if (!sawStart && /listening on|server_run_i|model loaded/.test(body)) {
      sawStart = true
      events.push({
        type: 'restart', time, label: '服务启动/重启',
        detail: body.replace(/\s+/g, ' ').slice(0, 180),
      })
    }
  }
  return { events, contextWindow, selects, files }
}

/** Attach each slot-selection line to the request it was emitted for: the
 *  nearest request whose start is within ±3 s of the line.  Only fSim/fKeep
 *  are copied — they are server-side facts, not a proven cause. */
function attachSelects(records, selects) {
  if (!selects.length) return records
  const reqs = records.filter((r) => r && r.kind === 'request')
  for (const r of reqs) {
    const start = Date.parse(r.startedAt || r.ts)
    if (!Number.isFinite(start)) continue
    let best = null
    let bestDelta = Infinity
    for (const s of selects) {
      const d = Math.abs(s.time - start)
      if (d <= 3000 && d < bestDelta) { best = s; bestDelta = d }
    }
    if (!best) continue
    if (r.fSim == null) r.fSim = best.fSim
    if (r.fKeep == null) r.fKeep = best.fKeep
  }
  return records
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) return usage()
  const requests = args.requests || args._[0]
  if (!requests) {
    usage()
    fail('--requests is required')
  }
  if (!fs.existsSync(requests)) fail('requests log not found: ' + requests)
  const records = readJsonLines(requests)
  const sessionEventsRaw = readSessionEvents(args.session)
  enrichWithSession(records, sessionEventsRaw)
  const server = serverEvents(args.serverLog)
  attachSelects(records, server.selects)
  const events = [
    ...sessionEventsRaw.filter((e) => /^(compaction\/|model\/selection$|permission\/preset$)/.test(e.type || '')),
    ...server.events,
  ]
  const base = path.basename(requests).replace(/^requests-/, '').replace(/\.jsonl$/, '')
  const out = args.out || path.join(path.dirname(requests), 'reports', 'report-' + base + '-custom.html')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const html = buildReportHtml(records, {
    generatedAt: new Date().toISOString(),
    runs: args.runs != null ? args.runs : 1,
    title: args.title || '本地模型遥测报告',
    source: requests,
    session: args.session || null,
    serverLog: args.serverLog || null,
    contextWindow: args.contextWindow || server.contextWindow || null,
    events,
  })
  fs.writeFileSync(out, html, 'utf8')
  console.log('report written: ' + out)
  console.log('requests: ' + records.filter((r) => r && r.kind === 'request').length
    + ' · events: ' + events.length
    + (server.files.length ? ' · server log parts: ' + server.files.length : ''))
}

// Importable for tests: only run the CLI when invoked as a script.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
