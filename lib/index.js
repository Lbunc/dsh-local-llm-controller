/**
 * Local LLM Controller — Host half (DSH 0.1.7-rc.1 plugin API).
 *
 * Manages a llama-server child process for TWO model SLOTS (A/B) — each slot is
 * a model folder plus a chosen GGUF and its own eight launch-parameter groups
 * (text/vision × fast/long-context).
 *
 * 0.1.7 architecture: the plugin is a class extending TypertRemoteService, so
 * the browser card reaches it through Typert Remote (`ctx.remote.localLlm.*`)
 * instead of the 0.1.5 settings action bus (settings/updated is dead). All
 * user-tunable fields live in `static Config` marked volatile — config edits
 * never restart the plugin row.
 *
 *   Remote methods:  getState / start / stop / saveConfig / listSlotFiles /
 *                    addProviders
 *
 * Config sources, in override order (file wins, as before):
 *   1. loader row config (settings.yaml `local-llm-controller` section, all
 *      volatile) — schema defaults on a fresh install,
 *   2. ~/.dsh/local-llm.config.json — written by the card's「保存配置」
 *      (remote saveConfig), re-read on every start.
 * Config is re-resolved on every start (card edits apply to the next launch).
 *
 * The DSH provider entries (llm-pi-ai.providers) are written ONLY by the
 * card's「添加到模型列表」button (remote addProviders) through
 * settings.mutate('llm-pi-ai', …) — a whole-dict replace that also drops the
 * legacy `dsh-local-*` keys. Both slots share ONE provider (`dsh-local`), one
 * entry per slot's chosen GGUF in its models list — one local server endpoint
 * (port) serves whichever slot is running, so a single provider with both
 * models keeps the model picker honest.
 *
 * Automatic arguments: -m, -a (alias), --port, --host, --api-key, and — when
 * the started mode is vision — --mmproj + --image-min-tokens from the same
 * folder's mmproj file. Machine-specific values (llama.cpp dir, port, API key,
 * model folders) are never hardcoded; they live in the config sources above.
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import z from '@deepseek-ai/schemastery'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in test/logic.test.mjs — semantics frozen)
// ---------------------------------------------------------------------------

/** The eight parameter groups: 2 slots × text/vision × fast/long-context. */
export const PRESET_GROUPS = ['text:fast', 'text:long', 'vision:fast', 'vision:long']

/** Flags that are switches: they take NO value. A row whose value is empty is
 *  emitted for these alone — every OTHER flag needs a value, so an empty value
 *  means "the user removed this parameter" and the row is skipped entirely.
 *
 *  Why this matters: emitting a bare value-taking flag makes llama.cpp consume
 *  the NEXT argument as its value — a bare `--reasoning-budget` swallows `-c`,
 *  then dies with `invalid stoi argument` and the server never starts. (The old
 *  template shipped `--reasoning-budget` with an empty value, so a fresh
 *  install failed exactly this way.) Only flags PROVEN to take no value may be
 *  listed here: a wrongly-listed flag silently drops its value.
 *
 *  This set is a FALLBACK, not the source of truth: each row may carry an
 *  explicit `switch` marking (see normalizeArgRow) and only falls back to this
 *  whitelist when unmarked. llama.cpp has more pure switches than any hardcoded
 *  list can track (`--offline`, `--jinja`, `-cb`, `--warmup`, …) and custom
 *  builds add more — `-cmoe`/`--cpu-moe` (MoE expert-cache master switch,
 *  without it --moe-cache-mib/--load-mode are inert and decode collapses 7×) —
 *  so unmarked empty-value rows are dropped WITH a startup warning, and the
 *  card UI offers an explicit 开关/取值 toggle per row. */
export const SWITCH_FLAGS = new Set(['--metrics', '--slots', '-cmoe', '--cpu-moe'])

/** Dash-stripped stems of SWITCH_FLAGS: llama.cpp accepts `-x` and `--x`
 *  interchangeably, so the whitelist is matched on the dash-less stem. */
const SWITCH_STEMS = new Set([...SWITCH_FLAGS].map((f) => f.replace(/^-+/, '')))

/** Switch test with dash normalization: `-cmoe` ≡ `--cmoe`, `-metrics` ≡
 *  `--metrics`. Long aliases are separate stems (`cmoe` ≠ `cpu-moe`). */
export function isSwitchFlag(flag) {
  return typeof flag === 'string' && SWITCH_STEMS.has(flag.replace(/^-+/, ''))
}

/** Derive a display alias + provider key from a GGUF file name. */
export function deriveModelNames(file) {
  // Multi-part GGUF names end with -00001-of-00002; the display alias must not
  // leak the shard suffix (and the provider key shouldn't either).
  const alias = (file || '').replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '') || ''
  const slug = alias.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return { alias, providerKey: 'dsh-local-' + (slug || 'model') }
}

/** Basic launch-parameter rows prefilled for a fresh parameter group.
 *
 *  Deliberately generic: these are the parameters any llama.cpp server wants,
 *  with values that are safe for an unknown model. Model-specific tuning is NOT
 *  baked in here — `-ncmoe` in particular cannot be chosen without knowing the
 *  model size vs. the card (llama.cpp's own auto-fit refuses to pick it when
 *  -ngl is pinned, see docs/measurements/), so it stays a documented tip
 *  instead of a default. */
export function defaultPresetArgs(group) {
  const ctx = group.indexOf('long') >= 0 ? 131072 : 32768
  return [
    { flag: '-ngl', value: '99' },
    { flag: '-fa', value: 'on' },
    { flag: '-t', value: '14' },
    { flag: '-tb', value: '14' },
    { flag: '-np', value: '1' },
    { flag: '--cache-type-k', value: 'q8_0' },
    { flag: '--cache-type-v', value: 'q8_0' },
    { flag: '--temp', value: '1.0' },
    { flag: '--top-k', value: '20' },
    { flag: '--top-p', value: '0.95' },
    { flag: '--min-p', value: '0.0' },
    { flag: '--repeat-penalty', value: '1' },
    { flag: '--presence-penalty', value: '0' },
    // 8192 = thinking cap. A value is REQUIRED here: an empty one used to ship
    // a bare `--reasoning-budget` that swallowed the next argument and stopped
    // the server from starting (see buildPresetArgv).
    { flag: '--reasoning-budget', value: '8192' },
    { flag: '-c', value: String(ctx) },
    { flag: '--metrics', value: '', switch: true },
    { flag: '--slots', value: '', switch: true },
  ]
}

/** Emit parameter rows as flat CLI args. Row kinds:
 *  - `switch: true` (explicitly marked, e.g. from the card's 开关 toggle): the
 *    flag is always emitted, with its value appended only when it has one;
 *  - `switch: false` (explicitly marked value-taking): needs a value;
 *  - unmarked rows fall back to the SWITCH_FLAGS whitelist (legacy configs).
 *  A value-taking flag with an empty value is skipped — never emitted bare,
 *  because a bare value-taking flag swallows the following argument — and its
 *  flag is reported to the optional `onDrop` callback so the caller can log
 *  the drop instead of failing silently (the silent `-cmoe` loss, 2026-10-21).
 *  Exported (pure) so the regression below is unit-testable. */
export function buildPresetArgv(rows, onDrop) {
  const out = []
  for (const r of rows || []) {
    if (!r || !r.flag) continue
    const isSwitch = r.switch === true || (r.switch !== false && isSwitchFlag(r.flag))
    if (!r.value && !isSwitch) {
      if (onDrop) onDrop(r.flag)
      continue
    }
    out.push(r.flag)
    if (r.value) out.push(r.value)
  }
  return out
}

/** Normalize one raw argument row to { flag, value, switch } or drop it when
 *  invalid. The `switch` boolean is MATERIALIZED here — the single point where
 *  explicit marking (`row.switch === true/false`) is combined with whitelist
 *  inference for unmarked rows — so every downstream consumer (argv builder,
 *  card UI) reads a plain boolean and never re-derives it. */
export function normalizeArgRow(row) {
  if (!row || typeof row !== 'object') return null
  const flag = typeof row.flag === 'string' ? row.flag.trim() : ''
  if (!flag) return null
  const value = typeof row.value === 'string' ? row.value : (row.value == null ? '' : String(row.value))
  const marked = row.switch === true ? true : (row.switch === false ? false : undefined)
  return { flag, value, switch: marked === undefined ? isSwitchFlag(flag) : marked }
}

/** Normalize a raw presets object to all eight groups. An ABSENT group
 *  (fresh install, or a config predating the group) is seeded from the
 *  default template — that is the "installed defaults" moment. A STORED
 *  group — INCLUDING one that lacks rows the template later gained, and one
 *  the user emptied — is the user's state and is kept verbatim. Template
 *  updates never backfill stored groups: an upgrade must not silently change
 *  parameters the user already tuned. */
export function normalizePresets(raw) {
  const out = {}
  for (const g of PRESET_GROUPS) {
    const rows = (raw && raw[g] && Array.isArray(raw[g])) ? raw[g] : null
    out[g] = rows ? rows.map(normalizeArgRow).filter(Boolean) : defaultPresetArgs(g)
  }
  return out
}

/** Common llama.cpp spellings of the two flags whose values are derived into
 *  the DSH model entry. Users routinely write `--ctx-size` or `--predict`
 *  instead of `-c`/`-n`; without this alias set contextWindow/maxTokens would
 *  silently fall back to defaults. */
const FLAG_ALIASES = {
  '-c': ['-c', '--ctx-size', '--ctx_size', '--ctx-len', '--ctx_len'],
  '--ctx-size': ['--ctx-size', '--ctx_size', '--ctx-len', '--ctx_len', '-c'],
  '-n': ['-n', '--predict', '--n-predict', '--n_predict'],
  '--predict': ['--predict', '--n-predict', '--n_predict', '-n'],
}

/** Find the value of a flag (e.g. -c) inside parameter rows; null when absent.
 *  Matching is alias-aware for -c/--ctx-size and -n/--predict. */
export function argValue(rows, flag) {
  if (!Array.isArray(rows)) return null
  const want = FLAG_ALIASES[flag] ? new Set(FLAG_ALIASES[flag]) : new Set([flag])
  for (const r of rows) if (r && want.has(r.flag)) return r.value || null
  return null
}

/** Output cap for the DSH model entry: a quarter of the group's `-c` context
 *  size. The compaction engine treats this value as the request's RESERVED
 *  completion tokens, so c/2 would push the pressure threshold down to ~0.48W
 *  and break the 70% proportional trigger; c/4 keeps threshold = 0.7W exactly
 *  (32k → 22937, 131k → 91750) while still covering reasoning + answer for
 *  local small models. Null when `-c` is absent or not a positive integer —
 *  callers then keep the stored value. */
export function maxTokensFor(rows) {
  const v = argValue(rows, '-c')
  if (v === null) return null
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? Math.floor(n / 4) : null
}

// ---------------------------------------------------------------------------
// Module constants + file helpers
// ---------------------------------------------------------------------------

/** The single llm-pi-ai provider shared by both slots — stable key so model
 *  renames on the models page and repeated「添加到模型列表」presses keep one
 *  coherent local provider; one entry per slot's chosen model inside it. */
const PROVIDER_KEY = 'dsh-local'
const PROVIDER_NAME = 'Local LLM'

/** Four thinking levels. The accepted wire set is per chat template, so this
 *  map targets the Qwen chat-template family used by the plugin's models:
 *  Qwen4 enumerates xhigh/high/low/off (no medium) and llama normalises
 *  none -> off. Keep four distinct, valid levels: DSH medium -> model high,
 *  DSH high -> model xhigh. */
const REASONING_EFFORTS = { off: 'none', low: 'low', medium: 'high', high: 'xhigh' }

/** Cordis service key AND Typert Remote namespace (they must stay equal —
 *  TypertRemoteService binds both to the same name). */
const SERVICE_KEY = 'localLlm'

/** Marker property written by the TS `Remote` decorator; hand-written here
 *  because this plugin is plain JS (no decorators). Same shape, version 1. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

const POLL_MS = 2000

/** Loader-config defaults (also the schema defaults below). */
const DEF = {
  llamaDir: '', // author-machine path removed — fresh users must set it in the card
  serverExe: 'llama-server.exe', // linux/mac: llama-server
  port: 55555,
  apiKey: '', // empty = no auth (127.0.0.1 loopback only); set to require a key
  settingsNs: 'llm-pi-ai', // namespace holding the DSH providers
  curlPath: '', // empty = auto-detect; set to override
  // Cold start of a large local GGUF can spend minutes in mmap / CUDA / expert
  // upload before /health answers. 90 s is the historical default; raise it in
  // local-llm.config.json when a model needs longer. The polling loop also
  // extends the deadline while the server keeps writing output (see
  // beginPolling), so this is a no-progress threshold, not a hard kill timer.
  startupTimeoutMs: 90000,
  logging: {}, // observability block; see normalizeLogging / LOG_DEFAULTS
}

/** Volatile schema fields resolve to frozen `{ get() }` references (cosmokit
 *  createVolatile — every read path wraps, including schema defaults); the
 *  official pattern reads them with `.get()` (dsh-llm-pi-ai/lib/index.js
 *  L2544 `config.providers.get()`). The write symbol is module-private, so
 *  the reference is detected by its frozen+get shape. */
function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && Object.isFrozen(value) && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

/** The card's config file (override layer; written by remote saveConfig). */
function configFilePath() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'local-llm.config.json')
}

function readFileConfig() {
  try {
    const p = configFilePath()
    if (!fs.existsSync(p)) return null
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  } catch (e) {
    console.log('[local-llm] local-llm.config.json ignored: ' + ((e && e.message) || String(e)))
    return null
  }
}

/** Merge a Save payload into the config file: only keys the payload actually
 *  carries are written; every other top-level key, slot sub-field (alias,
 *  unknown future fields) and the logging block keep their file value.
 *  Plain objects merge recursively, arrays replace (preset row lists are
 *  whole-group replacements). This is the single write-back path — the old
 *  whitelist rebuild silently dropped serverExe/settingsNs/curlPath, every
 *  `slots.*.alias`, and any unknown top-level key. */
export function mergeConfig(existing, patch) {
  const out = (existing && typeof existing === 'object' && !Array.isArray(existing))
    ? Object.assign({}, existing) : {}
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out
  for (const key of Object.keys(patch)) {
    const v = patch[key]
    if (v === undefined) continue
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[key] = mergeConfig(out[key], v)
    } else {
      out[key] = v
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Observability helpers (server log + request telemetry)
//
// The controller never proxies the model traffic itself, so before this file
// the only trace of a request was llama-server's ~4 KiB stdout ring buffer.
// These helpers add two durable, bounded artifacts:
//   logs/local-llm/llama-server.log   full timestamped stdout+stderr of the child
//   logs/local-llm/requests.jsonl     one JSON object per request (proxy) and
//                                     one per llama.cpp perf block (server side)
// Rotation is synchronous and size-capped, so a runaway `-v` log cannot fill
// the disk. All writes are best-effort: logging must never break inference.
// ---------------------------------------------------------------------------

export const LOG_DEFAULTS = {
  enabled: true,
  dir: '',
  serverLog: true,
  requestLog: true,
  // One run = one llama-server start. Files are split into .part2/.part3 at
  // this size; the run pair is deleted only when a newer run supersedes it.
  partMaxBytes: 128 * 1024 * 1024,
  snapshotKeepDays: 30,
  // Used only to label a client cancellation as timeout vs cancel; should
  // match the provider's streamIdleTimeoutMs.
  timeoutMs: 300000,
  proxy: true,
  proxyPort: 0,
  maxBodyBytes: 64 * 1024 * 1024,
  // Deprecated: accepted for older configs, no longer used for rotation.
  serverLogMaxBytes: 64 * 1024 * 1024,
  serverLogKeep: 5,
  requestLogMaxBytes: 32 * 1024 * 1024,
  requestLogKeep: 10,
  verbose: true,
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** Resolve the `logging` config block (file layer wins over the loader row).
 *  Paths accept {DSH_HOME}, {llamaDir}, `~`, absolute and DSH_HOME-relative
 *  forms; an empty dir means <DSH_HOME>/logs/local-llm. */
export function normalizeLogging(raw, llamaDir) {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  const home = dshHome()
  const resolveDir = (s) => {
    let v = typeof s === 'string' ? s.trim() : ''
    if (!v) v = path.join(home, 'logs', 'local-llm')
    v = v.replace(/\{DSH_HOME\}/g, home).replace(/\{llamaDir\}/g, llamaDir || '')
    if (v === '~' || v.startsWith('~/') || v.startsWith('~\\')) v = path.join(os.homedir(), v.slice(1))
    if (!path.isAbsolute(v)) v = path.resolve(home, v)
    return path.normalize(v)
  }
  const int = (v, d, min) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return d
    return Math.max(min, Math.floor(n))
  }
  const port = int(o.proxyPort, 0, 0)
  return {
    enabled: o.enabled !== false,
    dir: resolveDir(o.dir),
    serverLog: o.serverLog !== false,
    requestLog: o.requestLog !== false,
    partMaxBytes: int(o.partMaxBytes, LOG_DEFAULTS.partMaxBytes, 1024 * 1024),
    snapshotKeepDays: int(o.snapshotKeepDays, LOG_DEFAULTS.snapshotKeepDays, 1),
    timeoutMs: int(o.timeoutMs, LOG_DEFAULTS.timeoutMs, 1000),
    proxy: o.proxy !== false,
    proxyPort: port >= 0 && port <= 65535 ? port : 0,
    maxBodyBytes: int(o.maxBodyBytes, LOG_DEFAULTS.maxBodyBytes, 1024 * 1024),
    // Accepted for older config files; rotation is run-based now.
    serverLogMaxBytes: int(o.serverLogMaxBytes, LOG_DEFAULTS.serverLogMaxBytes, 1024 * 1024),
    serverLogKeep: int(o.serverLogKeep, LOG_DEFAULTS.serverLogKeep, 1),
    requestLogMaxBytes: int(o.requestLogMaxBytes, LOG_DEFAULTS.requestLogMaxBytes, 1024 * 1024),
    requestLogKeep: int(o.requestLogKeep, LOG_DEFAULTS.requestLogKeep, 1),
    verbose: o.verbose !== false,
  }
}

export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

/** Local-time run id used in every artifact of one llama-server start. */
export function formatRunId(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

/** Append-only, line-oriented file that splits into .part2/.part3 at maxBytes.
 *  It never deletes parts itself: the whole run is removed when superseded. */
export class SplitLog {
  constructor(dir, base, maxBytes, options = {}) {
    this.dir = dir
    this.base = base
    this.maxBytes = Math.max(1024 * 1024, Number(maxBytes) || LOG_DEFAULTS.partMaxBytes)
    this.prefixTimestamp = options.prefixTimestamp === true
    this.partial = ''
    this.part = 1
    this.bytes = 0
    this.closed = false
    fs.mkdirSync(this.dir, { recursive: true })
    this.path = this._path(1)
    try {
      this.bytes = fs.statSync(this.path).size
    } catch (e) {
      this.bytes = 0
      try { fs.closeSync(fs.openSync(this.path, 'a')) } catch (x) { /* noop */ }
    }
  }

  _path(part) {
    if (part <= 1) return path.join(this.dir, this.base)
    return path.join(this.dir, this.base + '.part' + part)
  }

  _rotatePart() {
    this.part += 1
    this.path = this._path(this.part)
    this.bytes = 0
  }

  _appendLine(line) {
    const body = this.prefixTimestamp ? '[' + new Date().toISOString() + '] ' + line : line
    const buf = Buffer.from(body + '\n', 'utf8')
    // Keep the current part line-aligned when it already has content; a single
    // oversized write is then split across part2/part3 instead of silently
    // exceeding the cap.
    if (this.bytes > 0 && this.bytes + buf.length > this.maxBytes) this._rotatePart()
    let off = 0
    while (off < buf.length) {
      let room = this.maxBytes - this.bytes
      if (room <= 0) { this._rotatePart(); room = this.maxBytes }
      const n = Math.min(room, buf.length - off)
      try {
        fs.appendFileSync(this.path, buf.subarray(off, off + n))
        this.bytes += n
      } catch (e) { return }
      off += n
      if (off < buf.length) this._rotatePart()
    }
  }

  write(chunk) {
    if (this.closed) return
    let text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    text = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    this.partial += text
    let idx
    while ((idx = this.partial.indexOf('\n')) >= 0) {
      const line = this.partial.slice(0, idx)
      this.partial = this.partial.slice(idx + 1)
      this._appendLine(line)
    }
    if (this.partial.length > 1024 * 1024) {
      const line = this.partial
      this.partial = ''
      this._appendLine(line)
    }
  }

  flush() {
    if (this.closed || !this.partial) return
    const line = this.partial
    this.partial = ''
    this._appendLine(line)
  }

  close() {
    if (this.closed) return
    this.flush()
    this.closed = true
  }
}

/** Every file family belonging to one run; used by retention and reports. */
const RUN_FILE_RE = /^(llama-server|requests|snapshot)-(\d{8}-\d{6}(?:-\d+)?)(?:[.-]|$)/

export function listRunIds(dir) {
  try {
    const ids = new Set()
    for (const name of fs.readdirSync(dir)) {
      const m = RUN_FILE_RE.exec(name)
      if (m) ids.add(m[2])
    }
    return [...ids].sort()
  } catch (e) {
    return []
  }
}

/** Keep the current run plus the immediately preceding one; delete anything
 *  older (all parts, both the JSONL and the human-readable file). */
export function cleanupOldRuns(dir, currentRunId, keep = 2) {
  const removed = []
  const LOG_RE = /^(llama-server|requests)-(\d{8}-\d{6}(?:-\d+)?)(?:[.-]|$)/
  try {
    const ids = new Set()
    for (const name of fs.readdirSync(dir)) {
      const m = LOG_RE.exec(name)
      if (m) ids.add(m[2])
    }
    const previous = [...ids].filter((id) => id !== currentRunId).sort()
    const keepSet = new Set([currentRunId].concat(previous.slice(-(Math.max(1, keep) - 1))))
    for (const name of fs.readdirSync(dir)) {
      const m = LOG_RE.exec(name)
      if (!m || keepSet.has(m[2])) continue
      try { fs.unlinkSync(path.join(dir, name)); removed.push(name) } catch (e) { /* noop */ }
    }
  } catch (e) { /* noop */ }
  return { kept: listRunIds(dir), removed }
}

/** Snapshots live for 30 days by default; reports are not touched. */
export function cleanupOldSnapshots(dir, days = LOG_DEFAULTS.snapshotKeepDays, now = Date.now()) {
  const cutoff = now - Math.max(1, days) * 24 * 60 * 60 * 1000
  const removed = []
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^snapshot-\d{8}-\d{6}(?:-\d+)?\.json$/.test(name)) continue
      const p = path.join(dir, name)
      try {
        if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed.push(name) }
      } catch (e) { /* noop */ }
    }
  } catch (e) { /* noop */ }
  return removed
}

const COMPACTION_MARKER = 'compaction engine for this AI coding assistant'

/** Classify a request from its purpose header (preferred) or the summary
 *  instruction embedded as the final user message (fallback). */
export function detectPurpose(body) {
  const text = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8')
  if (text.length && text.includes(COMPACTION_MARKER)) return 'compaction'
  return 'normal'
}

function pickNumber(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return null
}

/** Normalise the many usage/timings shapes returned by OpenAI-compatible
 *  llama.cpp forks. Returns null when the object carries no counters at all. */
export function extractUsage(json) {
  if (!json || typeof json !== 'object') return null
  const u = (json.usage && typeof json.usage === 'object') ? json.usage : {}
  const t = (json.timings && typeof json.timings === 'object') ? json.timings : {}
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object') ? u.prompt_tokens_details : {}
  const promptN = pickNumber(t.prompt_n)
  const cacheN = pickNumber(t.cache_n)
  const hasUsagePrompt = (typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens))
    || (typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens))
  let prompt = pickNumber(u.prompt_tokens, u.input_tokens, promptN)
  const cached = pickNumber(details.cached_tokens, u.cached_tokens, u.cache_read_input_tokens, u.cacheRead, cacheN)
  if (promptN != null && (!hasUsagePrompt || (prompt === 0 && cacheN != null))) {
    prompt = promptN + (cacheN == null ? 0 : cacheN)
  }
  const completion = pickNumber(u.completion_tokens, u.output_tokens, t.predicted_n)
  const total = pickNumber(u.total_tokens, (prompt != null && completion != null) ? prompt + completion : null)
  const promptMs = pickNumber(t.prompt_ms)
  const decodeMs = pickNumber(t.predicted_ms)
  const predictedN = pickNumber(t.predicted_n)
  const promptTps = pickNumber(t.prompt_per_second)
  const decodeTps = pickNumber(t.predicted_per_second)
  const draftN = pickNumber(t.draft_n)
  const draftAccepted = pickNumber(t.draft_n_accepted)
  if (prompt == null && cached == null && completion == null && promptMs == null && decodeMs == null) return null
  return {
    promptTokens: prompt,
    cachedTokens: cached,
    completionTokens: completion,
    totalTokens: total,
    serverPromptMs: promptMs,
    serverDecodeMs: decodeMs,
    promptN,
    cacheN,
    predictedN,
    promptTps,
    decodeTps,
    draftN,
    draftAccepted,
    timings: Object.keys(t).length ? t : null,
  }
}

function hasFirstToken(json) {
  if (!json || !Array.isArray(json.choices) || !json.choices.length) return false
  const choice = json.choices[0]
  if (!choice || typeof choice !== 'object') return false
  if (typeof choice.text === 'string' && choice.text.length) return true
  const delta = choice.delta
  if (delta && typeof delta === 'object') {
    if (typeof delta.content === 'string' && delta.content.length) return true
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) return true
    if (typeof delta.reasoning === 'string' && delta.reasoning.length) return true
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true
  }
  const message = choice.message
  if (message && typeof message === 'object') {
    if (typeof message.content === 'string' && message.content.length) return true
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.length) return true
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) return true
  }
  return false
}

/** Classify how one request ended. `aborted` covers client-side cancels (the
 *  provider's idle timeout and a user cancel look the same on the wire); the
 *  timeout threshold decides which label to use. */
export function requestStatus({ aborted, timedOut, error, httpStatus } = {}) {
  if (aborted) return timedOut ? 'timeout' : 'cancel'
  if (error) return 'error'
  if (typeof httpStatus === 'number' && httpStatus >= 400) return 'error'
  return 'normal'
}

function localStamp(iso) {
  const d = iso ? new Date(iso) : new Date()
  if (!Number.isFinite(d.getTime())) return '-'
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

function fmtInt(v) {
  return (typeof v === 'number' && Number.isFinite(v)) ? v.toLocaleString('en-US') : '-'
}

function fmtSec(ms) {
  return (typeof ms === 'number' && Number.isFinite(ms)) ? (ms / 1000).toFixed(2) + 's' : '-'
}

function fmtTps(v) {
  return (typeof v === 'number' && Number.isFinite(v)) ? v.toFixed(1) + ' t/s' : '-'
}

function fmtPct(v) {
  return (typeof v === 'number' && Number.isFinite(v)) ? (v * 100).toFixed(1) + '%' : '-'
}

/** One request = one human-readable line (never contains prompt text). */
export function humanRequestLine(rec) {
  const labels = { normal: '正常', timeout: '超时', cancel: '取消', error: '错误' }
  const draft = (rec.draftN != null)
    ? fmtInt(rec.draftN) + '/' + fmtInt(rec.draftAccepted) + ' (' + fmtPct(rec.draftAcceptRate) + ')'
    : '-'
  return [
    localStamp(rec.ts),
    '用途=' + (rec.purpose || '-'),
    '会话=' + (rec.session || '-'),
    'prompt=' + fmtInt(rec.promptTokens) + ' (缓存=' + fmtInt(rec.cachedTokens) + ' / 新算=' + fmtInt(rec.newPromptTokens) + ')',
    'prefill=' + fmtSec(rec.prefillMs) + ' (' + fmtTps(rec.prefillTps) + ')',
    'decode=' + fmtSec(rec.decodeMs) + ' (' + fmtTps(rec.decodeTps) + ')',
    '输出=' + fmtInt(rec.completionTokens),
    'draft=' + draft,
    'TTFB=' + fmtSec(rec.ttfbMs),
    '排队=' + fmtSec(rec.queueMs),
    ...(rec.modelMismatch ? ['模型不符(期望=' + (rec.expectedModel || '?') + ')'] : []),
    '状态=' + (labels[rec.status] || rec.status || '-'),
  ].join(' | ').replace(/[\r\n]+/g, ' ')
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ))
}

function svgLineChart(series, opts = {}) {
  const width = opts.width || 760
  const height = opts.height || 220
  const padL = 52
  const padR = 18
  const padT = 18
  const padB = 30
  const all = []
  for (const s of series) for (const p of s.points) all.push(p)
  if (!all.length) return '<p class="empty">无数据</p>'
  const xMin = Math.min(...all.map((p) => p.x))
  const xMax = Math.max(...all.map((p) => p.x))
  const yMaxRaw = Math.max(...all.map((p) => p.y))
  const yMax = opts.maxY != null ? opts.maxY : Math.max(1, yMaxRaw * 1.1)
  const sx = (x) => padL + (xMax === xMin ? 0 : ((x - xMin) / (xMax - xMin)) * (width - padL - padR))
  const sy = (y) => height - padB - (Math.max(0, Math.min(yMax, y)) / yMax) * (height - padT - padB)
  const lines = series.map((s) => '<polyline fill="none" stroke="' + s.color + '" stroke-width="2" points="'
    + s.points.map((p) => sx(p.x).toFixed(1) + ',' + sy(p.y).toFixed(1)).join(' ') + '"/>').join('')
  const grid = [0, yMax / 2, yMax].map((v) => '<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + sy(v).toFixed(1)
    + '" y2="' + sy(v).toFixed(1) + '" stroke="#e5e7eb"/><text x="' + (padL - 8) + '" y="' + (sy(v) + 4).toFixed(1)
    + '" text-anchor="end" font-size="11" fill="#6b7280">' + (opts.unit === '%' ? Math.round(v) + '%' : Math.round(v)) + '</text>').join('')
  const xLabels = '<text x="' + padL + '" y="' + (height - 8) + '" font-size="11" fill="#6b7280">' + escHtml(localStamp(new Date(xMin).toISOString())) + '</text>'
    + '<text x="' + (width - padR) + '" y="' + (height - 8) + '" text-anchor="end" font-size="11" fill="#6b7280">' + escHtml(localStamp(new Date(xMax).toISOString())) + '</text>'
  const legend = series.map((s, i) => '<span style="color:' + s.color + '">■</span> ' + escHtml(s.name) + (i < series.length - 1 ? '　' : '')).join('')
  return '<div class="legend">' + legend + '</div><svg viewBox="0 0 ' + width + ' ' + height + '" role="img">'
    + grid + lines + xLabels + '</svg>'
}

function svgBars(items, opts = {}) {
  if (!items.length) return '<p class="empty">无数据</p>'
  const width = opts.width || 760
  const rowH = 30
  const height = Math.max(rowH, items.length * rowH + 10)
  const labelW = 170
  const max = Math.max(1, ...items.map((i) => i.value))
  const rows = items.map((it, idx) => {
    const y = idx * rowH + 8
    const w = ((width - labelW - 70) * it.value) / max
    return '<text x="0" y="' + (y + 14) + '" font-size="12" fill="#374151">' + escHtml(it.label) + '</text>'
      + '<rect x="' + labelW + '" y="' + y + '" width="' + w.toFixed(1) + '" height="18" rx="3" fill="' + (it.color || '#3b82f6') + '"/>'
      + '<text x="' + (labelW + w + 8).toFixed(1) + '" y="' + (y + 14) + '" font-size="12" fill="#374151">' + escHtml(it.text != null ? it.text : String(it.value)) + '</text>'
  }).join('')
  return '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img">' + rows + '</svg>'
}

/** Self-contained HTML report: four sections, no prompt text, no external
 *  assets. Records are the `kind:"request"` objects from requests-*.jsonl. */
export function buildReportHtml(records, meta = {}) {
  const rows = (records || []).filter((r) => r && r.kind === 'request')
    .sort((a, b) => String(a.startedAt || a.ts).localeCompare(String(b.startedAt || b.ts)))
  const ts = (r) => Date.parse(r.startedAt || r.ts)
  const perfRows = rows.filter((r) => Number.isFinite(ts(r)) && (r.prefillTps != null || r.decodeTps != null))
  const prefillSeries = {
    name: 'prefill t/s', color: '#16a34a',
    points: perfRows.filter((r) => r.prefillTps != null).map((r) => ({ x: ts(r), y: Number(r.prefillTps) })),
  }
  const decodeSeries = {
    name: 'decode t/s', color: '#2563eb',
    points: perfRows.filter((r) => r.decodeTps != null).map((r) => ({ x: ts(r), y: Number(r.decodeTps) })),
  }
  const cacheRows = rows.filter((r) => Number.isFinite(ts(r)) && r.promptTokens > 0 && r.cachedTokens != null)
  const cacheSeries = {
    name: '缓存命中率', color: '#f59e0b',
    points: cacheRows.map((r) => ({ x: ts(r), y: (Number(r.cachedTokens) / Number(r.promptTokens)) * 100 })),
  }
  const cacheAvg = cacheRows.length
    ? cacheRows.reduce((a, r) => a + Number(r.cachedTokens) / Number(r.promptTokens), 0) / cacheRows.length
    : null
  const buckets = [
    { label: '< 32k', min: 0, max: 32768 },
    { label: '32k–64k', min: 32768, max: 65536 },
    { label: '64k–96k', min: 65536, max: 98304 },
    { label: '96k–128k', min: 98304, max: 131072 },
    { label: '128k–160k', min: 131072, max: 163840 },
    { label: '≥ 160k', min: 163840, max: Infinity },
  ]
  const promptBars = buckets.map((b) => {
    const n = rows.filter((r) => Number(r.promptTokens) >= b.min && Number(r.promptTokens) < b.max).length
    return { label: b.label, value: n, text: n + ' 次', color: '#6366f1' }
  })
  const byPurpose = new Map()
  for (const r of rows) {
    const key = r.purpose || 'normal'
    byPurpose.set(key, (byPurpose.get(key) || 0) + (Number(r.totalMs) || 0))
  }
  const totalPurpose = [...byPurpose.values()].reduce((a, b) => a + b, 0)
  const purposeBars = [...byPurpose.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({
    label: k, value: v, text: fmtSec(v) + ' · ' + (totalPurpose ? ((v / totalPurpose) * 100).toFixed(1) + '%' : '-'),
    color: k === 'compaction' ? '#dc2626' : (k === 'normal' ? '#2563eb' : '#0ea5e9'),
  }))
  const counts = { normal: 0, timeout: 0, cancel: 0, error: 0 }
  for (const r of rows) if (counts[r.status] != null) counts[r.status] += 1
  const avg = (key) => {
    const vals = rows.map((r) => r[key]).filter((v) => typeof v === 'number' && Number.isFinite(v))
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null
  }
  const summary = [
    ['请求数', String(rows.length)],
    ['正常 / 超时 / 取消 / 错误', counts.normal + ' / ' + counts.timeout + ' / ' + counts.cancel + ' / ' + counts.error],
    ['平均缓存命中率', fmtPct(cacheAvg)],
    ['平均 prefill', fmtSec(avg('prefillMs'))],
    ['平均 decode', fmtSec(avg('decodeMs'))],
  ].map(([k, v]) => '<div class="card"><div class="k">' + escHtml(k) + '</div><div class="v">' + escHtml(v) + '</div></div>').join('')
  const generated = meta.generatedAt || new Date().toISOString()
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"/>'
    + '<title>本地模型遥测报告</title><style>'
    + 'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f8fafc;color:#0f172a}'
    + 'main{max-width:980px;margin:0 auto;padding:24px}h1{font-size:22px;margin:0 0 6px}'
    + '.sub{color:#64748b;font-size:12px;margin-bottom:20px}'
    + '.cards{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:22px}'
    + '.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 14px;min-width:150px}'
    + '.card .k{font-size:11px;color:#64748b}.card .v{font-size:18px;font-weight:600;margin-top:4px}'
    + 'section{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;margin-bottom:16px}'
    + 'h2{font-size:15px;margin:0 0 10px}svg{width:100%;height:auto}.legend{font-size:12px;color:#374151;margin-bottom:6px}'
    + '.empty{color:#94a3b8;font-size:13px}footer{color:#94a3b8;font-size:11px;text-align:center;margin:24px 0}'
    + '</style></head><body><main><h1>本地模型遥测报告</h1>'
    + '<div class="sub">生成时间 ' + escHtml(localStamp(generated)) + ' · 数据条数 ' + rows.length
    + ' · 运行批次 ' + escHtml(String(meta.runs != null ? meta.runs : '-')) + ' · 不含 prompt 原文</div>'
    + '<div class="cards">' + summary + '</div>'
    + '<section><h2>1. prefill / decode 吞吐时序</h2>' + svgLineChart([prefillSeries, decodeSeries]) + '</section>'
    + '<section><h2>2. 缓存命中率</h2>' + svgLineChart([cacheSeries], { maxY: 100, unit: '%' })
    + '<div class="sub">平均命中率 ' + escHtml(fmtPct(cacheAvg)) + '</div></section>'
    + '<section><h2>3. prompt 规模分布</h2>' + svgBars(promptBars) + '</section>'
    + '<section><h2>4. 按用途分组的耗时占比</h2>' + svgBars(purposeBars) + '</section>'
    + '<footer>由 dsh-local-llm-controller 生成 · 仅含 token 计数与耗时，不含 prompt 内容</footer>'
    + '</main></body></html>'
}

/** Shard position of a GGUF name, or null for a single-file model.
 *  `...-00001-of-00002.gguf` is part 1 of 2. */
export function modelShardInfo(name) {
  const m = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(name || '')
  if (!m) return null
  const part = Number(m[1])
  const total = Number(m[2])
  return (part > 0 && total > 0) ? { part, total } : null
}

/** True only for files the picker may offer: a normal GGUF or the FIRST shard
 *  of a multi-part model. Part-2+ are continuations, never standalone models. */
export function isSelectableModelFile(name) {
  if (!/\.gguf$/i.test(name || '') || /mmproj/i.test(name || '')) return false
  const shard = modelShardInfo(name)
  return !shard || shard.part === 1
}

/** Enumerate the selectable model .gguf file names inside one model folder
 *  ([] on any failure). mmproj / vision-projector files are excluded: they
 *  are wired automatically in vision mode, never a selectable model. Multi-part
 *  models expose only their -00001-of-N shard; part-2+ must not be picked. */
function listModelFiles(dir) {
  if (!dir) return []
  try {
    return fs.readdirSync(dir).filter(isSelectableModelFile).sort()
  } catch (e) {
    return []
  }
}

/** The vision-projector (.mmproj) file name inside a folder, if any. */
function findMmproj(dir) {
  if (!dir) return null
  try {
    const names = fs.readdirSync(dir).filter((n) => /\.gguf$/i.test(n) && /mmproj/i.test(n)).sort()
    return names.length ? names[0] : null
  } catch (e) {
    return null
  }
}

/** Plain-JS stand-in for the typert-protocol `Remote` decorator: write the
 *  same versioned prototype descriptor the decorator's addInitializer/mark
 *  path produces (frozen { version: 1, methods: [{ method, invocation }] }).
 *  The Gateway's source-mode discovery reads it via remoteMethods(service). */
function markRemote(prototype, methods) {
  Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze(methods.map((method) => Object.freeze({
        method,
        invocation: Object.freeze({ kind: 'direct' }),
      }))),
    }),
  })
}

// ---------------------------------------------------------------------------
// Config schema — every field volatile (edits never restart the row)
// ---------------------------------------------------------------------------

const presetRowSchema = z.object({
  flag: z.string().default(''),
  value: z.string().default(''),
  // Card rows carry an explicit 开关/取值 mark. Without this field the schema
  // strips it and an empty-value switch row can be dropped on the next load.
  switch: z.any(),
})

const slotSchema = z.object({
  dir: z.string().default(''),
  file: z.string().default(''),
  alias: z.string().default(''),
  presets: z.dict(z.array(presetRowSchema)).default({}),
})

const loggingSchema = z.object({
  enabled: z.boolean().default(LOG_DEFAULTS.enabled),
  dir: z.string().default(LOG_DEFAULTS.dir),
  serverLog: z.boolean().default(LOG_DEFAULTS.serverLog),
  requestLog: z.boolean().default(LOG_DEFAULTS.requestLog),
  partMaxBytes: z.number().default(LOG_DEFAULTS.partMaxBytes),
  snapshotKeepDays: z.number().default(LOG_DEFAULTS.snapshotKeepDays),
  timeoutMs: z.number().default(LOG_DEFAULTS.timeoutMs),
  serverLogMaxBytes: z.number().default(LOG_DEFAULTS.serverLogMaxBytes),
  serverLogKeep: z.number().default(LOG_DEFAULTS.serverLogKeep),
  requestLogMaxBytes: z.number().default(LOG_DEFAULTS.requestLogMaxBytes),
  requestLogKeep: z.number().default(LOG_DEFAULTS.requestLogKeep),
  verbose: z.boolean().default(LOG_DEFAULTS.verbose),
  proxy: z.boolean().default(LOG_DEFAULTS.proxy),
  proxyPort: z.number().default(LOG_DEFAULTS.proxyPort),
  maxBodyBytes: z.number().default(LOG_DEFAULTS.maxBodyBytes),
})

const Config = z.object({
  llamaDir: z.string().default(DEF.llamaDir).volatile(),
  serverExe: z.string().default(DEF.serverExe).volatile(),
  port: z.number().default(DEF.port).volatile(),
  apiKey: z.string().default(DEF.apiKey).volatile(),
  settingsNs: z.string().default(DEF.settingsNs).volatile(),
  curlPath: z.string().default(DEF.curlPath).volatile(),
  startupTimeoutMs: z.number().default(DEF.startupTimeoutMs).volatile(),
  logging: loggingSchema.default({}).volatile(),
  slots: z.object({ a: slotSchema, b: slotSchema }).default({}).volatile(),
})

// ---------------------------------------------------------------------------
// LocalLlmService
// ---------------------------------------------------------------------------

var LocalLlmService = class LocalLlmService extends TypertRemoteService {
  static inject = ['subprocess', 'timer', 'settings']
  static Config = Config

  constructor(ctx, config) {
    // Registers the Cordis service AND binds the Typert Remote namespace
    // (bindTypertRemote uses this.name as the wire namespace).
    super(ctx, SERVICE_KEY)
    this.config = config

    // ---- runtime state (memory only; the card polls getState) ----
    this.CFG = this.resolveConfig()
    this.slot = 'a'
    this.status = 'stopped' // stopped | starting | ready | stopping | error
    this.mode = 'text'
    this.preset = 'fast'
    this.proc = null
    this.pollHandle = null
    this.starting = false
    this.lastError = null
    this.argWarnings = null // flags dropped from the last built argv (empty value, not marked 开关)
    this.logTail = ''
    // Legacy card tail: only populated for a start failure so the card's
    // pre-existing "last 2000 chars" display keeps working. The verbose
    // stream goes to the log file, never into this buffer.
    this.legacyStdout = ''
    this.legacyStderr = ''
    this.serverOutputAt = 0 // last stdout/stderr chunk (startup progress proxy)
    this.serverOutputBytes = 0
    this.curlPath = null
    this.serverPid = null

    // ---- observability (does not affect inference) ----
    this.proxy = null // telemetry proxy http.Server
    this.proxyPort = null // ephemeral/configured port the provider points at
    this.run = null // one llama-server start: runId + server/jsonl/human logs + snapshot
    this.requestSeq = 0 // per-run request id suffix

    // Tag every pi-ai request with its purpose/session so the telemetry proxy
    // can label compaction vs normal without inspecting the prompt body.
    try {
      ctx.effect(() => {
        const off = ctx.on('llm-pi-ai/request-headers', (request, headers) => {
          try {
            const purpose = (request && request.purpose) ? String(request.purpose) : 'normal'
            headers.set('x-dsh-purpose', purpose)
            if (request && request.sessionId) headers.set('x-dsh-session', String(request.sessionId))
          } catch (e) { /* headers may be immutable on a future adapter */ }
          return headers
        })
        return () => { if (typeof off === 'function') off() }
      })
    } catch (e) { /* event API unavailable: proxy falls back to body detection */ }

    // ---- lifecycle ----
    ctx.effect(() => () => {
      this.stopPolling()
      this._closeLogs()
      this._stopProxy()
      if (this.proc) { try { this.proc.terminate() } catch (e) { /* noop */ } }
    })
  }

  // ---- Remote methods -----------------------------------------------------

  /** Full card snapshot: launch state + the effective config (with the
   *  folder enumeration the config zone renders). All JSON-safe. */
  getState() {
    // Known limitation (deferred): this publishes this.CFG as-is. A hand edit
    // to local-llm.config.json is only re-read by saveConfig / addProviders /
    // startSlot, so the card can show the previous snapshot until one of them
    // runs. Resolve-on-read here is intentionally out of scope for this change.
    return {
      status: this.status,
      slot: this.slot,
      mode: this.mode,
      preset: this.preset,
      // The DSH subprocess handle keeps the child's identity provider-private
      // (SubprocessHandle no longer carries a pid field), so the server's PID
      // is resolved out-of-band by resolveServerPid() — not from the handle.
      pid: this.proc ? (this.serverPid ?? null) : null,
      lastError: this.lastError,
      // desktop hosts have no visible console for the [local-llm] note log,
      // so the dropped-row warning travels in the snapshot and the card
      // renders it as a notice
      argWarnings: this.argWarnings,
      logTail: this.logTail.slice(-2000),
      config: this.CFG,
    }
  }

  /** Launch one slot with the selected mode/preset. Returns quickly; the
   *  card follows the transition through getState polling. */
  start(slot, mode, preset) {
    const m = slot === 'b' ? 'b' : 'a'
    const mo = mode === 'vision' ? 'vision' : 'text'
    const p = preset === 'long' ? 'long' : 'fast'
    this.startSlot(m, mo, p)
    return null
  }

  stop() {
    if (this.status === 'stopped' || this.status === 'stopping') return null
    this.status = 'stopping'
    this.starting = false
    this.stopPolling()
    this._stopProxy()
    const h = this.proc
    this.proc = null
    this.serverPid = null
    if (!h) {
      this.status = 'stopped'
      this._closeLogs()
      return null
    }
    try { h.terminate() } catch (e) { /* noop */ }
    Promise.race([
      h.done.then(() => { this.status = 'stopped' }),
      this.ctx.timer.timeout(10000).then(() => {
        if (this.status !== 'stopping') return
        this.status = 'stopped'
        this._closeLogs()
        // The child survived the 10 s grace: tell the user the port may still
        // be held instead of silently presenting a clean stopped state.
        this.probeHealth().then((busy) => {
          if (busy && this.status === 'stopped' && !this.proc) {
            this.lastError = '停止超时：端口 ' + this.CFG.port + ' 仍被占用'
            this.note(this.lastError)
          }
        }).catch(() => {})
      }),
    ]).catch(() => { /* noop */ })
    return null
  }

  /** Card「保存配置」: persist the draft to ~/.dsh/local-llm.config.json
   *  (the file layer wins over the loader config, as before) and re-resolve
   *  the effective config so folder enumeration / derived alias follow. */
  saveConfig(config) {
    const src = (config && typeof config === 'object' && !Array.isArray(config)) ? config : {}
    const patch = Object.assign({}, src)
    // An empty/invalid port must not overwrite the file's value; resolveConfig
    // still falls back to DEF.port when the file itself has nothing usable.
    if (Object.prototype.hasOwnProperty.call(patch, 'port')) {
      const p = patch.port
      if (!(Number.isInteger(p) && p > 0 && p <= 65535)) delete patch.port
    }
    const existing = readFileConfig() || {}
    const cfg = mergeConfig(existing, patch)
    try {
      fs.writeFileSync(configFilePath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    } catch (e) {
      throw new Error('保存配置失败: ' + ((e && e.message) || String(e)))
    }
    this.CFG = this.resolveConfig()
    console.log('[local-llm] config saved to ' + configFilePath())
    return { ok: true, config: this.CFG }
  }

  /** Card directory box (debounced): enumerate one folder's GGUF files and
   *  its vision projector without saving anything. */
  listSlotFiles(dir) {
    return {
      files: listModelFiles(dir),
      mmproj: findMmproj(dir),
    }
  }

  /** Card「添加到模型列表」: write the SHARED provider `dsh-local` into
   *  llm-pi-ai from the CURRENT effective config — port, key, and one model
   *  entry per slot whose GGUF was chosen (id = the slot's derived alias;
   *  contextWindow from that slot's text:fast `-c`, maxTokens = half of it). A whole-dict mutate
   *  (full replace) so legacy `dsh-local-*` providers are dropped.
   *
   *  The provider always carries an `authorization` header: pi-ai's
   *  OpenAI-completions client refuses any request without an API key or an
   *  Authorization header, even when the server itself accepts unauthenticated
   *  requests (getClientApiKey in @earendil-works/pi-ai). With no card key a
   *  harmless placeholder is used; llama-server ignores it unless it was
   *  started with a matching --api-key. */
  async addProviders() {
    // Re-read the file layer first: a hand edit after the last start/save must
    // be honoured without restarting, matching startSlot's launch-time re-read.
    this.CFG = this.resolveConfig()
    const desc = this.ctx.settings.describe().find((d) => d.ns === this.CFG.settingsNs)
    if (!desc) throw new Error('add-providers: namespace ' + this.CFG.settingsNs + ' not registered')
    const current = (desc.value && typeof desc.value === 'object'
      && desc.value.providers && typeof desc.value.providers === 'object'
      && !Array.isArray(desc.value.providers)) ? desc.value.providers : {}
    const providers = Object.assign({}, current)
    const seen = new Set()
    const models = []
    for (const key of ['a', 'b']) {
      const sl = this.CFG.slots[key]
      if (!sl || !sl.file || !sl.alias || seen.has(sl.alias)) continue
      seen.add(sl.alias)
      const rows = sl.presets['text:fast']
      const ctxValue = argValue(rows, '-c')
      models.push({
        id: sl.alias,
        name: sl.alias,
        contextWindow: ctxValue ? Number(ctxValue) : 32768,
        // Output cap: a quarter of the group's `-c` (c/4) — must leave room
        // for the compaction engine's reserved budget (c/2 would crush the
        // 70% threshold); preset switches re-sync it.
        maxTokens: maxTokensFor(rows) ?? 16384,
        // Four thinking levels (see REASONING_EFFORTS for the template rule).
        reasoningEfforts: { ...REASONING_EFFORTS },
      })
    }
    if (!models.length) {
      throw new Error('add-providers: no slot has a chosen model file yet; nothing written')
    }
    providers[PROVIDER_KEY] = {
      displayName: PROVIDER_NAME,
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:' + this._providerBasePort() + '/v1',
      headers: { authorization: 'Bearer ' + (this.CFG.apiKey || 'dsh-local-llm') },
      defaultInput: ['text', 'image'],
      reasoning: 'high',
      // Raise the DSH request-image budget well above the default
      // 2048×2048 / 1MiB so realistic screenshots pass through
      // UNtranscoded (PNG/JPEG arrive directly at llama-server, whose
      // STB decoder cannot read the WebP that DSH's cheap re-encode
      // would produce). Images above 16MiB / 4096² still get resized,
      // which is acceptable headroom for local serving.
      requestImagePixelBudget: 16777216, // 4096×4096
      requestImageMaxBytes: 16777216, // 16 MiB
      models,
    }
    // Drop legacy per-model providers (pre-single-provider `dsh-local-*`
    // keys) so the models page never keeps orphan entries from old designs.
    const stale = Object.keys(providers).filter((k) => k !== PROVIDER_KEY && k.indexOf('dsh-local-') === 0)
    for (const k of stale) delete providers[k]
    await this.ctx.settings.mutate(this.CFG.settingsNs, [{ op: 'set', path: ['providers'], value: providers }], desc.revision)
    console.log('[local-llm] add-providers: wrote ' + PROVIDER_KEY + ' (' + models.length + ' model(s)) into ' + this.CFG.settingsNs + (stale.length ? '; removed stale ' + stale.join(', ') : '') + ' (models page updates live)')
    // Fast seeds above would clobber the per-ready sync's running-group values
    // (a long-context slot that starts before this click gets reverted to the
    // fast `-c`). Re-apply the running slot's group immediately so the entries
    // match what is actually serving.
    if (this.status === 'ready') this.syncProviderConfig()
    return { ok: true, models: models.length, removed: stale }
  }

  /** Build a self-contained HTML report from the retained request records.
   *  Writes under <logging.dir>/reports/ and never opens a browser. */
  generateReport() {
    const L = this.CFG && this.CFG.logging
    if (!L || !L.enabled) throw new Error('日志未启用，无法生成报告')
    const dir = L.dir
    let names = []
    try { names = fs.readdirSync(dir) } catch (e) {
      throw new Error('日志目录不可读: ' + ((e && e.message) || String(e)))
    }
    const files = names.filter((name) => /^requests-\d{8}-\d{6}(?:-\d+)?\.jsonl(?:\.part\d+)?$/.test(name)).sort()
    const records = []
    for (const name of files) {
      let text = ''
      try { text = fs.readFileSync(path.join(dir, name), 'utf8') } catch (e) { continue }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const rec = JSON.parse(line)
          if (rec && rec.kind === 'request') records.push(rec)
        } catch (e) { /* skip torn line */ }
      }
    }
    if (!records.length) throw new Error('暂无可生成报告的请求记录')
    const html = buildReportHtml(records, {
      generatedAt: new Date().toISOString(),
      runs: new Set(records.map((r) => String(r.requestId || '').split('-').slice(0, 2).join('-'))).size,
    })
    const reportsDir = path.join(dir, 'reports')
    try { fs.mkdirSync(reportsDir, { recursive: true }) } catch (e) {
      throw new Error('报告目录不可写: ' + ((e && e.message) || String(e)))
    }
    const file = path.join(reportsDir, 'report-' + formatRunId() + '.html')
    fs.writeFileSync(file, html, 'utf8')
    return { ok: true, path: file, requests: records.length, runs: files.length }
  }

  // ---- internals ----------------------------------------------------------

  note(tag, e) {
    // single-arg calls (informational notes) must not grow a ": undefined" tail
    const msg = e === undefined ? tag : tag + ': ' + ((e && e.message) || String(e))
    console.log('[local-llm] ' + msg)
  }

  /** Effective config: loader row config (schema-resolved, all volatile)
   *  overridden by the card's config file. */
  resolveConfig() {
    const src = (this.config && typeof this.config === 'object') ? this.config : {}
    const rowCfg = {}
    for (const key of ['llamaDir', 'serverExe', 'port', 'apiKey', 'settingsNs', 'curlPath', 'startupTimeoutMs', 'slots', 'logging']) {
      rowCfg[key] = unwrapVolatile(src[key])
    }
    const fileCfg = readFileConfig() || {}
    const u = Object.assign({}, rowCfg, fileCfg) // file config wins
    const llamaDir = u.llamaDir || DEF.llamaDir
    const resolvePath = (s) => s.replace(/\{llamaDir\}/g, llamaDir)
    const slots = {}
    for (const key of ['a', 'b']) {
      const o = (u.slots && u.slots[key] && typeof u.slots[key] === 'object') ? u.slots[key] : {}
      const dir = o.dir ? resolvePath(o.dir) : ''
      const file = typeof o.file === 'string' ? o.file : ''
      const storedAlias = (typeof o.alias === 'string' && o.alias)
        ? o.alias.replace(/-\d{5}-of-\d{5}$/i, '') : ''
      const alias = storedAlias || (file ? deriveModelNames(file).alias : '')
      slots[key] = {
        dir,
        file,
        files: listModelFiles(dir),
        mmproj: findMmproj(dir),
        alias,
        presets: normalizePresets(o.presets),
      }
    }
    return {
      llamaDir,
      serverExe: u.serverExe || DEF.serverExe,
      port: Number.isInteger(u.port) ? u.port : DEF.port,
      apiKey: typeof u.apiKey === 'string' ? u.apiKey : DEF.apiKey,
      settingsNs: u.settingsNs || DEF.settingsNs,
      curlPath: typeof u.curlPath === 'string' && u.curlPath ? u.curlPath : null,
      startupTimeoutMs: Number.isFinite(Number(u.startupTimeoutMs))
        ? Math.max(10000, Math.floor(Number(u.startupTimeoutMs))) : DEF.startupTimeoutMs,
      logging: normalizeLogging(u.logging, llamaDir),
      slots,
    }
  }

  /**
   * Resolve the GGUF files inside one slot's model folder: the vision
   * projector is the file whose name contains "mmproj"; the model is the
   * user-chosen file (config `slots.<key>.file`, a filename inside the folder)
   * when it exists in the folder, otherwise the first non-mmproj .gguf.
   * Throws on failure.
   */
  resolveModelFiles(key) {
    const dir = this.CFG.slots[key].dir
    if (!dir) throw new Error('未配置模型文件夹（slot ' + key + ' .dir）')
    let names
    try {
      names = fs.readdirSync(dir)
    } catch (e) {
      throw new Error('模型文件夹不存在: ' + dir)
    }
    const ggufs = names.filter((n) => /\.gguf$/i.test(n)).sort()
    if (!ggufs.length) throw new Error('模型文件夹中没有 .gguf 文件: ' + dir)
    const mmproj = ggufs.find((n) => /mmproj/i.test(n))
    const chosen = this.CFG.slots[key].file
    if (!chosen) {
      throw new Error('未选择模型文件（slot ' + key + '）：请在卡片选择 GGUF 并保存')
    }
    if (/mmproj/i.test(chosen)) {
      throw new Error('已选择的是视觉投影文件（mmproj），请选择模型 GGUF: ' + chosen)
    }
    const shard = modelShardInfo(chosen)
    if (shard && shard.part !== 1) {
      throw new Error('已选择的是多分片文件 part-' + shard.part + '，请改选 -00001-of-N 首片: ' + chosen)
    }
    if (ggufs.indexOf(chosen) < 0) {
      throw new Error('已选择的模型文件不存在: ' + chosen + '（文件夹: ' + dir + '；请重新选择）')
    }
    // Deliberately no silent fallback to the folder's first GGUF: starting a
    // different model than the one shown in the card is worse than an error.
    return {
      file: dir + '/' + chosen,
      mmproj: mmproj ? dir + '/' + mmproj : null,
    }
  }

  buildArgv(slotKey, mo, p) {
    const sl = this.CFG.slots[slotKey]
    if (!sl) return null
    const rows = sl.presets[mo + ':' + p]
    if (!rows) return null
    const files = this.resolveModelFiles(slotKey)
    const argv = [this.CFG.llamaDir + '/' + this.CFG.serverExe, '-m', files.file]
    // vision mode auto-wires the folder's mmproj, if present
    if (mo === 'vision' && files.mmproj) argv.push('--mmproj', files.mmproj, '--image-min-tokens', '1024')
    argv.push('-a', sl.alias || ('slot-' + slotKey), '--port', String(this.CFG.port), '--host', '127.0.0.1')
    if (this.CFG.apiKey) argv.push('--api-key', this.CFG.apiKey)
    // empty-valued rows are dropped here (see buildPresetArgv) so a blank value
    // in the card never turns into a bare flag that eats the next argument —
    // but the drop is NEVER silent: each skipped flag is logged at spawn time
    // so a mis-typed/mis-marked parameter costs one glance, not one A/B session
    const dropped = []
    argv.push(...buildPresetArgv(rows, (flag) => dropped.push(flag)))
    if (dropped.length) {
      this.note('ignored ' + dropped.length + ' empty-value arg row(s) (not marked 开关): '
        + dropped.join(' ') + ' — fill a value or toggle 开关 in the card')
    }
    return { argv, dropped }
  }

  readLogTail() {
    // Card behavior restored to the pre-logging implementation: the snapshot
    // carries a tail only after a start failure (see fail()). The raw stdio
    // pipes feed the rotating file log; they are not surfaced in the UI.
    if (!this.proc) return ''
    return (this.legacyStderr || '') + (this.legacyStdout || '')
  }

  stopPolling() {
    if (this.pollHandle) { try { this.pollHandle() } catch (e) { /* noop */ } this.pollHandle = null }
  }

  fail(reason) {
    this.status = 'error'
    this.lastError = reason
    // Snapshot the failure tail before the handle is dropped, then release the
    // whole launch: proxy, per-run logs and the child handle. Without this a
    // failed start leaves `this.proc` set and blocks the next start.
    this.logTail = this.readLogTail()
    this.stopPolling()
    const h = this.proc
    this.proc = null
    this.serverPid = null
    this.starting = false
    this._stopProxy()
    this._closeLogs()
    if (h) { try { h.terminate() } catch (e) { /* noop */ } }
  }

  async resolveCurl() {
    if (this.curlPath) return this.curlPath
    if (this.CFG.curlPath) { this.curlPath = this.CFG.curlPath; return this.curlPath }
    try {
      this.curlPath = await this.ctx.subprocess.resolveExecutable('curl')
    } catch (e) {
      this.curlPath = process.platform === 'win32' ? 'C:/Windows/System32/curl.exe' : 'curl'
    }
    return this.curlPath
  }

  probeHealth() {
    return this.resolveCurl().then((curl) => new Promise((resolve) => {
      let h
      const argv = [curl, '-s', '-m', '3']
      if (this.CFG.apiKey) argv.push('-H', 'Authorization: Bearer ' + this.CFG.apiKey)
      argv.push('http://127.0.0.1:' + this.CFG.port + '/health')
      try {
        h = this.ctx.subprocess.spawn({
          argv,
          cwd: this.CFG.llamaDir,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
          graceMs: 5000,
        })
      } catch (e) {
        resolve(false)
        return
      }
      h.done.then(() => {
        const out = (h.collected.stdout ? h.collected.stdout.readFrom(0).text : '') || ''
        resolve(out.indexOf('"ok"') >= 0)
      }, () => resolve(false))
    }), () => false)
  }

  /** Capture one helper process's stdout text (rejects on spawn failure). */
  runCapture(argv) {
    return new Promise((resolve, reject) => {
      let h
      try {
        h = this.ctx.subprocess.spawn({
          argv,
          cwd: this.CFG.llamaDir,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
          graceMs: 5000,
        })
      } catch (e) {
        reject(e)
        return
      }
      h.done.then(
        () => resolve((h.collected.stdout ? h.collected.stdout.readFrom(0).text : '') || ''),
        reject
      )
    })
  }

  /**
   * Resolve the llama-server PID by asking the OS which process LISTENs on
   * the configured port. The upgraded DSH subprocess handle keeps the child's
   * identity provider-private (SubprocessHandle no longer exposes a pid
   * field, and SubprocessOutcome carries only exit facts), so the port —
   * which the start path just verified free — is the reliable marker: the
   * listener on it IS the server we spawned. Returns null when the OS query
   * is unavailable; the card then simply omits the PID.
   */
  async resolveServerPid() {
    try {
      if (process.platform === 'win32') {
        // Locale-independent primary: PowerShell TCP-table query.
        try {
          const ps = await this.ctx.subprocess.resolveExecutable('powershell')
          const out = await this.runCapture([ps, '-NoProfile', '-NonInteractive', '-Command',
            '(Get-NetTCPConnection -LocalPort ' + this.CFG.port + ' -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess'])
          const n = parseInt(String(out).trim(), 10)
          if (Number.isInteger(n) && n > 0) return n
        } catch (e) { /* fall through to netstat */ }
        // Fallback: netstat -ano (its LISTENING state word is English on the
        // vast majority of locales; PowerShell above covers the rest).
        const netstat = await this.ctx.subprocess.resolveExecutable('netstat')
        const out = await this.runCapture([netstat, '-ano', '-p', 'tcp'])
        const m = new RegExp(':' + this.CFG.port + '\\s+\\S+\\s+LISTENING\\s+(\\d+)').exec(String(out))
        if (m) {
          const n = parseInt(m[1], 10)
          if (Number.isInteger(n) && n > 0) return n
        }
      } else {
        try {
          const lsof = await this.ctx.subprocess.resolveExecutable('lsof')
          const out = await this.runCapture([lsof, '-t', '-i', 'TCP:' + this.CFG.port, '-s', 'TCP:LISTEN'])
          const n = parseInt(String(out).trim().split(/\s+/)[0], 10)
          if (Number.isInteger(n) && n > 0) return n
        } catch (e) { /* no lsof: PID stays null */ }
      }
    } catch (e) {
      this.note('pid resolve failed', e)
    }
    return null
  }

  /**
   * Sync the shared DSH provider (llm-pi-ai.providers.dsh-local) with the
   *  CURRENT effective config: baseURL port, authorization header (API key),
   *  and — when the running slot's model entry exists — its contextWindow and
   *  maxTokens (a quarter of the group's `-c`) from the active parameter group.
   *  Runs on every ready transition; changing the card's port/key just needs
   *  a stop+start,
   *  and switching fast/long-context presets updates the model entry the same
   *  way (no DSH restart). Never creates the provider:
   * registration is the card's「添加到模型列表」button only. Model id/name are
   * left alone — the match key is the running slot's derived alias, so a
   * rename on the models page survives the sync.
   */
  syncProviderConfig() {
    const sl = this.CFG.slots[this.slot]
    const rows = sl && sl.presets[this.mode + ':' + this.preset]
    if (!sl || !rows) return
    const ctxValue = argValue(rows, '-c')
    const write = async () => {
      const desc = this.ctx.settings.describe().find((d) => d.ns === this.CFG.settingsNs)
      if (!desc) { this.note('provider sync: namespace ' + this.CFG.settingsNs + ' not registered'); return }
      const current = (desc.value && typeof desc.value === 'object'
        && desc.value.providers && typeof desc.value.providers === 'object'
        && !Array.isArray(desc.value.providers)) ? desc.value.providers : {}
      const providers = Object.assign({}, current)
      const provider = providers[PROVIDER_KEY]
      if (!provider || typeof provider !== 'object') { this.note('provider sync: missing provider ' + PROVIDER_KEY + ' (press「添加到模型列表」)'); return }
      const changes = []
      const newBase = 'http://127.0.0.1:' + this._providerBasePort() + '/v1'
      if (provider.baseURL !== newBase) { provider.baseURL = newBase; changes.push('baseURL=' + newBase) }
      const expectedAuth = 'Bearer ' + (this.CFG.apiKey || 'dsh-local-llm')
      const curHeaders = (provider.headers && typeof provider.headers === 'object') ? provider.headers : {}
      if (curHeaders.authorization !== expectedAuth) {
        provider.headers = Object.assign({}, curHeaders, { authorization: expectedAuth })
        changes.push('authorization header ' + expectedAuth)
      }
      if (sl.alias) {
        const models = provider.models
        if (Array.isArray(models)) {
          const entry = models.find((m) => m && m.id === sl.alias)
          if (entry) {
            if (ctxValue && entry.contextWindow !== Number(ctxValue)) { entry.contextWindow = Number(ctxValue); changes.push('contextWindow=' + ctxValue) }
            const mt = maxTokensFor(rows)
            if (mt != null && entry.maxTokens !== mt) { entry.maxTokens = mt; changes.push('maxTokens=' + mt) }
          } else {
            this.note('provider sync: ' + PROVIDER_KEY + ' has no model id "' + sl.alias + '" — press「添加到模型列表」after changing the slot model file')
          }
        } else {
          this.note('provider sync: ' + PROVIDER_KEY + ' models shape unexpected; skipped')
        }
      }
      if (!changes.length) return
      await this.ctx.settings.mutate(this.CFG.settingsNs, [{ op: 'set', path: ['providers'], value: providers }], desc.revision)
      console.log('[local-llm] provider synced (' + PROVIDER_KEY + '): ' + changes.join(', '))
    }
    write().catch((e) => this.note('provider sync failed', e))
  }

  // ---- observability internals -------------------------------------------

  _uniqueRunId(dir) {
    const base = formatRunId()
    let id = base
    let n = 2
    const taken = (x) => {
      try {
        return fs.readdirSync(dir).some((name) => name.startsWith('llama-server-' + x)
          || name.startsWith('requests-' + x) || name.startsWith('snapshot-' + x))
      } catch (e) { return false }
    }
    while (taken(id)) { id = base + '-' + n; n += 1 }
    return id
  }

  _openLogs() {
    const L = this.CFG.logging
    this._closeLogs()
    this.run = null
    if (!L || !L.enabled) return
    try { fs.mkdirSync(L.dir, { recursive: true }) } catch (e) {
      this.note('log dir unavailable', e)
      return
    }
    const runId = this._uniqueRunId(L.dir)
    cleanupOldRuns(L.dir, runId, 2)
    cleanupOldSnapshots(L.dir, L.snapshotKeepDays)
    const run = {
      runId,
      dir: L.dir,
      startedAt: new Date().toISOString(),
      server: null,
      jsonl: null,
      human: null,
      snapshot: path.join(L.dir, 'snapshot-' + runId + '.json'),
    }
    try {
      if (L.serverLog) run.server = new SplitLog(L.dir, 'llama-server-' + runId + '.log', L.partMaxBytes, { prefixTimestamp: true })
    } catch (e) { this.note('server log disabled', e) }
    try {
      if (L.requestLog) {
        run.jsonl = new SplitLog(L.dir, 'requests-' + runId + '.jsonl', L.partMaxBytes)
        run.human = new SplitLog(L.dir, 'requests-' + runId + '.txt', L.partMaxBytes)
      }
    } catch (e) { this.note('request log disabled', e) }
    this.run = run
    this.requestSeq = 0
    this._writeSnapshot({ event: 'start' })
  }

  _closeLogs() {
    if (this.run) this._writeSnapshot({ event: 'close', status: this.status })
    if (this.run) {
      if (this.run.server) { try { this.run.server.close() } catch (e) { /* noop */ } }
      if (this.run.jsonl) { try { this.run.jsonl.close() } catch (e) { /* noop */ } }
      if (this.run.human) { try { this.run.human.close() } catch (e) { /* noop */ } }
    }
    this.run = null
  }

  /** Close the set captured at spawn time. A fast restart can replace
   *  this.run before the 500 ms flush timer fires, so never close the
   *  "current" logs from a stale process callback. */
  _closeLogPair(pair) {
    if (!pair) return
    if (pair.server) { try { pair.server.close() } catch (e) { /* noop */ } }
    if (pair.jsonl) { try { pair.jsonl.close() } catch (e) { /* noop */ } }
    if (pair.human) { try { pair.human.close() } catch (e) { /* noop */ } }
  }

  _onServerChunk(buf, stream) {
    const text = buf.toString('utf8')
    this.serverOutputAt = Date.now()
    this.serverOutputBytes += buf.length
    // Keep the legacy 64 KiB ring semantics per stream for the failure-only
    // card tail; this buffer never drives the running-state UI.
    const key = stream === 'stderr' ? 'legacyStderr' : 'legacyStdout'
    this[key] = (this[key] + text).slice(-65536)
    if (this.run && this.run.server) {
      try { this.run.server.write(text) } catch (e) { /* noop */ }
    }
  }

  _writeRequest(rec) {
    if (!rec) return
    if (rec.kind === 'request') {
      try { if (this.run && this.run.jsonl) this.run.jsonl.write(JSON.stringify(rec) + '\n') } catch (e) { /* noop */ }
      try { if (this.run && this.run.human) this.run.human.write(humanRequestLine(rec) + '\n') } catch (e) { /* noop */ }
      const bits = []
      if (rec.requestId) bits.push(rec.requestId)
      if (rec.purpose) bits.push(rec.purpose)
      if (rec.promptTokens != null) bits.push('prompt=' + rec.promptTokens)
      if (rec.cachedTokens != null) bits.push('cache=' + rec.cachedTokens)
      if (rec.prefillMs != null) bits.push('prefill=' + (rec.prefillMs / 1000).toFixed(1) + 's')
      if (rec.decodeMs != null) bits.push('decode=' + (rec.decodeMs / 1000).toFixed(1) + 's')
      if (rec.status && rec.status !== 'normal') bits.push('status=' + rec.status)
      if (rec.error) bits.push('error=' + rec.error)
      console.log('[local-llm] request ' + bits.join(' '))
      return
    }
    // server-perf records share the request id so both lines pair exactly.
    try { if (this.run && this.run.jsonl) this.run.jsonl.write(JSON.stringify(rec) + '\n') } catch (e) { /* noop */ }
  }

  _writeServerPerf(requestId, usage) {
    if (!requestId || !usage) return
    const has = usage.serverPromptMs != null || usage.serverDecodeMs != null
      || usage.promptN != null || usage.cacheN != null
    if (!has) return
    this._writeRequest({
      ts: new Date().toISOString(),
      kind: 'server-perf',
      source: 'response',
      requestId,
      available: true,
      promptMs: usage.serverPromptMs == null ? null : usage.serverPromptMs,
      promptTps: usage.promptTps == null ? null : usage.promptTps,
      promptN: usage.promptN == null ? null : usage.promptN,
      cacheN: usage.cacheN == null ? (usage.cachedTokens == null ? null : usage.cachedTokens) : usage.cacheN,
      decodeMs: usage.serverDecodeMs == null ? null : usage.serverDecodeMs,
      decodeTps: usage.decodeTps == null ? null : usage.decodeTps,
      predictedN: usage.predictedN == null ? (usage.completionTokens == null ? null : usage.completionTokens) : usage.predictedN,
      draftN: usage.draftN == null ? null : usage.draftN,
      draftAccepted: usage.draftAccepted == null ? null : usage.draftAccepted,
      timings: usage.timings || null,
    })
  }

  _writeSnapshot(extra) {
    const run = this.run
    if (!run) return
    const L = this.CFG.logging || {}
    const payload = Object.assign({
      runId: run.runId,
      startedAt: run.startedAt,
      updatedAt: new Date().toISOString(),
      slot: this.slot,
      mode: this.mode,
      preset: this.preset,
      port: this.CFG.port,
      proxyPort: this.proxyPort,
      llamaDir: this.CFG.llamaDir,
      serverExe: this.CFG.serverExe,
      logging: {
        serverLog: L.serverLog !== false,
        requestLog: L.requestLog !== false,
        partMaxBytes: L.partMaxBytes,
        proxy: L.proxy !== false,
        timeoutMs: L.timeoutMs,
      },
    }, extra || {})
    try { fs.writeFileSync(run.snapshot, JSON.stringify(payload, null, 1) + '\n', 'utf8') } catch (e) { /* noop */ }
  }

  _providerBasePort() {
    const L = this.CFG && this.CFG.logging
    return (L && L.proxy && this.proxyPort) ? this.proxyPort : this.CFG.port
  }

  /** Transparent loopback proxy used only for telemetry. It forwards the exact
   *  bytes/stream to llama-server and records start/first-token/end + usage.
   *  If it cannot bind, the provider keeps pointing at llama-server directly. */
  _startProxy() {
    const L = this.CFG.logging
    if (!L || !L.enabled || !L.proxy) return Promise.resolve(null)
    if (this.proxy) return Promise.resolve(this.proxyPort)
    return new Promise((resolve) => {
      let settled = false
      const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
      let server
      try {
        server = http.createServer((req, res) => this._handleProxy(req, res))
      } catch (e) {
        this.note('telemetry proxy unavailable', e)
        return finish(null)
      }
      const start = (s, port) => {
        s.on('error', (e) => {
          if (settled) { this.note('telemetry proxy error', e); return }
          this.note('telemetry proxy listen failed', e)
          try { s.close() } catch (x) { /* noop */ }
          if (L.proxyPort && s === server) {
            const retry = http.createServer((req2, res2) => this._handleProxy(req2, res2))
            retry.on('error', (e2) => { this.note('telemetry proxy retry failed', e2); finish(null) })
            retry.listen(0, '127.0.0.1', () => {
              this.proxy = retry
              this.proxyPort = retry.address().port
              this.note('telemetry proxy listening on 127.0.0.1:' + this.proxyPort + ' -> 127.0.0.1:' + this.CFG.port)
              finish(this.proxyPort)
            })
          } else {
            finish(null)
          }
        })
        s.listen(port, '127.0.0.1', () => {
          this.proxy = s
          this.proxyPort = s.address().port
          this.note('telemetry proxy listening on 127.0.0.1:' + this.proxyPort + ' -> 127.0.0.1:' + this.CFG.port)
          finish(this.proxyPort)
        })
      }
      start(server, L.proxyPort || 0)
    })
  }

  _stopProxy() {
    const s = this.proxy
    this.proxy = null
    this.proxyPort = null
    if (!s) return
    try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections() } catch (e) { /* noop */ }
    try { s.close() } catch (e) { /* noop */ }
  }

  _handleProxy(req, res) {
    const t0 = Date.now()
    const startedAt = new Date(t0).toISOString()
    const L = this.CFG.logging || {}
    const maxBody = L.maxBodyBytes
    const timeoutMs = Math.max(1000, Number(L.timeoutMs) || LOG_DEFAULTS.timeoutMs)
    const requestId = (this.run ? this.run.runId : 'norun') + '-'
      + String(++this.requestSeq).padStart(6, '0')
    const headerPurpose = typeof req.headers['x-dsh-purpose'] === 'string' ? req.headers['x-dsh-purpose'] : ''
    let purpose = headerPurpose || 'normal'
    const session = typeof req.headers['x-dsh-session'] === 'string' ? req.headers['x-dsh-session'] : null
    const slotCfg = (this.CFG.slots && this.CFG.slots[this.slot]) ? this.CFG.slots[this.slot] : null
    const expectedModel = slotCfg ? (slotCfg.alias || '') : ''
    let model = null
    let modelMismatch = false
    let requestStream = false
    let clientAborted = false
    let finalized = false
    let perfWritten = false
    let up = null
    let upstreamTimer = null
    let firstTokenAt = null
    let lastDataAt = null
    let headersAt = null
    let usage = null
    let httpStatus = 0
    let errMsg = null
    let bodyBytes = 0
    const chunks = []
    let size = 0

    const writePerf = (allowEmpty = false) => {
      if (perfWritten) return
      const has = usage && (usage.serverPromptMs != null || usage.serverDecodeMs != null
        || usage.promptN != null || usage.cacheN != null)
      if (has) {
        perfWritten = true
        this._writeServerPerf(requestId, usage)
        return
      }
      if (!allowEmpty) return
      perfWritten = true
      this._writeRequest({
        ts: new Date().toISOString(),
        kind: 'server-perf',
        source: 'proxy',
        requestId,
        available: false,
        reason: finalized ? 'no_timings' : 'aborted',
        timings: null,
      })
    }

    const finish = (opts = {}) => {
      if (finalized) return
      finalized = true
      const tEnd = Date.now()
      const u = usage || {}
      const aborted = opts.aborted === true
      const status = opts.status || requestStatus({
        aborted,
        timedOut: opts.timedOut === true,
        error: opts.error,
        httpStatus: opts.httpStatus != null ? opts.httpStatus : httpStatus,
      })
      const prefillMs = u.serverPromptMs != null ? u.serverPromptMs : (firstTokenAt ? firstTokenAt - t0 : null)
      const decodeMs = u.serverDecodeMs != null ? u.serverDecodeMs : (firstTokenAt ? tEnd - firstTokenAt : null)
      const ttfbMs = firstTokenAt ? firstTokenAt - t0 : (headersAt ? headersAt - t0 : null)
      const queueMs = (requestStream && ttfbMs != null && u.serverPromptMs != null)
        ? Math.max(0, ttfbMs - u.serverPromptMs)
        : null
      const promptN = u.promptN != null ? u.promptN : null
      const cachedTokens = u.cachedTokens != null ? u.cachedTokens : (u.cacheN != null ? u.cacheN : null)
      const promptTokens = u.promptTokens != null
        ? u.promptTokens
        : (promptN != null && cachedTokens != null ? promptN + cachedTokens : null)
      const completionTokens = u.completionTokens != null
        ? u.completionTokens
        : (u.predictedN != null ? u.predictedN : null)
      const prefillTps = u.promptTps != null
        ? u.promptTps
        : (u.promptN != null && u.serverPromptMs ? u.promptN / (u.serverPromptMs / 1000) : null)
      const decodeTps = u.decodeTps != null
        ? u.decodeTps
        : (completionTokens != null && decodeMs ? completionTokens / (decodeMs / 1000) : null)
      const draftN = u.draftN != null ? u.draftN : null
      const draftAccepted = u.draftAccepted != null ? u.draftAccepted : null
      this._writeRequest({
        ts: new Date().toISOString(),
        kind: 'request',
        source: 'proxy',
        requestId,
        purpose,
        session,
        model,
        expectedModel: expectedModel || null,
        modelMismatch,
        path: req.url,
        method: req.method,
        status,
        httpStatus: opts.httpStatus != null ? opts.httpStatus : httpStatus,
        error: opts.error || errMsg || null,
        aborted,
        stream: requestStream,
        startedAt,
        firstTokenAt: firstTokenAt ? new Date(firstTokenAt).toISOString() : null,
        endedAt: new Date().toISOString(),
        ttfbMs,
        totalMs: tEnd - t0,
        queueMs,
        prefillMs,
        prefillTps,
        decodeMs,
        decodeTps,
        promptTokens,
        cachedTokens,
        newPromptTokens: promptN,
        completionTokens,
        totalTokens: u.totalTokens != null ? u.totalTokens : null,
        draftN,
        draftAccepted,
        draftAcceptRate: (draftN != null && draftN > 0 && draftAccepted != null) ? draftAccepted / draftN : null,
        serverPromptMs: u.serverPromptMs != null ? u.serverPromptMs : null,
        serverDecodeMs: u.serverDecodeMs != null ? u.serverDecodeMs : null,
        timings: u.timings || null,
        bodyBytes,
      })
      writePerf(opts.perfUnavailable === true)
    }

    const finishAborted = () => {
      if (finalized) return
      clientAborted = true
      const base = lastDataAt || firstTokenAt || t0
      const timedOut = (Date.now() - base) >= Math.max(1000, Math.floor(timeoutMs * 0.95))
      errMsg = timedOut ? 'idle_timeout' : 'client_cancelled'
      finish({ aborted: true, timedOut, error: timedOut ? 'idle_timeout' : 'client_cancelled' })
      // Keep draining the upstream response so its timings still produce a
      // paired server-perf record, but never hold the slot forever.
      if (!up) writePerf(true)
      else if (!upstreamTimer) {
        upstreamTimer = setTimeout(() => {
          try { up.destroy() } catch (e) { /* noop */ }
          writePerf(true)
        }, Math.max(60000, timeoutMs))
        if (upstreamTimer.unref) upstreamTimer.unref()
      }
    }

    req.on('aborted', finishAborted)
    req.on('close', () => { if (!req.complete) finishAborted() })
    res.on('close', () => { if (!res.writableEnded) finishAborted() })

    req.on('data', (chunk) => {
      if (finalized) return
      size += chunk.length
      if (size > maxBody) {
        try {
          if (!res.headersSent) res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'request body exceeds telemetry proxy cap', type: 'proxy_error' } }))
        } catch (e) { /* noop */ }
        errMsg = 'body_too_large'
        finish({ status: 'error', httpStatus: 413, error: 'body_too_large', perfUnavailable: true })
        try { req.destroy() } catch (e) { /* noop */ }
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (finalized) return
      const body = Buffer.concat(chunks)
      bodyBytes = body.length
      let parsed = null
      try { parsed = body.length ? JSON.parse(body.toString('utf8')) : null } catch (e) { /* noop */ }
      purpose = headerPurpose || detectPurpose(body)
      model = (parsed && typeof parsed.model === 'string') ? parsed.model : null
      modelMismatch = !!(model && expectedModel && model !== expectedModel)
      if (modelMismatch) {
        this.note('模型挂名不符：请求 model=' + model + '，当前槽位运行=' + expectedModel
          + '（请求照常转发，仅记录）')
      }
      requestStream = !!(parsed && parsed.stream)
      if (clientAborted) return
      const headers = Object.assign({}, req.headers)
      delete headers.host
      delete headers['content-length']
      delete headers['accept-encoding']
      delete headers['transfer-encoding']
      headers['content-length'] = String(body.length)
      try {
        up = http.request({
          host: '127.0.0.1',
          port: this.CFG.port,
          method: req.method,
          path: req.url,
          headers,
        }, (upRes) => {
          httpStatus = upRes.statusCode || 0
          headersAt = Date.now()
          const responseHeaders = Object.assign({}, upRes.headers)
          delete responseHeaders.connection
          try { if (!res.headersSent) res.writeHead(httpStatus, responseHeaders) } catch (e) { /* noop */ }
          const ctype = String(upRes.headers['content-type'] || '')
          const isSse = ctype.indexOf('text/event-stream') >= 0 || requestStream
          requestStream = isSse
          const decoder = new StringDecoder('utf8')
          let sseBuf = ''
          let bodyAcc = ''
          const inspect = (json) => {
            if (!json || typeof json !== 'object') return
            const u = extractUsage(json)
            if (u) usage = Object.assign(usage || {}, u)
            if (firstTokenAt == null && isSse && hasFirstToken(json)) firstTokenAt = Date.now()
            lastDataAt = Date.now()
          }
          const consumeText = (text) => {
            sseBuf += text
            let idx
            while ((idx = sseBuf.indexOf('\n')) >= 0) {
              const line = sseBuf.slice(0, idx).replace(/\r$/, '')
              sseBuf = sseBuf.slice(idx + 1)
              const m = /^data:\s*(.*)$/.exec(line)
              if (!m) continue
              const payload = m[1].trim()
              if (!payload || payload === '[DONE]') continue
              try { inspect(JSON.parse(payload)) } catch (e) { /* noop */ }
            }
            if (sseBuf.length > 4 * 1024 * 1024) sseBuf = ''
          }
          upRes.on('data', (chunk) => {
            lastDataAt = Date.now()
            if (!clientAborted) {
              try { if (!res.write(chunk)) upRes.pause() } catch (e) { clientAborted = true }
            }
            if (isSse) consumeText(decoder.write(chunk))
            else if (bodyAcc.length < 8 * 1024 * 1024) bodyAcc += decoder.write(chunk)
          })
          res.on('drain', () => { try { upRes.resume() } catch (e) { /* noop */ } })
          upRes.on('end', () => {
            if (!isSse) {
              const tail = decoder.end()
              if (tail) bodyAcc += tail
              if (bodyAcc) { try { inspect(JSON.parse(bodyAcc)) } catch (e) { /* noop */ } }
            }
            try { if (!clientAborted && !res.writableEnded) res.end() } catch (e) { /* noop */ }
            if (!finalized) {
              const httpError = httpStatus >= 400 ? 'http_' + httpStatus : null
              finish({ error: httpError, httpStatus })
            }
            writePerf(true)
            if (upstreamTimer) { clearTimeout(upstreamTimer); upstreamTimer = null }
          })
          upRes.on('error', (e) => {
            errMsg = (e && e.message) || String(e)
            if (!finalized) finish({ error: errMsg, httpStatus, perfUnavailable: true })
          })
        })
      } catch (e) {
        errMsg = 'proxy_failed: ' + ((e && e.message) || String(e))
        try {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
          if (!res.writableEnded) res.end(JSON.stringify({ error: { message: errMsg } }))
        } catch (x) { /* noop */ }
        finish({ status: 'error', httpStatus: 502, error: errMsg, perfUnavailable: true })
        return
      }
      up.on('error', (e) => {
        errMsg = (e && e.message) || String(e)
        if (finalized) return
        try {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
          if (!res.writableEnded) res.end(JSON.stringify({ error: { message: 'upstream unreachable: ' + errMsg } }))
        } catch (x) { /* noop */ }
        finish({ error: errMsg, httpStatus: 0, perfUnavailable: true })
      })
      try { up.end(body) } catch (e) {
        errMsg = 'upstream write failed: ' + ((e && e.message) || String(e))
        finish({ error: errMsg, perfUnavailable: true })
      }
    })
  }

  startSlot(m, mo, p) {
    if (this.starting || this.status === 'starting' || this.status === 'ready' || this.status === 'stopping') return
    // Entry-status: the card must not read「未运行」while port probing and proxy
    // binding are still in flight (they can take seconds).
    this.status = 'starting'
    this.CFG = this.resolveConfig() // re-read card/installer config before each launch
    if (!this.CFG.llamaDir) {
      this.status = 'error'
      this.lastError = '未配置 llama.cpp 目录（卡片「配置」区必填）'
      return
    }
    let built
    try {
      built = this.buildArgv(m, mo, p)
    } catch (e) {
      this.status = 'error'
      this.lastError = '模型文件解析失败: ' + ((e && e.message) || String(e))
      return
    }
    if (!built || !built.argv) {
      this.status = 'error'
      this.lastError = '模槽 ' + m + ' 无可用的启动参数（' + mo + '/' + p + '）'
      return
    }
    const argv = built.argv
    // No -v: request metrics come from the response `timings` block, so the
    // server log only needs its normal key lines.
    // the card (desktop hosts especially) has no console — surface dropped
    // rows as a notice in the getState snapshot until the next launch
    this.argWarnings = built.dropped.length ? built.dropped : null
    console.log('[local-llm] spawn argv: ' + argv.join(' '))
    this.starting = true
    this.slot = m
    this.mode = mo
    this.preset = p
    this.lastError = null
    this.logTail = ''
    this.legacyStdout = ''
    this.legacyStderr = ''
    this.serverOutputAt = 0
    this.serverOutputBytes = 0
    this.serverPid = null
    this.probeHealth().then((occupied) => {
      // A stop() during the probe/proxy window flips status away from
      // 'starting'; do not spawn a server the user already cancelled.
      if (this.status !== 'starting') return
      if (occupied) {
        this.status = 'error'
        this.lastError = '端口 ' + this.CFG.port + ' 已有服务在运行（/health 返回 ok）'
        return
      }
      this._openLogs()
      const logs = {
        run: this.run,
        server: this.run && this.run.server,
        jsonl: this.run && this.run.jsonl,
        human: this.run && this.run.human,
      }
      return this._startProxy().then(() => {
        if (this.status !== 'starting') {
          this._stopProxy()
          this._closeLogs()
          return
        }
        this._writeSnapshot({ event: 'proxy' })
        let h
        try {
          h = this.ctx.subprocess.spawn({
            argv,
            cwd: this.CFG.llamaDir,
            // raw pipes keep the full key-line output in the per-run file;
            // the card's failure tail is a separate bounded buffer.
            stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
            graceMs: 8000,
          })
        } catch (e) {
          this.status = 'error'
          this.lastError = '启动失败: ' + ((e && e.message) || String(e))
          this._closeLogs()
          this._stopProxy()
          return
        }
        this.proc = h
        this.status = 'starting'
        if (h.stdout) {
          h.stdout.on('data', (c) => this._onServerChunk(c, 'stdout'))
          h.stdout.on('error', () => { /* stream closed during terminate */ })
        }
        if (h.stderr) {
          h.stderr.on('data', (c) => this._onServerChunk(c, 'stderr'))
          h.stderr.on('error', () => { /* stream closed during terminate */ })
        }
        h.done.then((out) => {
          // A newer launch may already own this.proc (restart after fail/stop):
          // the old child must not fail or clear the new one.
          const stale = this.proc !== h
          if (!stale && this.status === 'starting') {
            this.fail('llama-server 提前退出 (exit=' + out.exitCode + ', signal=' + out.signal + ')')
          } else if (!stale && this.status === 'ready') {
            this.status = 'stopped'
            this.proc = null
            this.lastError = 'llama-server 已退出 (exit=' + out.exitCode + ')'
          }
          // let the last stdio chunk reach the file before closing it; only
          // stop the proxy when no new slot has taken over in the meantime
          setTimeout(() => {
            if (this.run && this.run === logs.run) this._closeLogs()
            else this._closeLogPair(logs)
            if (!this.proc && this.status === 'stopped') this._stopProxy()
          }, 500)
        }, () => {
          setTimeout(() => {
            if (this.run && this.run === logs.run) this._closeLogs()
            else this._closeLogPair(logs)
            if (!this.proc && this.status === 'stopped') this._stopProxy()
          }, 500)
        })
        this.beginPolling()
      })
    }).catch((e) => {
      this.status = 'error'
      this.lastError = '启动流程异常: ' + ((e && e.message) || String(e))
      this._closeLogs()
      this._stopProxy()
    }).finally(() => { this.starting = false })
  }

  beginPolling() {
    this.stopPolling()
    let busy = false
    const startedAt = Date.now()
    const limit = this.CFG.startupTimeoutMs || DEF.startupTimeoutMs
    let deadline = startedAt + limit
    let extensions = 0
    let lastBytes = this.serverOutputBytes
    this.pollHandle = this.ctx.timer.interval(() => {
      if (busy || this.status !== 'starting') return
      busy = true
      this.probeHealth().then((ok) => {
        busy = false
        if (this.status !== 'starting') return
        if (ok) {
          this.stopPolling()
          this.status = 'ready'
          this._writeSnapshot({ event: 'ready' })
          this.syncProviderConfig()
          // The subprocess handle no longer exposes the child's pid — resolve
          // it from the port listener so the card shows a real PID instead of
          // null. The card sees it on its next getState poll.
          this.resolveServerPid().then((pid) => {
            if (pid != null && this.status === 'ready' && this.proc) {
              this.serverPid = pid
              this._writeSnapshot({ event: 'ready', serverPid: pid })
            }
          }).catch(() => {})
        } else if (Date.now() >= deadline) {
          // No unconditional kill: a 20 GB GGUF can still be mmap/CUDA/upload
          // loading long after 90 s. Output growth (or a chunk in the last
          // 20 s) is the activity signal available through the host subprocess
          // handle — there is no portable child CPU/IO counter here. Extend at
          // most twice, then fail; a truly hung start still ends.
          const grew = this.serverOutputBytes > lastBytes
          const recent = this.serverOutputAt > 0 && (Date.now() - this.serverOutputAt) < 20000
          lastBytes = this.serverOutputBytes
          if ((grew || recent) && extensions < 2) {
            extensions += 1
            deadline = Date.now() + Math.max(30000, Math.floor(limit / 2))
            this.note('启动已超过 ' + Math.round(limit / 1000) + 's，但服务端仍在输出，延长等待（'
              + extensions + '/2）')
          } else {
            this.fail('启动超时（' + Math.round(limit / 1000) + 's 未就绪'
              + (extensions ? '，已延长 ' + extensions + ' 次' : '') + '）')
          }
        }
      })
    }, POLL_MS)
  }
}

// Pure-JS replacement for the `Remote` decorator (see markRemote above):
// the Gateway's source-mode discovery reads these markers off the prototype.
markRemote(LocalLlmService.prototype, [
  'getState',
  'start',
  'stop',
  'saveConfig',
  'listSlotFiles',
  'addProviders',
  'generateReport',
])

export default LocalLlmService
