/**
 * Self-contained telemetry report for llama-server request logs.
 *
 * The report deliberately never receives prompt bodies: only token counts,
 * timings and small diagnostic hashes are rendered.  All interactive code is
 * inline so opening the generated file works without a network/CDN.
 */

const PURPOSE_META = {
  normal: { label: '主对话', color: '#2563eb' },
  'auto-review': { label: '自动审阅', color: '#d97706' },
  compaction: { label: '压缩', color: '#dc2626' },
  'session-title': { label: '标题生成', color: '#7c3aed' },
}

export const STATUS_LABEL = { normal: '正常', timeout: '超时', cancel: '取消', error: '错误' }

const REASON_LABEL = {
  'cold-start': '冷启动',
  'independent-prompt': '独立 system prompt',
  'auto-review': '独立审阅流',
  'compaction-prompt': '压缩专用 prompt',
  'duplicate-compaction': '压缩重复全量',
  prune: 'prune 重算',
  compaction: '压缩后重写',
  'post-compaction-prefill': '压缩后首次prefill',
  'server-cache-miss': '候选可复用但全量算',
  growth: '正常增长',
  canceled: '取消',
  error: '错误',
  unknown: '待查',
}

// ---------------------------------------------------------------------------
// Single-session selection (shared by the settings-card button and report-cli)
// ---------------------------------------------------------------------------

/** Session tag of a request record. Missing/empty → null: untagged records are
 *  ignored by single-session reports (old logs predating session tagging). */
export function sessionOf(rec) {
  const s = rec && rec.session
  return typeof s === 'string' && s.trim() ? s : null
}

/** Per-session request counts and activity window (ms), newest activity first. */
export function listSessions(records) {
  const map = new Map()
  for (const r of records) {
    if (!r || r.kind !== 'request') continue
    const session = sessionOf(r)
    if (!session) continue
    const start = Date.parse(r.startedAt || r.ts)
    const endedAt = Date.parse(r.endedAt || '')
    const last = Number.isFinite(endedAt) ? endedAt : start
    let e = map.get(session)
    if (!e) { e = { session, count: 0, firstAt: NaN, lastAt: NaN }; map.set(session, e) }
    e.count += 1
    if (Number.isFinite(start)) e.firstAt = Number.isFinite(e.firstAt) ? Math.min(e.firstAt, start) : start
    if (Number.isFinite(last)) e.lastAt = Number.isFinite(e.lastAt) ? Math.max(e.lastAt, last) : last
  }
  return [...map.values()].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
}

/** Pick the single session a report is built from.
 *
 *  - untagged requests are ignored everywhere;
 *  - ctx-* records carry no session and pass through untouched (server-level);
 *  - without an explicit id the most recently active session wins;
 *  - an unknown id throws, listing the sessions that do exist. */
export function resolveSingleSessionReport(records, sessionId = null) {
  const all = Array.isArray(records) ? records : []
  const ctx = all.filter((r) => r && typeof r.kind === 'string' && r.kind.startsWith('ctx-'))
  const tagged = all.filter((r) => r && r.kind === 'request' && sessionOf(r))
  if (!tagged.length) throw new Error('日志中没有带会话标记的请求，无法生成单会话报告')
  const available = listSessions(tagged)
  const wanted = typeof sessionId === 'string' ? sessionId.trim() : ''
  let chosen = wanted
  if (wanted && !available.some((s) => s.session === wanted)) {
    throw new Error('会话 "' + wanted + '" 不在请求日志中。可用会话：'
      + available.map((s) => s.session + '（' + s.count + ' 条）').join('、'))
  }
  if (!chosen) chosen = available[0].session
  return { sessionId: chosen, records: [...ctx, ...tagged.filter((r) => sessionOf(r) === chosen)], available }
}

/** Filesystem-safe short form of a session id, used in report filenames. */
export function sessionIdSuffix(id) {
  const s = String(id == null ? '' : id).replace(/[^0-9A-Za-z_-]+/g, '-').replace(/^-+|-+$/g, '')
  return s.slice(0, 12) || 'session'
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function fmtInt(v) {
  const n = num(v)
  return n == null ? '-' : n.toLocaleString('en-US')
}

/** Like num(), but null/empty stay missing instead of becoming 0. */
function ctxNum(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function fmtCtxInt(v) {
  const n = ctxNum(v)
  return n == null ? '—' : fmtInt(n)
}

function fmtSec(ms) {
  const n = num(ms)
  return n == null ? '-' : (n / 1000).toFixed(2) + 's'
}

function fmtPct(v, digits = 1) {
  const n = num(v)
  return n == null ? '-' : n.toFixed(digits) + '%'
}

function fmtRatio(v) {
  const n = num(v)
  return n == null ? '-' : (n * 100).toFixed(1) + '%'
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ))
}

function localStamp(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '-'
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

function timeOnly(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '-'
  const p = (n) => String(n).padStart(2, '0')
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

function shortId(id) {
  const s = String(id || '')
  if (!s) return '-'
  return s.length > 18 ? s.slice(0, 8) + '…' + s.slice(-6) : s
}

function displayIso(r) {
  return r.endedAt || r.startedAt
}

function purposeMeta(p) {
  return PURPOSE_META[p] || { label: p || '未知', color: '#64748b' }
}

function eventTime(e) {
  const raw = e && (e.time ?? e.ts ?? e.startedAt)
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const t = Date.parse(raw)
  return Number.isFinite(t) ? t : null
}

function normalizeEvent(e) {
  if (!e || typeof e !== 'object') return null
  let type = String(e.type || '')
  let label = e.label
  let detail = e.detail
  let data = e.data || {}
  if (type === 'compaction/prune') {
    type = 'prune'
    label = 'prune'
    const seq = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs[0] : (data.seq ?? e.seq)
    const tokens = num(data.shadowedTokenCount ?? data.shadowedTokens)
    label += seq != null ? ' #' + seq : ''
    label += tokens != null ? ' −' + fmtInt(tokens) : ''
    detail = '裁掉 ' + fmtInt(tokens) + ' tokens' + (seq != null ? '（seq ' + seq + '）' : '')
  } else if (type === 'compaction/start') {
    type = 'compaction-start'
    label = '压缩开始'
    detail = 'compactionId ' + String(data.compactionId || e.compactionId || '').slice(0, 8)
  } else if (type === 'compaction/end') {
    type = 'compaction-end'
    label = '压缩结束'
    detail = 'compactionId ' + String(data.compactionId || e.compactionId || '').slice(0, 8)
  } else if (type === 'model/selection') {
    type = 'model'
    label = '模型切换'
    detail = [data.provider, data.model, data.reasoningEffort].filter(Boolean).join(' / ')
  } else if (type === 'permission/preset') {
    if (data.preset !== 'auto') return null
    type = 'review-enabled'
    label = '自动审阅开启'
    detail = 'permission preset = auto'
  } else if (type === 'restart') {
    label = label || '服务启动/重启'
    detail = detail || ''
  } else if (type === 'review') {
    label = label || '审阅'
    detail = detail || ''
  } else if (type === 'cancel') {
    label = label || '请求取消'
    detail = detail || ''
  } else if (type === 'prune' || type === 'compaction-start' || type === 'compaction-end' || type === 'model') {
    label = label || type
  } else {
    return null
  }
  const time = eventTime(e)
  if (time == null) return null
  return {
    type, time,
    label: label || type,
    detail: detail || '',
    seq: (Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs[0] : null) ?? data.seq ?? e.seq,
    tokens: num(data.shadowedTokenCount ?? data.shadowedTokens ?? e.tokens),
    model: data.model || e.model || null,
  }
}

function normalizeRows(records, meta) {
  const list = (Array.isArray(records) ? records : []).filter((r) => r && r.kind === 'request')
  const rows = list.map((r, index) => {
    const startedAt = r.startedAt || r.ts
    const start = Date.parse(startedAt)
    const prompt = num(r.promptTokens)
    const cached = num(r.cachedTokens)
    const fresh = num(r.newPromptTokens)
    const prefillMs = num(r.prefillMs) ?? num(r.serverPromptMs)
    const hitPct = (prompt != null && prompt > 0 && cached != null) ? (cached / prompt) * 100 : null
    const status = r.status || (r.aborted ? (r.timedOut ? 'timeout' : 'cancel') : (r.error ? 'error' : 'normal'))
    return {
      index,
      requestId: String(r.requestId || ''),
      shortId: shortId(r.requestId),
      startedAt,
      endedAt: r.endedAt || null,
      start,
      purpose: r.purpose || 'normal',
      purposeLabel: purposeMeta(r.purpose || 'normal').label,
      purposeColor: purposeMeta(r.purpose || 'normal').color,
      session: r.session || 'unknown',
      model: r.model || null,
      prompt,
      cached,
      fresh: fresh != null ? fresh : (prompt != null && cached != null ? Math.max(0, prompt - cached) : null),
      hitPct,
      prefillMs,
      decodeMs: num(r.decodeMs),
      totalMs: num(r.totalMs),
      queueMs: num(r.queueMs),
      completionTokens: num(r.completionTokens),
      draftN: num(r.draftN),
      draftAccepted: num(r.draftAccepted),
      status,
      statusLabel: STATUS_LABEL[status] || status,
      error: r.error || null,
      contextWindow: num(r.contextWindow),
      diagnostics: {
        promptPrefixHash: r.promptPrefixHash || r.prefixHash || null,
        toolSchemaHash: r.toolSchemaHash || null,
        lcpTokens: num(r.lcpTokens),
        fKeep: num(r.fKeep) ?? num(r.f_keep),
        fSim: num(r.fSim) ?? num(r.f_sim),
        cachePrompt: typeof r.cachePrompt === 'boolean' ? r.cachePrompt : null,
        maxTokens: num(r.maxTokens),
      },
    }
  }).filter((r) => Number.isFinite(r.start)).sort((a, b) => a.start - b.start)
  // Detect duplicate compaction attempts: same prompt size, both zero-cache,
  // consecutive compaction records.  This is the "second identical compaction"
  // anomaly that otherwise looks like an ordinary miss.
  let lastCompaction = null
  for (const r of rows) {
    if (r.purpose !== 'compaction') continue
    if (lastCompaction && lastCompaction.prompt === r.prompt && lastCompaction.cached === 0 && r.cached === 0) {
      r.duplicateCompaction = true
    }
    lastCompaction = r
  }
  return rows
}

function isCtxRecord(r) {
  return !!r && typeof r === 'object' && typeof r.kind === 'string' && r.kind.startsWith('ctx-')
}

function normalizeCtxRecords(records) {
  const out = []
  for (const r of (Array.isArray(records) ? records : [])) {
    if (!isCtxRecord(r)) continue
    const time = Date.parse(r.ts)
    if (!Number.isFinite(time)) continue
    out.push({ ...r, time })
  }
  return out.sort((a, b) => a.time - b.time)
}

function ctxPositions(v) {
  return (Array.isArray(v) ? v : []).map(ctxNum).filter((n) => n != null).sort((a, b) => a - b)
}

function ctxPositionList(v) {
  const positions = ctxPositions(v)
  return positions.length ? positions.map(fmtInt).join(', ') : '—'
}

function ctxOpLabel(op) {
  return {
    create: '创建',
    'erase-close': '过近擦除',
    'erase-old': '淘汰最旧',
    'erase-invalid': '失效擦除',
  }[op] || op || '—'
}

function ctxDetailText(detail) {
  if (!Array.isArray(detail) || !detail.length) return '—'
  return detail.map((d) => {
    const pos = ctxNum(d.pos)
    const tok = ctxNum(d.nTokens)
    const size = ctxNum(d.sizeMiB)
    return (pos == null ? '?' : fmtInt(pos)) + ':'
      + (tok == null ? '?' : fmtInt(tok)) + ' tok / '
      + (size == null ? '?' : size.toFixed(3)) + ' MiB'
  }).join('；')
}

function ctxCacheText(table) {
  if (!Array.isArray(table) || !table.length) return '—'
  return table.map((c) => {
    const id = c.promptId ?? c.id ?? '?'
    const tok = ctxNum(c.tokens)
    const cps = ctxNum(c.checkpoints)
    const size = ctxNum(c.sizeMiB)
    return String(id) + ': ' + (tok == null ? '?' : fmtInt(tok)) + ' tok / '
      + (cps == null ? '?' : cps) + ' checkpoints / '
      + (size == null ? '?' : size.toFixed(3)) + ' MiB'
  }).join('；')
}

/** Join each compaction request to the nearest ctx-check in its window.
 *  All token values are server coordinates: promptTokens is the end of the
 *  prompt, and positionsBefore holds checkpoint positions in the same units. */
function joinCtxCompactions(rows, ctxRecords) {
  const checks = ctxRecords.filter((r) => r.kind === 'ctx-check')
  const out = []
  for (const row of rows.filter((r) => r.purpose === 'compaction')) {
    const start = row.start
    const endedAt = row.endedAt ? Date.parse(row.endedAt) : NaN
    const end = Number.isFinite(endedAt) ? endedAt : start
    const low = start - 5000
    const high = end + 60000
    const candidates = checks.filter((c) => c.time >= low && c.time <= high)
    // The previous task's check can land just before a compaction request and
    // win a pure closeness-to-start contest.  A matching promptTokens value is
    // the strongest cross-check available, so prefer those; fall back to the
    // documented closest-to-start rule when no candidate matches.
    const rowPrompt = ctxNum(row.prompt)
    const exact = rowPrompt == null
      ? []
      : candidates.filter((c) => ctxNum(c.promptTokens) === rowPrompt)
    const pool = exact.length ? exact : candidates
    let best = null
    let bestDelta = Infinity
    for (const c of pool) {
      const delta = Math.abs(c.time - start)
      if (delta < bestDelta) { best = c; bestDelta = delta }
    }
    if (!best) {
      out.push({ row, check: null, prompt: row.prompt, nearest: null, gap: null, mismatch: false })
      continue
    }
    const prompt = ctxNum(best.promptTokens) ?? rowPrompt
    const before = ctxPositions(best.positionsBefore)
    let nearest = null
    if (prompt != null) {
      for (const p of before) {
        if (p <= prompt && (nearest == null || p > nearest)) nearest = p
      }
    }
    const gap = (prompt != null && nearest != null) ? prompt - nearest : null
    const serverPrompt = ctxNum(best.promptTokens)
    const mismatch = serverPrompt != null && rowPrompt != null && serverPrompt !== rowPrompt
    out.push({ row, check: best, prompt, nearest, gap, mismatch })
  }
  return out
}

function ctxJoinTableHtml(joins) {
  if (!joins.length) return '<p class="empty">本会话没有 purpose=compaction 的请求</p>'
  const rows = joins.map((j) => {
    const row = j.row
    const check = j.check
    const id = '<td class="mono" title="' + esc(row.requestId) + '">' + esc(shortId(row.requestId)) + '</td>'
    const time = '<td class="nowrap">' + esc(localStamp(displayIso(row))) + '</td>'
    const promptText = j.mismatch
      ? fmtCtxInt(j.prompt) + ' <span class="badge warn" title="ctx-check promptTokens='
        + esc(check.promptTokens) + ' / 请求记录 prompt=' + esc(row.prompt) + '">token 不一致</span>'
      : fmtCtxInt(j.prompt)
    const prompt = '<td class="num">' + promptText + '</td>'
    if (!check) {
      return '<tr>' + time + id + prompt
        + '<td>—</td><td>—</td><td><span class="muted">未匹配 ctx-check</span></td>'
        + '<td>—</td><td>—</td><td>—</td></tr>'
    }
    const against = check.against == null
      ? '—'
      : fmtCtxInt(check.against) + (check.againstAmbiguous ? ' <span class="badge warn">歧义</span>' : '')
    return '<tr>' + time + id + prompt
      + '<td class="num">' + fmtCtxInt(j.nearest) + '</td>'
      + '<td class="num">' + fmtCtxInt(j.gap) + '</td>'
      + '<td class="num">' + against + '</td>'
      + '<td>' + ctxPositionList(check.erased) + '</td>'
      + '<td>' + (check.fullReprocess ? '是' : '否') + '</td>'
      + '<td>' + ctxPositionList(check.positionsAfter) + '</td></tr>'
  }).join('')
  return '<div class="table-wrap"><table class="compact"><thead><tr>'
    + '<th>完成时间</th><th>requestId</th><th>prompt</th><th>最近点</th><th>gap</th>'
    + '<th>against</th><th>擦除</th><th>全量重算</th>'
    + '<th title="操作后留下的检查点（positionsAfter），可能是本次新建的，不一定是擦除项的剩余">操作后检查点</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
}

function ctxEventsTableHtml(events) {
  if (!events.length) return '<p class="empty">无 ctx-event 记录</p>'
  const rows = events.map((e) => {
    const pos = e.posMin == null ? '—'
      : (e.posMin === e.posMax || e.posMax == null ? fmtInt(e.posMin) : '[' + fmtInt(e.posMin) + ', ' + fmtInt(e.posMax) + ']')
    const seq = e.op === 'create' && e.seq != null && e.max != null
      ? fmtInt(e.seq) + ' / ' + fmtInt(e.max)
      : '—'
    const nSwa = e.op === 'erase-invalid' && e.nSwa != null ? fmtInt(e.nSwa) : '—'
    const posNext = e.op === 'erase-invalid' && e.posNext != null ? fmtInt(e.posNext) : '—'
    const size = ctxNum(e.sizeMiB)
    return '<tr><td class="nowrap">' + esc(localStamp(new Date(e.time).toISOString())) + '</td>'
      + '<td>' + esc(ctxOpLabel(e.op)) + '</td>'
      + '<td>' + (e.slot == null ? '—' : e.slot) + '</td>'
      + '<td>' + (e.taskId == null ? '—' : e.taskId) + '</td>'
      + '<td class="num">' + pos + '</td>'
      + '<td class="num">' + fmtCtxInt(e.nTokens) + '</td>'
      + '<td class="num">' + (size == null ? '—' : size.toFixed(3)) + '</td>'
      + '<td class="num">' + seq + '</td>'
      + '<td class="num">' + nSwa + '</td>'
      + '<td class="num">' + posNext + '</td></tr>'
  }).join('')
  return '<div class="table-wrap"><table class="compact"><thead><tr>'
    + '<th>时间</th><th>op</th><th>slot</th><th>task</th><th>位置</th><th>nTokens</th>'
    + '<th>sizeMiB</th><th>seq / max</th><th>nSwa</th><th>posNext</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
}

function ctxStatesTableHtml(states) {
  if (!states.length) return '<p class="empty">无 ctx-state 记录</p>'
  const rows = states.map((s) => '<tr><td class="nowrap">'
    + esc(localStamp(new Date(s.time).toISOString())) + '</td>'
    + '<td>' + (s.taskId == null ? '—' : s.taskId) + '</td>'
    + '<td class="mono">' + esc(ctxPositionList(s.positions)) + '</td>'
    + '<td>' + esc(ctxDetailText(s.detail)) + '</td>'
    + '<td>' + esc(ctxCacheText(s.cacheTable)) + '</td></tr>').join('')
  return '<div class="table-wrap"><table class="compact"><thead><tr>'
    + '<th>时间</th><th>taskId</th><th>positions</th><th>detail</th><th>cacheTable</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
}

function ctxSectionHtml(records, joins, meta) {
  const config = records.find((r) => r.kind === 'ctx-config')
  const events = records.filter((r) => r.kind === 'ctx-event')
  const states = records.filter((r) => r.kind === 'ctx-state')
  const mismatches = joins.filter((j) => j.mismatch).length
  let source
  if (meta.ctxSource === 'server-log') source = '数据来源：由 llama-server 日志补解析'
  else if (meta.ctxSource === 'requests-jsonl') source = '数据来源：requests-<runId>.jsonl 内的 ctx-* 记录'
  else source = '数据来源：ctx-* 遥测记录'
  source += '（仅 -lv 4 才产生 checkpoint 行；未开启时遥测产物与旧版一致）'
  if (config) {
    source += '。ctx max = ' + fmtCtxInt(config.max) + '，min spacing = ' + fmtCtxInt(config.minSpacing) + ' tokens'
  }
  return '<section><h2>9. ctx 检查点与压缩距离</h2>'
    + '<div class="sub">' + esc(source) + '。</div>'
    + (mismatches
      ? '<div class="callout warn">⚠ ' + mismatches + ' 条 join 的 promptTokens 与请求记录不一致，已在表中标注。</div>'
      : '')
    + ctxJoinTableHtml(joins)
    + '<details><summary>ctx-event 全清单（' + events.length + ' 条）</summary>'
    + ctxEventsTableHtml(events) + '</details>'
    + '<details><summary>ctx-state 变动史（' + states.length + ' 条）</summary>'
    + ctxStatesTableHtml(states) + '</details>'
    + '<div class="sub">join 规则：压缩请求开始前 5 秒至结束后 60 秒内的 ctx-check，优先取 promptTokens 与请求记录一致的一条，'
    + '没有一致项时取 ts 最接近请求开始的一条；'
    + 'llama-server 不记录插件注入的 purpose/session 头，-np &gt; 1 多任务交错时退化为近似匹配。'
    + 'nearest 为 positionsBefore 中 ≤ promptTokens 的最大 checkpoint 位置，gap = promptTokens − nearest。'
    + 'ctx-event/ctx-state 清单为服务器级记录（不区分客户端会话），列出的是本批日志全量；join 表与距离卡片仅统计本报告的压缩请求。'
    + '旧 run 可用 --server-log 由服务器日志补解析。</div></section>'
}

function latestBefore(events, time, type) {
  let best = null
  for (const e of events) {
    if (type && e.type !== type) continue
    if (e.time <= time && (!best || e.time > best.time)) best = e
  }
  return best
}

function classifyRows(rows, events) {
  const firstBySession = new Map()
  const firstNormalBySession = new Map()
  for (const r of rows) {
    if (!firstBySession.has(r.session)) firstBySession.set(r.session, r)
    if (r.purpose === 'normal' && !firstNormalBySession.has(r.session)) firstNormalBySession.set(r.session, r)
  }
  // 压缩后首次 prefill：按请求记录逐会话定位「压缩请求之后的第一个主请求」。
  // 不依赖事件日志的 180s 时间窗——压缩结束与下一次主请求常间隔数分钟，
  // 旧逻辑因此把它们标成「待查」；截断兜底提交的压缩没有请求记录，
  // 仍由下方事件窗口分支兜底。
  const bySession = new Map()
  for (const r of rows) {
    if (!bySession.has(r.session)) bySession.set(r.session, [])
    bySession.get(r.session).push(r)
  }
  const firstAfterCompaction = new Set()
  for (const list of bySession.values()) {
    list.sort((a, b) => a.start - b.start)
    let pending = false
    for (const r of list) {
      if (r.purpose === 'compaction' && r.status !== 'cancel') { pending = true; continue }
      if (r.purpose === 'normal' && r.status !== 'cancel' && pending) { firstAfterCompaction.add(r); pending = false }
    }
  }
  for (const r of rows) {
    let code = ''
    let label = '—'
    let detail = ''
    let avoidable = false
    if (r.status === 'cancel') {
      code = 'canceled'; label = REASON_LABEL.canceled; detail = '客户端取消/中止，未完成'
    } else if (r.status === 'error' || r.status === 'timeout') {
      code = 'error'; label = REASON_LABEL.error; detail = r.error || r.status
    } else if (r.duplicateCompaction) {
      code = 'duplicate-compaction'; label = REASON_LABEL['duplicate-compaction']
      detail = '与前一次压缩同 prompt 仍 0 命中，属于可避免的重复全量'; avoidable = true
    } else if (r.purpose === 'session-title') {
      code = 'independent-prompt'; label = '独立标题 prompt'; detail = '标题请求使用独立 system prompt'; avoidable = false
    } else if (r.purpose === 'auto-review') {
      code = 'auto-review'; label = REASON_LABEL['auto-review']
      detail = '审阅使用独立 REVIEW_POLICY，与主对话不共享 system prompt'; avoidable = true
    } else if (r.purpose === 'compaction') {
      code = 'compaction-prompt'; label = REASON_LABEL['compaction-prompt']
      detail = '压缩请求使用专用摘要 prompt，不属于主对话前缀'; avoidable = false
    } else if (r.cached == null || r.prompt == null) {
      code = 'unknown'; label = '数据不足'; detail = '旧日志缺少 cache_n/prompt_n'
    } else if (r.cached > 0) {
      if (r.hitPct != null && r.hitPct < 80) {
        code = 'growth'; label = REASON_LABEL.growth
        detail = '部分命中；prompt_n 主要是新增工具结果/上下文，不是 miss'; avoidable = false
      }
    } else if (r.purpose === 'normal') {
      if (firstNormalBySession.get(r.session) === r) {
        code = 'cold-start'; label = REASON_LABEL['cold-start']; detail = '会话首个主请求，没有可复用的主前缀'
      } else {
        const prune = latestBefore(events, r.start + 1, 'prune')
        const compEnd = latestBefore(events, r.start + 1, 'compaction-end')
        const compStart = latestBefore(events, r.start + 1, 'compaction-start')
        const near = (e, ms = 180000) => e && r.start - e.time >= 0 && r.start - e.time <= ms
        if (firstAfterCompaction.has(r)) {
          // 压缩重写了上下文：压缩后的第一个主请求必然 0 复用（全量 prefill 新前缀），
          // 属预期行为而非待查异常；不标 avoidable（与冷启动同理）。
          // 先于 prune 分支判定：压缩提交自身产生的 compaction/prune 事件（DSH core
          // 记录的表面影子化）不应抢走压缩边界归因。
          code = 'post-compaction-prefill'; label = REASON_LABEL['post-compaction-prefill']
          detail = '压缩重写了上下文，压缩后首个主请求需全量 prefill 新前缀（检查点 + 保留尾巴），0 复用属预期'
        } else if (near(prune) && (!compEnd || prune.time >= compEnd.time)) {
          code = 'prune'; label = REASON_LABEL.prune; avoidable = true
          detail = '紧随 ' + prune.label + '，被裁掉的历史不在前缀中'
        } else if (near(compEnd) || near(compStart)) {
          code = 'compaction'; label = REASON_LABEL.compaction; avoidable = true
          detail = '压缩改写了会话上下文，主前缀不再连续'
        } else if (r.diagnostics.fSim != null || r.diagnostics.fKeep != null) {
          // The server itself reported a reusable candidate for THIS task yet
          // still evaluated every prompt token.  This is evidence, not a cause:
          // the reason (restore/n_past internals) is not in the v3 server log.
          code = 'server-cache-miss'; label = REASON_LABEL['server-cache-miss']
          const bits = []
          if (r.diagnostics.fSim != null) bits.push('f_sim ' + r.diagnostics.fSim.toFixed(3))
          if (r.diagnostics.fKeep != null) bits.push('f_keep ' + r.diagnostics.fKeep.toFixed(3))
          detail = '槽位选择已找到相似缓存（' + bits.join(' / ') + '），实际仍全量重算；需更高服务端日志级别看 n_past'
        } else {
          code = 'unknown'; label = REASON_LABEL.unknown; detail = '0 命中但未找到相邻 prune/压缩事件'
        }
      }
    } else {
      code = 'unknown'; label = REASON_LABEL.unknown; detail = '0 命中，待补充原因'
    }
    r.reasonCode = code
    r.reasonLabel = label
    r.reasonDetail = detail
    r.avoidable = avoidable
    r.wastedPrefillMs = (r.cached === 0 && r.status !== 'cancel' && r.prefillMs != null) ? r.prefillMs : 0
    r.wastedTokens = (r.cached === 0 && r.status !== 'cancel' && r.prompt != null) ? r.prompt : 0
    r.anomaly = !!r.duplicateCompaction || !!(code === 'prune' || code === 'compaction' || code === 'unknown' && r.cached === 0)
  }
}

function aggregateRows(rows) {
  const map = new Map()
  for (const r of rows) {
    const key = r.purpose || 'normal'
    if (!map.has(key)) {
      map.set(key, {
        key, label: purposeMeta(key).label, color: purposeMeta(key).color,
        count: 0, prompt: 0, cached: 0, fresh: 0, prefillMs: 0, totalMs: 0,
        hitRatios: [], zero: 0, anomalies: 0, avoidableMs: 0,
      })
    }
    const a = map.get(key)
    a.count += 1
    if (r.prompt != null) a.prompt += r.prompt
    if (r.cached != null) a.cached += r.cached
    if (r.fresh != null) a.fresh += r.fresh
    if (r.prefillMs != null) a.prefillMs += r.prefillMs
    if (r.totalMs != null) a.totalMs += r.totalMs
    if (r.hitPct != null) a.hitRatios.push(r.hitPct / 100)
    if (r.cached === 0) a.zero += 1
    if (r.anomaly) a.anomalies += 1
    if (r.avoidable && r.wastedPrefillMs) a.avoidableMs += r.wastedPrefillMs
  }
  const totalPrefill = [...map.values()].reduce((s, a) => s + a.prefillMs, 0)
  const totalTime = [...map.values()].reduce((s, a) => s + a.totalMs, 0)
  return [...map.values()].map((a) => ({
    ...a,
    arithmetic: a.hitRatios.length ? a.hitRatios.reduce((s, v) => s + v, 0) / a.hitRatios.length : null,
    weighted: a.prompt > 0 ? a.cached / a.prompt : null,
    prefillShare: totalPrefill ? a.prefillMs / totalPrefill : null,
    timeShare: totalTime ? a.totalMs / totalTime : null,
  })).sort((a, b) => b.prefillMs - a.prefillMs)
}

function promptBuckets(rows, meta) {
  const ctx = num(meta.contextWindow) || rows.map((r) => num(r.contextWindow)).find((v) => v) || null
  if (ctx) {
    const buckets = [
      { label: '0–25%', min: 0, max: 0.25 },
      { label: '25–50%', min: 0.25, max: 0.5 },
      { label: '50–75%', min: 0.5, max: 0.75 },
      { label: '75–100%', min: 0.75, max: 1 },
      { label: '>100%', min: 1, max: Infinity },
    ].map((b) => ({ ...b, count: 0 }))
    for (const r of rows) {
      if (r.prompt == null) continue
      const ratio = r.prompt / ctx
      const b = buckets.find((x) => ratio >= x.min && ratio < x.max) || buckets[buckets.length - 1]
      b.count += 1
    }
    return { mode: 'relative', contextWindow: ctx, buckets }
  }
  const buckets = [
    { label: '<2k', min: 0, max: 2048 },
    { label: '2–4k', min: 2048, max: 4096 },
    { label: '4–8k', min: 4096, max: 8192 },
    { label: '8–16k', min: 8192, max: 16384 },
    { label: '16–32k', min: 16384, max: 32768 },
    { label: '32–64k', min: 32768, max: 65536 },
    { label: '64–128k', min: 65536, max: 131072 },
    { label: '≥128k', min: 131072, max: Infinity },
  ].map((b) => ({ ...b, count: 0 }))
  for (const r of rows) {
    if (r.prompt == null) continue
    const b = buckets.find((x) => r.prompt >= x.min && r.prompt < x.max) || buckets[buckets.length - 1]
    b.count += 1
  }
  return { mode: 'log', contextWindow: null, buckets }
}

function svgBars(buckets, width = 720) {
  const max = Math.max(1, ...buckets.map((b) => b.count))
  const rowH = 26
  const height = Math.max(40, buckets.length * rowH + 10)
  const labelW = 72
  const barW = width - labelW - 56
  return '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="prompt 规模分布">'
    + buckets.map((b, i) => {
      const y = 6 + i * rowH
      const w = (barW * b.count) / max
      return '<text x="0" y="' + (y + 13) + '" font-size="11" fill="var(--muted)">' + esc(b.label) + '</text>'
        + '<rect x="' + labelW + '" y="' + y + '" width="' + Math.max(1, w).toFixed(1) + '" height="16" rx="3" fill="#6366f1"/>'
        + '<text x="' + (labelW + w + 6).toFixed(1) + '" y="' + (y + 13) + '" font-size="11" fill="var(--muted)">' + b.count + ' 次</text>'
    }).join('') + '</svg>'
}

/** Round a positive value up to a 1/2/5 × 10^n axis maximum. */
function niceCeil(v) {
  if (!(v > 0)) return 1
  const exp = Math.floor(Math.log10(v))
  const base = Math.pow(10, exp)
  const f = v / base
  const step = f <= 1 ? 1 : (f <= 2 ? 2 : (f <= 5 ? 5 : 10))
  return step * base
}

/** Two independent throughput series.
 *
 *  prefill and decode differ by an order of magnitude (hundreds–thousands t/s
 *  vs tens), so each keeps its OWN y domain — a shared axis would flatten
 *  decode onto the baseline and hide its variation.  A point is emitted only
 *  when both numerator and denominator exist and are positive: canceled /
 *  timed-out / errored requests and missing fields never become a 0 that also
 *  drags the axis down. */
function throughputSeries(rows) {
  const prefill = []
  const decode = []
  let skipped = 0
  for (const r of rows) {
    if (r.status === 'cancel' || r.status === 'timeout' || r.status === 'error') { skipped += 1; continue }
    if (r.fresh != null && r.fresh > 0 && r.prefillMs != null && r.prefillMs > 0) {
      // prefillMs covers only the NEW tokens (llama.cpp prompt eval time), so
      // the numerator must be prompt_n — dividing the whole prompt by it
      // inflated cached requests to hundreds of thousands of t/s.
      prefill.push({
        t: r.start, v: r.fresh / (r.prefillMs / 1000),
        tokens: r.fresh, ms: r.prefillMs, tokLabel: '新算', row: r,
      })
    }
    if (r.completionTokens != null && r.completionTokens > 0 && r.decodeMs != null && r.decodeMs > 0) {
      decode.push({
        t: r.start, v: r.completionTokens / (r.decodeMs / 1000),
        tokens: r.completionTokens, ms: r.decodeMs, tokLabel: '输出', row: r,
      })
    }
  }
  return { prefill, decode, skipped }
}

/** Axis for one throughput panel — fully dynamic, per series.
 *
 *  Ticks are 1/2/5 × 10^n; the top tick is the multiple of the step ABOVE the
 *  one holding the peak, so the peak always sits inside the last cell with a
 *  full step of headroom instead of touching the frame.  Aiming the step at
 *  peak/5 keeps the curve readable when the peak is tiny — the domain never
 *  collapses into one or two gridlines. */
function throughputAxis(points) {
  const peak = Math.max(...points.map((p) => p.v))
  const step = niceCeil(peak / 5)
  let yMax = step * (Math.ceil(peak / step) + 1)
  if (yMax / step < 3) yMax = step * 3
  return { peak, step, yMax }
}

function throughputPanel(points, cfg) {
  const { x0, x1, sx, top, panelH, width, padL, padR, color, label, axis } = cfg
  const out = []
  out.push('<text x="' + padL + '" y="' + (top - 6) + '" font-size="11" font-weight="600" fill="' + color + '">'
    + esc(label) + '</text>')
  if (!points.length) {
    out.push('<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + (top + panelH) + '" y2="' + (top + panelH)
      + '" stroke="var(--grid)"/>')
    out.push('<text x="' + (padL + 8) + '" y="' + (top + panelH / 2) + '" font-size="11" fill="var(--muted)">无有效数据</text>')
    return out.join('')
  }
  const yMax = axis.yMax
  const fmtTick = (v) => (axis.step < 1 ? String(Math.round(v * 100) / 100) : fmtInt(v))
  const sy = (v) => top + panelH - (Math.max(0, Math.min(yMax, v)) / yMax) * panelH
  for (let v = 0; v <= yMax + 1e-9; v += axis.step) {
    const y = sy(v)
    out.push('<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1)
      + '" stroke="var(--grid)"' + (v === 0 ? '' : ' stroke-dasharray="2 4"') + '/>')
    out.push('<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1)
      + '" text-anchor="end" font-size="10" fill="var(--muted)">' + fmtTick(v) + '</text>')
  }
  out.push('<polyline fill="none" stroke="' + color + '" stroke-width="1.8" opacity="0.85" points="'
    + points.map((p) => sx(p.t).toFixed(1) + ',' + sy(p.v).toFixed(1)).join(' ') + '"/>')
  for (const p of points) {
    const tip = timeOnly(new Date(p.t).toISOString()) + ' · ' + label.replace(' t/s', '') + ' ' + p.v.toFixed(1) + ' t/s'
      + '（' + fmtInt(p.tokens) + ' ' + p.tokLabel + ' tok / ' + fmtSec(p.ms) + '）'
      + '\n' + p.row.purposeLabel + ' · ' + p.row.requestId
    out.push('<circle cx="' + sx(p.t).toFixed(1) + '" cy="' + sy(p.v).toFixed(1) + '" r="2.6" fill="' + color
      + '" stroke="var(--panel)" stroke-width="1"><title>' + esc(tip) + '</title></circle>')
  }
  out.push('<text x="' + (width - padR) + '" y="' + (top + 10) + '" text-anchor="end" font-size="10" fill="var(--muted)">'
    + 'peak ' + axis.peak.toFixed(0) + ' t/s · ' + points.length + ' 点</text>')
  return out.join('')
}

function svgThroughput(rows, width = 960) {
  const series = throughputSeries(rows)
  const all = [...series.prefill, ...series.decode]
  if (!all.length) return '<p class="empty">无吞吐数据（没有同时具备 token 数与耗时的主请求）</p>'
  const padL = 66, padR = 18, padT = 18, padB = 30, gap = 26, panelH = 118
  const height = padT + panelH + gap + panelH + padB
  const xMin = Math.min(...all.map((p) => p.t)), xMax = Math.max(...all.map((p) => p.t))
  const sx = (x) => padL + (xMax === xMin ? 0 : ((x - xMin) / (xMax - xMin)) * (width - padL - padR))
  const top1 = padT
  const top2 = padT + panelH + gap
  const axisPrefill = throughputAxis(series.prefill)
  const axisDecode = throughputAxis(series.decode)
  const panels = throughputPanel(series.prefill, {
    x0: xMin, x1: xMax, sx, top: top1, panelH, width, padL, padR, color: '#16a34a', label: 'prefill t/s',
    axis: axisPrefill,
  }) + throughputPanel(series.decode, {
    x0: xMin, x1: xMax, sx, top: top2, panelH, width, padL, padR, color: '#2563eb', label: 'decode t/s',
    axis: axisDecode,
  })
  const ticks = [0, 0.5, 1].map((f) => {
    const t = xMin + (xMax - xMin) * f
    return '<text x="' + sx(t).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="'
      + (f === 0 ? 'start' : (f === 1 ? 'end' : 'middle')) + '" font-size="10" fill="var(--muted)">'
      + esc(timeOnly(new Date(t).toISOString())) + '</text>'
  }).join('')
  const axisText = (axis) => (axis.step < 1
    ? (Math.round(axis.yMax * 100) / 100)
    : fmtInt(axis.yMax)) + '（步长 ' + (axis.step < 1 ? (Math.round(axis.step * 100) / 100) : fmtInt(axis.step)) + '）'
  const axisNote = '纵轴按各序列峰值动态取 1/2/5 取整刻度：prefill 0–' + axisText(axisPrefill)
    + '、decode 0–' + axisText(axisDecode) + '；峰值均低于顶端且至少留一格余量，未裁剪任何点。'
  const skippedNote = (series.skipped
    ? '已排除 ' + series.skipped + ' 条取消/超时/错误请求；'
    : '') + 'prefill = 新算 token（prompt_n）÷ prefill 耗时，decode = 输出 token ÷ decode 耗时；缺失或非正值的点不参与缩放。'
  return '<div class="legend"><span class="swatch" style="background:#16a34a"></span>prefill t/s'
    + '<span class="swatch" style="background:#2563eb"></span>decode t/s'
    + '<span>两个纵轴独立，各自按峰值动态取整</span></div>'
    + '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="prefill 与 decode 吞吐时序">'
    + panels + ticks + '</svg>'
    + '<div class="sub">' + esc(axisNote) + '<br>' + esc(skippedNote)
    + '曲线点按请求开始时间排列，悬停可看精确数值与对应 requestId。</div>'
}

/** Integer-tick y-axis for small counts (checkpoint totals), with headroom. */
function countAxis(points) {
  const peak = points.length ? Math.max(...points.map((p) => p.v)) : 0
  const step = peak <= 10 ? 1 : niceCeil(peak / 5)
  const yMax = Math.max(step, step * (Math.ceil(peak / step) + 1))
  return { peak, step, yMax }
}

/** Context size vs checkpoint count over time — one panel, two y-axes.
 *
 *  Left axis: each request's prompt size (server token coordinates).  Right
 *  axis: the KV-cache checkpoint-set size over time, from ctx-state records.
 *  Checkpoints are server-level state, so the count series is scoped to this
 *  session's time window; the point at the window start carries the count
 *  inherited from before the session.  Returns '' when there is nothing to plot
 *  so the caller can skip the section entirely. */
function svgCtxGrowth(rows, ctxRecords, width = 960) {
  const ctxPts = rows
    .filter((r) => r.prompt != null && r.prompt > 0 && Number.isFinite(r.start))
    .map((r) => ({ t: r.start, v: r.prompt, row: r }))
    .sort((a, b) => a.t - b.t)
  const states = (Array.isArray(ctxRecords) ? ctxRecords : [])
    .filter((r) => r && r.kind === 'ctx-state' && Array.isArray(r.positions) && Number.isFinite(r.time))
    .map((r) => ({ t: r.time, n: ctxPositions(r.positions).length }))
    .sort((a, b) => a.t - b.t)
  const hasCtxData = states.length > 0
  const starts = rows.map((r) => r.start).filter(Number.isFinite)
  const ends = rows.map((r) => (Date.parse(r.endedAt) || r.start)).filter(Number.isFinite)
  const sessionStart = starts.length ? Math.min(...starts) : (states.length ? states[0].t : NaN)
  const sessionEnd = ends.length ? Math.max(...ends) : (states.length ? states[states.length - 1].t : NaN)
  let ckPts = []
  if (hasCtxData && Number.isFinite(sessionStart) && Number.isFinite(sessionEnd)) {
    let inherited = 0
    for (const s of states) {
      if (s.t <= sessionStart) inherited = s.n
      else break
    }
    ckPts.push({ t: sessionStart, v: inherited })
    for (const s of states) {
      if (s.t > sessionStart && s.t <= sessionEnd) ckPts.push({ t: s.t, v: s.n })
    }
  }
  if (!ctxPts.length && !ckPts.length) return ''
  const all = [...ctxPts, ...ckPts]
  const xMin = Math.min(...all.map((p) => p.t))
  const xMax = Math.max(...all.map((p) => p.t))
  const padL = 66, padR = 56, padT = 20, padB = 30, panelH = 200
  const height = padT + panelH + padB
  const sx = (x) => padL + (xMax === xMin ? 0 : ((x - xMin) / (xMax - xMin)) * (width - padL - padR))
  const ctxAxis = throughputAxis(ctxPts.length ? ctxPts : [{ v: 1 }])
  const ckAxis = countAxis(ckPts)
  const syCtx = (v) => padT + panelH - (Math.max(0, Math.min(ctxAxis.yMax, v)) / ctxAxis.yMax) * panelH
  const syCk = (v) => padT + panelH - (Math.max(0, Math.min(ckAxis.yMax, v)) / ckAxis.yMax) * panelH
  const out = []
  for (let v = 0; v <= ctxAxis.yMax + 1e-9; v += ctxAxis.step) {
    const y = syCtx(v)
    out.push('<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1)
      + '" stroke="var(--grid)"' + (v === 0 ? '' : ' stroke-dasharray="2 4"') + '/>')
    out.push('<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1)
      + '" text-anchor="end" font-size="10" fill="#2563eb">' + fmtInt(v) + '</text>')
  }
  for (let v = 0; v <= ckAxis.yMax + 1e-9; v += ckAxis.step) {
    const y = syCk(v)
    out.push('<text x="' + (width - padR + 8) + '" y="' + (y + 3.5).toFixed(1)
      + '" text-anchor="start" font-size="10" fill="#d97706">' + v + '</text>')
  }
  if (ctxPts.length) {
    out.push('<polyline fill="none" stroke="#2563eb" stroke-width="1.8" opacity="0.9" points="'
      + ctxPts.map((p) => sx(p.t).toFixed(1) + ',' + syCtx(p.v).toFixed(1)).join(' ') + '"/>')
    for (const p of ctxPts) {
      const tip = timeOnly(new Date(p.t).toISOString()) + ' · 上下文 ' + fmtInt(p.v) + ' tok'
        + '\n' + p.row.purposeLabel + ' · ' + p.row.requestId
      out.push('<circle cx="' + sx(p.t).toFixed(1) + '" cy="' + syCtx(p.v).toFixed(1) + '" r="2.4" fill="#2563eb"'
        + ' stroke="var(--panel)" stroke-width="1"><title>' + esc(tip) + '</title></circle>')
    }
  }
  if (ckPts.length) {
    out.push('<polyline fill="none" stroke="#d97706" stroke-width="1.8" opacity="0.9" points="'
      + ckPts.map((p) => sx(p.t).toFixed(1) + ',' + syCk(p.v).toFixed(1)).join(' ') + '"/>')
    for (const p of ckPts) {
      out.push('<circle cx="' + sx(p.t).toFixed(1) + '" cy="' + syCk(p.v).toFixed(1) + '" r="2.4" fill="#d97706"'
        + ' stroke="var(--panel)" stroke-width="1"><title>'
        + esc(timeOnly(new Date(p.t).toISOString()) + ' · 检查点 ' + p.v + ' 个') + '</title></circle>')
    }
  }
  const ticks = [0, 0.5, 1].map((f) => {
    const t = xMin + (xMax - xMin) * f
    return '<text x="' + sx(t).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="'
      + (f === 0 ? 'start' : (f === 1 ? 'end' : 'middle')) + '" font-size="10" fill="var(--muted)">'
      + esc(timeOnly(new Date(t).toISOString())) + '</text>'
  }).join('')
  const legend = '<div class="legend"><span class="swatch" style="background:#2563eb"></span>上下文 prompt tokens（左轴）'
    + '<span class="swatch" style="background:#d97706"></span>检查点数量（右轴）'
    + '<span>检查点为服务器级 KV 缓存状态，按本会话时间窗截取</span></div>'
  const note = '上下文 = 每条请求的 prompt tokens；检查点数量 = ctx-state 记录的 KV 缓存检查点个数，'
    + '窗口起点为该会话开始前的存量。'
    + (hasCtxData ? '' : ' 当前无 ctx-state 记录（未开启 -lv 4 或无检查点变动），仅显示上下文曲线。')
  return legend
    + '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="上下文与检查点随时间变化">'
    + out.join('') + ticks + '</svg>'
    + '<div class="sub">' + esc(note) + '</div>'
}

/** Checkpoint positions over time, on the SAME token scale as the context curve.
 *
 *  Each KV-cache checkpoint becomes one dot at (the ctx-state's time, its token
 *  position); the blue context curve is overlaid so coverage is directly
 *  comparable — a dot on the curve means the context is reusable from there, a
 *  dot well below means fresh tokens beyond the last checkpoint.  Dots are small
 *  and translucent so the dense set reads as a band rather than noise.  Returns
 *  '' when there is nothing to plot. */
function svgCtxPositions(rows, ctxRecords, width = 960) {
  const ctxPts = rows
    .filter((r) => r.prompt != null && r.prompt > 0 && Number.isFinite(r.start))
    .map((r) => ({ t: r.start, v: r.prompt, row: r }))
    .sort((a, b) => a.t - b.t)
  const starts = rows.map((r) => r.start).filter(Number.isFinite)
  const ends = rows.map((r) => (Date.parse(r.endedAt) || r.start)).filter(Number.isFinite)
  const sessionStart = starts.length ? Math.min(...starts) : NaN
  const sessionEnd = ends.length ? Math.max(...ends) : NaN
  const ckPts = []
  for (const r of (Array.isArray(ctxRecords) ? ctxRecords : [])) {
    if (!r || r.kind !== 'ctx-state' || !Array.isArray(r.positions) || !Number.isFinite(r.time)) continue
    if (Number.isFinite(sessionStart) && Number.isFinite(sessionEnd)
      && (r.time < sessionStart || r.time > sessionEnd)) continue
    const det = new Map()
    if (Array.isArray(r.detail)) {
      for (const d of r.detail) if (d && Number.isFinite(d.pos)) det.set(d.pos, d)
    }
    for (const pos of ctxPositions(r.positions)) {
      const d = det.get(pos) || {}
      ckPts.push({ t: r.time, v: pos, nTokens: d.nTokens, sizeMiB: d.sizeMiB })
    }
  }
  ckPts.sort((a, b) => a.t - b.t)
  if (!ctxPts.length && !ckPts.length) return ''
  // Nearest request's prompt ≈ the context length at that moment (for %-of-context).
  const ctxLenAt = (t) => {
    let best = null
    let bestD = Infinity
    for (const p of ctxPts) {
      const d = Math.abs(p.t - t)
      if (d < bestD) { bestD = d; best = p.v }
    }
    return best
  }
  const all = [...ctxPts, ...ckPts]
  const xMin = Math.min(...all.map((p) => p.t))
  const xMax = Math.max(...all.map((p) => p.t))
  const padL = 66, padR = 18, padT = 20, padB = 30, panelH = 230
  const height = padT + panelH + padB
  const sx = (x) => padL + (xMax === xMin ? 0 : ((x - xMin) / (xMax - xMin)) * (width - padL - padR))
  const ax = throughputAxis(all)
  const sy = (v) => padT + panelH - (Math.max(0, Math.min(ax.yMax, v)) / ax.yMax) * panelH
  const out = []
  for (let v = 0; v <= ax.yMax + 1e-9; v += ax.step) {
    const y = sy(v)
    out.push('<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1)
      + '" stroke="var(--grid)"' + (v === 0 ? '' : ' stroke-dasharray="2 4"') + '/>')
    out.push('<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1)
      + '" text-anchor="end" font-size="10" fill="var(--muted)">' + fmtInt(v) + '</text>')
  }
  // Checkpoint dots first (background band), context curve drawn on top.
  for (const p of ckPts) {
    const ctxLen = ctxLenAt(p.t)
    const pct = ctxLen ? (p.v / ctxLen) * 100 : null
    const tip = timeOnly(new Date(p.t).toISOString())
      + '\n检查点位置 ' + fmtInt(p.v) + ' tok'
      + (p.nTokens != null ? ' · nTokens ' + fmtInt(p.nTokens) : '')
      + (pct != null ? ' · 占上下文 ' + fmtPct(pct) : '')
      + (p.sizeMiB != null ? ' · ' + Number(p.sizeMiB).toFixed(1) + ' MiB' : '')
    out.push('<circle cx="' + sx(p.t).toFixed(1) + '" cy="' + sy(p.v).toFixed(1) + '" r="1.5" fill="#d97706"'
      + ' opacity="0.45"><title>' + esc(tip) + '</title></circle>')
  }
  if (ctxPts.length) {
    out.push('<polyline fill="none" stroke="#2563eb" stroke-width="1.8" opacity="0.9" points="'
      + ctxPts.map((p) => sx(p.t).toFixed(1) + ',' + sy(p.v).toFixed(1)).join(' ') + '"/>')
    for (const p of ctxPts) {
      const tip = timeOnly(new Date(p.t).toISOString()) + ' · 上下文 ' + fmtInt(p.v) + ' tok'
        + '\n' + p.row.purposeLabel + ' · ' + p.row.requestId
      out.push('<circle cx="' + sx(p.t).toFixed(1) + '" cy="' + sy(p.v).toFixed(1) + '" r="2.4" fill="#2563eb"'
        + ' stroke="var(--panel)" stroke-width="1"><title>' + esc(tip) + '</title></circle>')
    }
  }
  const ticks = [0, 0.5, 1].map((f) => {
    const t = xMin + (xMax - xMin) * f
    return '<text x="' + sx(t).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="'
      + (f === 0 ? 'start' : (f === 1 ? 'end' : 'middle')) + '" font-size="10" fill="var(--muted)">'
      + esc(timeOnly(new Date(t).toISOString())) + '</text>'
  }).join('')
  const legend = '<div class="legend"><span class="swatch" style="background:#2563eb"></span>上下文 prompt tokens'
    + '<span class="swatch" style="background:#d97706"></span>检查点位置（token，与上下文同刻度）'
    + '<span>每个橙点 = 一个 KV 缓存检查点，悬停看位置 / nTokens / 占上下文%</span></div>'
  const note = '蓝线 = 每条请求的 prompt tokens；橙点 = 各 ctx-state 时刻的 KV 缓存检查点位置，与上下文用同一 token 刻度。'
    + '橙点贴近蓝线 = 该处上下文可复用；明显偏低 = 检查点落后于上下文。占上下文% = 检查点位置 ÷ 最近请求 prompt。'
    + (ckPts.length ? '' : ' 当前无检查点位置数据。')
  return legend
    + '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="检查点位置与上下文（同刻度）">'
    + out.join('') + ticks + '</svg>'
    + '<div class="sub">' + esc(note) + '</div>'
}

/** Section 8 wrapper: a toggle between the checkpoint-count view and the
 *  checkpoint-position view (same token scale as the context curve).  Falls back
 *  to the plain count/context chart when there are no checkpoints to plot. */
function ctxGrowthSectionHtml(rows, ctxRecords) {
  const countHtml = svgCtxGrowth(rows, ctxRecords)
  const hasCk = (Array.isArray(ctxRecords) ? ctxRecords : []).some(
    (r) => r && r.kind === 'ctx-state' && Array.isArray(r.positions) && ctxPositions(r.positions).length > 0)
  if (!hasCk) return countHtml
  const posHtml = svgCtxPositions(rows, ctxRecords)
  if (!posHtml) return countHtml
  return '<div class="ctx-toggle" role="tablist" aria-label="检查点视图切换">'
    + '<button id="ctxTabPos" class="ctx-tab active" type="button" role="tab">检查点位置</button>'
    + '<button id="ctxTabCount" class="ctx-tab" type="button" role="tab">检查点个数</button>'
    + '</div>'
    + '<div id="ctxViewPos">' + posHtml + '</div>'
    + '<div id="ctxViewCount" style="display:none">' + countHtml + '</div>'
}

function summaryHtml(summary) {
  const cards = [
    ['请求数', String(summary.count)],
    ['算术平均命中率', fmtPct(summary.arithmetic * 100)],
    ['Token 加权命中率', fmtPct(summary.weighted * 100)],
    ['0 命中请求', String(summary.zero)],
    ['投机解码平均接受率',
      summary.draftRate == null ? '—' : fmtPct(summary.draftRate * 100),
      summary.draftRate == null
        ? '无投机解码数据（日志缺 draft_n / draft_n_accepted）'
        : '按 token 加权 · 覆盖 ' + summary.draftRequests + ' 条请求 · ' + fmtInt(summary.draftTokens) + ' draft tokens'],
    ['auto-review prefill 占比', fmtPct((summary.autoPrefillShare || 0) * 100)],
    ['可避免 prefill', fmtSec(summary.avoidablePrefillMs)],
    ['压缩重复全量', String(summary.duplicateCompactions)],
  ]
  if (summary.ctxRecordCount > 0) {
    let note
    if (summary.ctxJoinGapCount > 0) {
      note = '按 positionsBefore 中 ≤ promptTokens 的最近点 · ' + summary.ctxJoinGapCount + ' 条压缩请求'
    } else if (summary.ctxJoinedCount > 0) {
      note = '已 join 压缩请求，但 positionsBefore 中没有 ≤ promptTokens 的检查点'
    } else if (summary.ctxCompactionCount > 0) {
      note = '有压缩请求，但未匹配到 ctx-check'
    } else {
      note = '本批有 ctx 记录，但没有压缩请求可 join'
    }
    cards.push([
      '压缩离最近 ctx 平均距离',
      summary.ctxGapAvg == null ? '—' : fmtInt(Math.round(summary.ctxGapAvg)) + ' tok',
      note,
    ])
  }
  return cards.map(([k, v, s]) => '<div class="card"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div>'
    + (s ? '<div class="s">' + esc(s) + '</div>' : '') + '</div>').join('')
}

function calloutHtml(model) {
  const out = []
  const mainZeros = model.rows.filter((r) => r.purpose === 'normal' && r.cached === 0 && r.status !== 'cancel')
  if (mainZeros.length) {
    const cold = mainZeros.filter((r) => r.reasonCode === 'cold-start').length
    const explained = mainZeros.filter((r) => r.reasonCode === 'prune' || r.reasonCode === 'compaction'
      || r.reasonCode === 'post-compaction-prefill').length
    const serverMissCount = mainZeros.filter((r) => r.reasonCode === 'server-cache-miss').length
    const rest = mainZeros.length - cold - explained - serverMissCount
    out.push('<div class="callout info"><b>主请求 0 命中 ' + mainZeros.length + ' 次：冷启动 ' + cold
      + '，事件后重算 ' + explained + '，候选未复用 ' + serverMissCount + '，待查 ' + rest + '</b><br>'
      + mainZeros.map((r) => esc(timeOnly(displayIso(r))) + ' → ' + esc(r.reasonLabel)).join('；') + '</div>')
  }
  const pruneZeros = model.rows.filter((r) => r.reasonCode === 'prune')
  if (pruneZeros.length) {
    out.push('<div class="callout warn"><b>主请求 0 命中：' + pruneZeros.length + ' 次由 prune 触发</b><br>'
      + pruneZeros.map((r) => esc(timeOnly(displayIso(r))) + '（' + esc(r.reasonDetail) + '）').join('；')
      + '</div>')
  }
  const compZeros = model.rows.filter((r) => r.reasonCode === 'compaction')
  if (compZeros.length) {
    out.push('<div class="callout warn"><b>主请求 0 命中：' + compZeros.length + ' 次由压缩后上下文重写触发</b><br>'
      + compZeros.map((r) => esc(timeOnly(displayIso(r)))).join('；') + '</div>')
  }
  const postCompZeros = model.rows.filter((r) => r.reasonCode === 'post-compaction-prefill')
  if (postCompZeros.length) {
    out.push('<div class="callout info"><b>主请求 0 命中：' + postCompZeros.length + ' 次为压缩后首次 prefill（预期）</b><br>'
      + postCompZeros.map((r) => esc(timeOnly(displayIso(r)))).join('；')
      + '<br>压缩重写了上下文，首个主请求必须全量 prefill 新前缀（检查点 + 保留尾巴），0 复用属正常，不计入待查。</div>')
  }
  const serverMiss = model.rows.filter((r) => r.reasonCode === 'server-cache-miss')
  if (serverMiss.length) {
    out.push('<div class="callout warn"><b>主请求 0 命中：' + serverMiss.length
      + ' 次服务端已找到相似缓存仍全量重算</b><br>'
      + serverMiss.map((r) => esc(timeOnly(displayIso(r))) + '（' + esc(r.reasonDetail) + '，prefill ' + fmtSec(r.prefillMs) + '）').join('；')
      + '<br>现有日志只能证明“候选存在但未被复用”，无法区分还原失败、n_past 归零或客户端请求变更；要定论需服务端更高日志级别。</div>')
  }
  const dup = model.rows.filter((r) => r.duplicateCompaction)
  if (dup.length) {
    out.push('<div class="callout bad"><b>异常：压缩重复全量</b><br>'
      + dup.map((r) => esc(timeOnly(displayIso(r))) + ' 与上一次压缩同为 ' + fmtInt(r.prompt) + ' tokens，仍 0 命中，prefill ' + fmtSec(r.prefillMs)).join('；')
      + '</div>')
  }
  if (model.summary.autoReviewCount) {
    const completed = model.rows.filter((r) => r.purpose === 'auto-review' && r.status !== 'cancel').length
    const canceled = model.rows.filter((r) => r.purpose === 'auto-review' && r.status === 'cancel').length
    out.push('<div class="callout info"><b>自动审阅开销：' + fmtSec(model.summary.autoReviewPrefillMs)
      + ' prefill，占全部 prefill ' + fmtPct((model.summary.autoPrefillShare || 0) * 100)
      + '</b><br>审阅请求 ' + model.summary.autoReviewCount + ' 次：' + completed + ' 次完成且全部 0 命中'
      + (canceled ? '，另 ' + canceled + ' 次取消' : '') + '；这是额外请求开销，不等于主前缀被改写。</div>')
  }
  if (model.summary.unknownZeros) {
    out.push('<div class="callout"><b>仍有 ' + model.summary.unknownZeros + ' 条 0 命中未自动归因</b>：已在表中标为“待查”，请结合事件/请求日志核对。</div>')
  }
  return out.join('')
}

function purposeTable(aggs) {
  return '<table class="compact"><thead><tr><th>用途</th><th>请求</th><th>prompt</th><th>cache_n</th><th>prompt_n</th>'
    + '<th>算术平均</th><th>token 加权</th><th>prefill</th><th>prefill 占比</th><th>总耗时占比</th><th>0 命中</th></tr></thead><tbody>'
    + aggs.map((a) => '<tr><td><span class="dot" style="background:' + a.color + '"></span>' + esc(a.label) + '</td>'
      + '<td>' + a.count + '</td><td>' + fmtInt(a.prompt) + '</td><td>' + fmtInt(a.cached) + '</td><td>' + fmtInt(a.fresh) + '</td>'
      + '<td>' + (a.arithmetic == null ? '-' : fmtPct(a.arithmetic * 100)) + '</td>'
      + '<td>' + (a.weighted == null ? '-' : fmtPct(a.weighted * 100)) + '</td>'
      + '<td>' + fmtSec(a.prefillMs) + '</td><td>' + fmtPct((a.prefillShare || 0) * 100) + '</td>'
      + '<td>' + fmtPct((a.timeShare || 0) * 100) + '</td><td class="' + (a.zero ? 'bad' : '') + '">' + a.zero + '</td></tr>').join('')
    + '</tbody></table>'
}

function wasteTable(rows) {
  const top = [...rows].filter((r) => r.wastedPrefillMs > 0).sort((a, b) => b.wastedPrefillMs - a.wastedPrefillMs).slice(0, 10)
  if (!top.length) return '<p class="empty">没有零命中的可计成本请求</p>'
  return '<table class="compact"><thead><tr><th>#</th><th>完成时间</th><th>用途</th><th>原因</th><th>wastedTokens</th><th>wastedPrefillMs</th><th>可避免</th></tr></thead><tbody>'
    + top.map((r, i) => '<tr><td>' + (i + 1) + '</td><td>' + esc(timeOnly(displayIso(r))) + '</td>'
      + '<td><span class="dot" style="background:' + r.purposeColor + '"></span>' + esc(r.purposeLabel) + '</td>'
      + '<td>' + esc(r.reasonLabel) + '</td><td>' + fmtInt(r.wastedTokens) + '</td><td>' + fmtSec(r.wastedPrefillMs) + '</td>'
      + '<td>' + (r.avoidable ? '是' : '否/部分') + '</td></tr>').join('') + '</tbody></table>'
}

function diagnosticsTable(rows) {
  return '<details><summary>展开诊断字段（旧日志缺失显示 —）</summary><div class="table-wrap"><table class="compact">'
    + '<thead><tr><th>完成时间</th><th>requestId</th><th>promptPrefixHash</th><th>toolSchemaHash</th><th>lcpTokens</th><th>fSim</th><th>fKeep</th><th>cachePrompt</th><th>maxTokens</th></tr></thead><tbody>'
    + rows.map((r) => '<tr><td>' + esc(timeOnly(displayIso(r))) + '</td><td title="' + esc(r.requestId) + '">' + esc(r.shortId) + '</td>'
      + '<td>' + esc(r.diagnostics.promptPrefixHash || '—') + '</td><td>' + esc(r.diagnostics.toolSchemaHash || '—') + '</td>'
      + '<td>' + (r.diagnostics.lcpTokens == null ? '—' : fmtInt(r.diagnostics.lcpTokens)) + '</td>'
      + '<td>' + (r.diagnostics.fSim == null ? '—' : r.diagnostics.fSim.toFixed(3)) + '</td>'
      + '<td>' + (r.diagnostics.fKeep == null ? '—' : fmtRatio(r.diagnostics.fKeep)) + '</td>'
      + '<td>' + (r.diagnostics.cachePrompt == null ? '—' : (r.diagnostics.cachePrompt ? 'true' : 'false')) + '</td>'
      + '<td>' + (r.diagnostics.maxTokens == null ? '—' : fmtInt(r.diagnostics.maxTokens)) + '</td></tr>').join('')
    + '</tbody></table></div></details>'
}

function requestTable(rows) {
  return '<div class="table-wrap"><table id="reqTable"><thead><tr>'
    + '<th>完成时间</th><th>requestId</th><th>用途</th><th>prompt</th><th>cache_n</th><th>prompt_n</th><th>prefill</th>'
    + '<th>命中率</th><th>状态</th><th>未命中原因</th><th>浪费 prefill</th><th>标记</th></tr></thead><tbody>'
    + rows.map((r) => {
      const zero = r.cached === 0 && r.status !== 'cancel'
      const flags = []
      if (r.duplicateCompaction) flags.push('重复压缩')
      if (r.reasonCode === 'prune') flags.push('prune 重算')
      if (r.reasonCode === 'compaction') flags.push('压缩重写')
      if (r.reasonCode === 'post-compaction-prefill') flags.push('压缩后首次prefill')
      if (r.status === 'cancel') flags.push('取消')
      return '<tr class="req-row' + (zero ? ' zero' : '') + (r.status === 'cancel' ? ' canceled' : '') + '"'
        + ' data-session="' + esc(r.session) + '" data-purpose="' + esc(r.purpose) + '"'
        + ' data-status="' + esc(r.status) + '" data-reason="' + esc(r.reasonCode) + '"'
        + ' data-start="' + r.start + '" data-zero="' + (zero ? '1' : '0') + '" data-anomaly="' + (r.anomaly ? '1' : '0') + '"'
        + '>'
        + '<td class="nowrap">' + esc(localStamp(displayIso(r))) + '</td>'
        + '<td class="mono" title="' + esc(r.requestId) + '">' + esc(r.shortId) + '</td>'
        + '<td><span class="dot" style="background:' + r.purposeColor + '"></span>' + esc(r.purposeLabel) + '</td>'
        + '<td class="num">' + fmtInt(r.prompt) + '</td><td class="num">' + fmtInt(r.cached) + '</td><td class="num">' + fmtInt(r.fresh) + '</td>'
        + '<td class="num">' + fmtSec(r.prefillMs) + '</td>'
        + '<td class="num ' + (zero ? 'bad' : (r.hitPct != null && r.hitPct >= 80 ? 'good' : '')) + '">' + (r.hitPct == null ? '—' : fmtPct(r.hitPct)) + '</td>'
        + '<td>' + esc(r.statusLabel) + '</td>'
        + '<td title="' + esc(r.reasonDetail) + '"><span class="reason ' + esc(r.reasonCode) + '">' + esc(r.reasonLabel) + '</span></td>'
        + '<td class="num">' + (r.wastedPrefillMs ? fmtSec(r.wastedPrefillMs) : '—') + '</td>'
        + '<td>' + flags.map((f) => '<span class="badge ' + (f === '重复压缩' ? 'bad' : 'warn') + '">' + esc(f) + '</span>').join(' ') + '</td></tr>'
    }).join('') + '</tbody></table></div>'
}

function filtersHtml(purposes) {
  return '<div class="filters">'
    + '<label>用途 <select id="fPurpose"><option value="">全部</option>' + purposes.map((p) => '<option value="' + esc(p) + '">' + esc(purposeMeta(p).label) + '</option>').join('') + '</select></label>'
    + '<label>状态 <select id="fStatus"><option value="">全部</option><option value="normal">正常</option><option value="cancel">取消</option><option value="error">错误</option><option value="timeout">超时</option></select></label>'
    + '<label>原因 <select id="fReason"><option value="">全部</option>'
    + Object.entries(REASON_LABEL).map(([k, v]) => '<option value="' + esc(k) + '">' + esc(v) + '</option>').join('')
    + '</select></label>'
    + '<label>起 <input id="fFrom" type="datetime-local" step="1"></label>'
    + '<label>止 <input id="fTo" type="datetime-local" step="1"></label>'
    + '<label class="check"><input id="fZero" type="checkbox"> 只看 0 命中</label>'
    + '<button id="fReset" type="button">重置</button>'
    + '<span id="fCount" class="muted"></span></div>'
}

function chartLegendHtml() {
  const purposes = Object.entries(PURPOSE_META).map(([k, v]) => '<span><span class="dot" style="background:' + v.color + '"></span>' + esc(v.label) + '</span>').join('')
  return '<div class="legend">' + purposes
    + '<span><span class="dot" style="background:#ef4444"></span>0 命中</span>'
    + '<span><span class="dot hollow"></span>取消</span>'
    + '<span><span class="marker prune"></span>prune</span>'
    + '<span><span class="marker comp"></span>压缩</span>'
    + '<span><span class="marker restart"></span>启动/重启</span>'
    + '<span><span class="marker model"></span>模型切换</span></div>'
}

function htmlStyle() {
  return `
:root{
  --bg:#f4f7fb;--panel:#ffffff;--panel2:#f8fafc;--text:#0f172a;--muted:#475569;
  --border:#dbe3ef;--grid:#e2e8f0;--accent:#2563eb;--good:#15803d;--bad:#dc2626;
  --warn:#b45309;--shadow:0 8px 24px rgba(15,23,42,.06)
}
@media (prefers-color-scheme:dark){
  :root{--bg:#0b1020;--panel:#121a2b;--panel2:#172033;--text:#e5edf9;--muted:#b6c2d6;
    --border:#2a3852;--grid:#26344d;--accent:#7aa2ff;--good:#4ade80;--bad:#fb7185;
    --warn:#fbbf24;--shadow:0 8px 24px rgba(0,0,0,.3)}
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1220px;margin:0 auto;padding:24px 18px 40px}
h1{font-size:24px;margin:0 0 4px;letter-spacing:-.02em}
h2{font-size:16px;margin:0 0 10px}
.sub{color:var(--muted);font-size:12px;margin-bottom:18px;overflow-wrap:anywhere}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:16px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow)}
.card .k{font-size:11px;color:var(--muted)}.card .v{font-size:20px;font-weight:700;margin-top:3px}
.card .s{font-size:10px;color:var(--muted);margin-top:3px;line-height:1.35}
section{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:16px 18px;margin-bottom:16px;box-shadow:var(--shadow)}
.callout{border-left:4px solid var(--accent);background:var(--panel2);padding:10px 12px;border-radius:8px;margin:8px 0;font-size:13px}
.callout.warn{border-color:var(--warn)}.callout.bad{border-color:var(--bad)}.callout.info{border-color:var(--good)}
.legend{display:flex;flex-wrap:wrap;gap:12px;align-items:center;color:var(--muted);font-size:12px;margin:6px 0 8px}
.swatch,.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:middle}
.dot.hollow{background:transparent;border:2px solid var(--muted)}
.marker{display:inline-block;width:2px;height:12px;vertical-align:middle;margin-right:5px}
.marker.prune{background:#d97706}.marker.comp{background:#dc2626}.marker.restart{background:#16a34a}.marker.model{background:#7c3aed}
.chart-wrap{position:relative;width:100%;min-height:330px}
.chart-wrap svg{width:100%;height:auto;display:block}
#chartTooltip{position:absolute;pointer-events:none;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:7px 9px;font-size:12px;box-shadow:var(--shadow);display:none;z-index:5;max-width:320px}
.chart-controls{display:flex;gap:8px;align-items:center;margin-top:8px;color:var(--muted);font-size:12px;flex-wrap:wrap}
button{background:var(--panel2);border:1px solid var(--border);color:var(--text);border-radius:7px;padding:4px 10px;cursor:pointer}
button:hover{border-color:var(--accent)}
.ctx-toggle{display:flex;gap:6px;margin:2px 0 10px}
.ctx-tab{font-size:12px;padding:4px 12px}
.ctx-tab.active{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.filters{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:end;margin-bottom:10px;font-size:12px;color:var(--muted)}
.filters label{display:flex;flex-direction:column;gap:3px}
select,input[type=datetime-local]{background:var(--panel2);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:4px 6px;font:inherit}
input[type=checkbox]{accent-color:var(--accent)}
.table-wrap{overflow:auto;max-height:620px;border:1px solid var(--border);border-radius:9px}
table{border-collapse:collapse;width:100%;font-size:12px;min-width:980px}
th,td{padding:7px 8px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top;white-space:nowrap}
th{position:sticky;top:0;background:var(--panel2);z-index:2;font-weight:600;color:var(--muted)}
tbody tr:hover{background:var(--panel2)}
tbody tr.zero td{background:rgba(239,68,68,.055)}
tbody tr.canceled{opacity:.68}
.num{text-align:right;font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.nowrap{white-space:nowrap}.muted{color:var(--muted)}
.good{color:var(--good);font-weight:600}.bad{color:var(--bad);font-weight:600}
.reason{display:inline-block;padding:1px 6px;border-radius:999px;background:var(--panel2);border:1px solid var(--border);font-size:11px}
.reason.prune,.reason.compaction,.reason.unknown{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 45%,var(--border))}
.reason.auto-review{color:#b45309}.reason.canceled{color:var(--muted)}
.badge{display:inline-block;padding:1px 5px;border-radius:5px;font-size:10px;border:1px solid}
.badge.bad{color:var(--bad);border-color:var(--bad)}.badge.warn{color:var(--warn);border-color:var(--warn)}
table.compact{min-width:760px}
details{margin-top:10px}summary{cursor:pointer;color:var(--accent);font-size:12px;margin-bottom:8px}
.empty{color:var(--muted);font-size:13px}
footer{color:var(--muted);font-size:11px;text-align:center;margin:24px 0}
@media(max-width:640px){main{padding:14px 10px}section{padding:12px}.cards{grid-template-columns:1fr 1fr}}
`
}

function clientScript() {
  return `
(function(){
  const DATA=JSON.parse(document.getElementById('reportData').textContent);
  const NS='http://www.w3.org/2000/svg';
  const svg=document.getElementById('cacheChart');
  const tip=document.getElementById('chartTooltip');
  const wrap=document.getElementById('chartWrap');
  const W=960,H=360,padL=52,padR=18,padT=28,padB=34;
  const allTimes=[]; DATA.rows.forEach(r=>allTimes.push(r.start));
  DATA.events.forEach(e=>allTimes.push(e.time));
  let domain=[Math.min(...allTimes),Math.max(...allTimes)];
  if(!isFinite(domain[0])||!isFinite(domain[1])) return;
  if(domain[0]===domain[1]){domain[0]-=60000;domain[1]+=60000;}
  let view=[domain[0],domain[1]];
  const fmt=n=>n==null?'—':Number(n).toLocaleString('en-US');
  const pct=n=>n==null?'—':Number(n).toFixed(1)+'%';
  const tm=t=>{const d=new Date(t);return d.toLocaleTimeString('zh-CN',{hour12:false});};
  const color=p=>DATA.purposeColors[p]||'#64748b';
  function el(name,attrs){const e=document.createElementNS(NS,name);for(const k in attrs)e.setAttribute(k,attrs[k]);return e;}
  function showTip(ev,html){tip.innerHTML=html;tip.style.display='block';const r=wrap.getBoundingClientRect();let x=ev.clientX-r.left+12,y=ev.clientY-r.top+12;if(x+300>r.width)x=Math.max(4,r.width-310);tip.style.left=x+'px';tip.style.top=y+'px';}
  function hideTip(){tip.style.display='none';}
  function render(){
    while(svg.firstChild)svg.removeChild(svg.firstChild);
    const [x0,x1]=view;
    const sx=t=>padL+((t-x0)/Math.max(1,x1-x0))*(W-padL-padR);
    const sy=v=>H-padB-(Math.max(0,Math.min(100,v))/100)*(H-padT-padB);
    svg.setAttribute('viewBox','0 0 '+W+' '+H);
    for(const v of [0,25,50,75,100]){
      svg.appendChild(el('line',{x1:padL,x2:W-padR,y1:sy(v),y2:sy(v),stroke:'var(--grid)'}));
      const tx=el('text',{x:padL-8,y:sy(v)+4,'text-anchor':'end','font-size':10,fill:'var(--muted)'});tx.textContent=v+'%';svg.appendChild(tx);
    }
    for(let i=0;i<=5;i++){
      const t=x0+(x1-x0)*i/5, gx=sx(t);
      svg.appendChild(el('line',{x1:gx,x2:gx,y1:padT,y2:H-padB,stroke:'var(--grid)','stroke-dasharray':'2 5'}));
      const tx=el('text',{x:gx,y:H-padB+16,'text-anchor':i===0?'start':(i===5?'end':'middle'),'font-size':10,fill:'var(--muted)'});tx.textContent=tm(t);svg.appendChild(tx);
    }
    // compaction band
    const starts=DATA.events.filter(e=>e.type==='compaction-start'&&e.time>=x0&&e.time<=x1);
    const ends=DATA.events.filter(e=>e.type==='compaction-end'&&e.time>=x0&&e.time<=x1);
    for(const s of starts){
      const e=ends.find(x=>x.time>=s.time)||null;
      const xa=sx(s.time), xb=e?sx(e.time):W-padR;
      if(xb>xa)svg.appendChild(el('rect',{x:xa,y:padT,width:xb-xa,height:H-padT-padB,fill:'rgba(220,38,38,.08)'}));
      const tx=el('text',{x:xa+4,y:padT-8,'font-size':10,fill:'var(--bad)'});tx.textContent='压缩';svg.appendChild(tx);
    }
    // prune / restart / model / review markers
    for(const e of DATA.events){
      if(e.time<x0||e.time>x1)continue;
      const x=sx(e.time);
      if(e.type==='prune'){
        svg.appendChild(el('line',{x1:x,x2:x,y1:padT,y2:H-padB,stroke:'#d97706','stroke-width':1.4,'stroke-dasharray':'4 3'}));
        const tx=el('text',{x:x+3,y:padT+10,'font-size':9,fill:'#b45309'});tx.textContent=e.seq!=null?'#'+e.seq:'prune';svg.appendChild(tx);
      }else if(e.type==='restart'){
        svg.appendChild(el('line',{x1:x,x2:x,y1:padT,y2:H-padB,stroke:'#16a34a','stroke-width':1.5}));
        const tx=el('text',{x:x+3,y:padT+22,'font-size':9,fill:'#15803d'});tx.textContent='重启';svg.appendChild(tx);
      }else if(e.type==='model'){
        const p=el('path',{d:'M '+x+' '+(padT-4)+' l5 5 -5 5 -5 -5 Z',fill:'#7c3aed'});svg.appendChild(p);
      }else if(e.type==='review'){
        svg.appendChild(el('line',{x1:x,x2:x,y1:padT,y2:padT+6,stroke:'#d97706','stroke-width':1}));
      }else if(e.type==='cancel'){
        svg.appendChild(el('path',{d:'M '+(x-4)+' '+(padT+1)+' l8 8 M '+(x+4)+' '+(padT+1)+' l-8 8',stroke:'#64748b','stroke-width':1.8,fill:'none'}));
      }
      const hit=el('rect',{x:x-5,y:padT-4,width:10,height:H-padT-padB+8,fill:'transparent','data-kind':'event'});
      hit.style.cursor='help';
      hit.addEventListener('mouseenter',ev=>showTip(ev,'<b>'+e.label+'</b><br>'+tm(e.time)+(e.detail?'<br>'+e.detail:'')));
      hit.addEventListener('mouseleave',hideTip);svg.appendChild(hit);
    }
    // lines per purpose
    for(const p of Object.keys(DATA.purposeColors)){
      const pts=DATA.rows.filter(r=>r.purpose===p&&r.hitPct!=null&&r.start>=x0&&r.start<=x1).sort((a,b)=>a.start-b.start);
      if(pts.length>1){
        svg.appendChild(el('polyline',{fill:'none',stroke:color(p),'stroke-width':1.8,opacity:.75,points:pts.map(r=>sx(r.start)+','+sy(r.hitPct)).join(' ')}));
      }
    }
    // points
    for(const r of DATA.rows){
      if(r.start<x0||r.start>x1||r.hitPct==null)continue;
      const g=el('g',{});
      const zero=r.cached===0&&r.status!=='cancel';
      const c=el('circle',{cx:sx(r.start),cy:sy(r.hitPct),r:zero?5:3.5,fill:zero?'#ef4444':color(r.purpose),stroke:r.status==='cancel'?'#64748b':'var(--panel)','stroke-width':r.status==='cancel'?2:1});
      if(r.status==='cancel'){c.setAttribute('fill','transparent');c.setAttribute('stroke-dasharray','2 2');}
      g.appendChild(c);g.style.cursor='help';
      g.addEventListener('mouseenter',ev=>showTip(ev,'<b>'+r.purposeLabel+' · '+r.statusLabel+'</b><br>'+tm(r.start)+'<br>prompt '+fmt(r.prompt)+' / cache_n '+fmt(r.cached)+' / prompt_n '+fmt(r.fresh)+'<br>命中 '+pct(r.hitPct)+' · prefill '+(r.prefillMs==null?'—':(r.prefillMs/1000).toFixed(2)+'s')+'<br>原因: '+r.reasonLabel+(r.reasonDetail?'<br>'+r.reasonDetail:'')));
      g.addEventListener('mouseleave',hideTip);svg.appendChild(g);
    }
  }
  function zoom(factor,center){
    const [a,b]=view, span=b-a, c=center==null?(a+b)/2:center;
    let na=c-(c-a)*factor, nb=c+(b-c)*factor;
    na=Math.max(domain[0],na);nb=Math.min(domain[1],nb);
    if(nb-na<30000)return;view=[na,nb];render();
  }
  svg.addEventListener('wheel',ev=>{ev.preventDefault();const r=svg.getBoundingClientRect();const t=view[0]+((ev.clientX-r.left)/r.width)*(view[1]-view[0]);zoom(ev.deltaY>0?1.25:.8,t);},{passive:false});
  document.getElementById('zoomIn').onclick=()=>zoom(.75);
  document.getElementById('zoomOut').onclick=()=>zoom(1.35);
  document.getElementById('zoomReset').onclick=()=>{view=[domain[0],domain[1]];render();};
  render();

  // Table filters. The report is single-session, so there is no session filter.
  const rows=[...document.querySelectorAll('.req-row')];
  const fPurpose=document.getElementById('fPurpose'),fStatus=document.getElementById('fStatus'),fReason=document.getElementById('fReason'),fFrom=document.getElementById('fFrom'),fTo=document.getElementById('fTo'),fZero=document.getElementById('fZero'),fCount=document.getElementById('fCount');
  function apply(){
    const p=fPurpose?fPurpose.value:'',st=fStatus?fStatus.value:'',rs=fReason?fReason.value:'',z=fZero&&fZero.checked;
    const from=fFrom&&fFrom.value?new Date(fFrom.value).getTime():-Infinity;
    const to=fTo&&fTo.value?new Date(fTo.value).getTime():Infinity;
    let n=0;
    rows.forEach(tr=>{
      const ok=(!p||tr.dataset.purpose===p)&&(!st||tr.dataset.status===st)&&(!rs||tr.dataset.reason===rs)&&(!z||tr.dataset.zero==='1')&&(+tr.dataset.start>=from)&&(+tr.dataset.start<=to);
      tr.style.display=ok?'':'none';if(ok)n++;
    });
    if(fCount)fCount.textContent='显示 '+n+' / '+rows.length+' 条';
  }
  [fPurpose,fStatus,fReason,fFrom,fTo,fZero].forEach(x=>x&&x.addEventListener('change',apply));
  document.getElementById('fReset').onclick=()=>{if(fPurpose)fPurpose.value='';if(fStatus)fStatus.value='';if(fReason)fReason.value='';if(fFrom)fFrom.value='';if(fTo)fTo.value='';if(fZero)fZero.checked=false;apply();};
  apply();
})();
(function(){
  var tp=document.getElementById('ctxTabPos'),tc=document.getElementById('ctxTabCount');
  var vp=document.getElementById('ctxViewPos'),vc=document.getElementById('ctxViewCount');
  if(!tp||!tc||!vp||!vc)return;
  function show(pos){vp.style.display=pos?'':'none';vc.style.display=pos?'none':'';tp.classList.toggle('active',pos);tc.classList.toggle('active',!pos);}
  tp.onclick=function(){show(true);};
  tc.onclick=function(){show(false);};
})();
`
}

/**
 * Build the self-contained report.
 *
 * Single-session contract: `records` are expected to be pre-filtered to ONE
 * session (see resolveSingleSessionReport); `meta.session` names that session
 * for the header.  `meta.events` accepts normalized session/server events.
 * `meta.source`, `meta.sessionFile`, `meta.serverLog`, `meta.runId` and
 * `meta.contextWindow` are optional.  Missing diagnostic fields are rendered
 * as em dash, never as an error.
 */
export function buildReportHtml(records, meta = {}) {
  const rows = normalizeRows(records, meta)
  const rawCtx = Array.isArray(meta.ctxRecords)
    ? meta.ctxRecords
    : (Array.isArray(records) ? records.filter(isCtxRecord) : [])
  const ctxRecords = normalizeCtxRecords(rawCtx)
  const ctxJoins = joinCtxCompactions(rows, ctxRecords)
  const ctxGaps = ctxJoins.map((j) => j.gap).filter((v) => v != null)
  const ctxGapAvg = ctxGaps.length ? ctxGaps.reduce((s, v) => s + v, 0) / ctxGaps.length : null
  const events = (Array.isArray(meta.events) ? meta.events : []).map(normalizeEvent).filter(Boolean)
    .sort((a, b) => a.time - b.time)
  // Auto-review is visible as a marker in the event lane; cancellation is also
  // a first-class marker instead of being silently dropped.
  for (const r of rows) {
    if (r.purpose === 'auto-review') {
      events.push({ type: 'review', time: r.start, label: '审阅', detail: r.requestId })
    }
    if (r.status === 'cancel') {
      events.push({ type: 'cancel', time: r.start, label: '请求取消', detail: r.requestId })
    }
  }
  events.sort((a, b) => a.time - b.time)
  classifyRows(rows, events)
  const purposes = [...new Set(rows.map((r) => r.purpose))]
  const displayRows = [...rows].sort((a, b) => Date.parse(displayIso(a)) - Date.parse(displayIso(b)) || a.start - b.start)
  const aggs = aggregateRows(rows)
  const totalPrompt = rows.reduce((s, r) => s + (r.prompt || 0), 0)
  const totalCached = rows.reduce((s, r) => s + (r.cached || 0), 0)
  const totalPrefill = rows.reduce((s, r) => s + (r.prefillMs || 0), 0)
  const auto = aggs.find((a) => a.key === 'auto-review') || null
  const duplicateCompactions = rows.filter((r) => r.duplicateCompaction).length
  const draftRows = rows.filter((r) => r.draftN != null && r.draftN > 0 && r.draftAccepted != null)
  const draftTokens = draftRows.reduce((s, r) => s + r.draftN, 0)
  const draftAccepted = draftRows.reduce((s, r) => s + r.draftAccepted, 0)
  const summary = {
    count: rows.length,
    arithmetic: rows.length ? rows.filter((r) => r.hitPct != null).reduce((s, r) => s + r.hitPct / 100, 0) / Math.max(1, rows.filter((r) => r.hitPct != null).length) : 0,
    weighted: totalPrompt ? totalCached / totalPrompt : 0,
    zero: rows.filter((r) => r.cached === 0 && r.status !== 'cancel').length,
    draftRate: draftTokens > 0 ? draftAccepted / draftTokens : null,
    draftRequests: draftRows.length,
    draftTokens,
    draftAccepted,
    autoReviewCount: auto ? auto.count : 0,
    autoReviewPrefillMs: auto ? auto.prefillMs : 0,
    autoPrefillShare: totalPrefill && auto ? auto.prefillMs / totalPrefill : 0,
    avoidablePrefillMs: rows.filter((r) => r.avoidable).reduce((s, r) => s + r.wastedPrefillMs, 0),
    duplicateCompactions,
    unknownZeros: rows.filter((r) => r.reasonCode === 'unknown' && r.cached === 0).length,
    ctxRecordCount: ctxRecords.length,
    ctxCompactionCount: ctxJoins.length,
    ctxJoinedCount: ctxJoins.filter((j) => j.check).length,
    ctxJoinGapCount: ctxGaps.length,
    ctxGapAvg,
  }
  const model = { rows, events, summary, purposeColors: Object.fromEntries(Object.entries(PURPOSE_META).map(([k, v]) => [k, v.color])) }
  const pb = promptBuckets(rows, meta)
  const source = [
    meta.source ? 'requests: ' + meta.source : '',
    meta.sessionFile ? 'session: ' + meta.sessionFile : '',
    meta.serverLog ? 'server: ' + meta.serverLog : '',
  ].filter(Boolean).join(' · ')
  const dataJson = JSON.stringify({
    rows: rows.map((r) => ({
      start: r.start, requestId: r.requestId, purpose: r.purpose, purposeLabel: r.purposeLabel,
      status: r.status, statusLabel: r.statusLabel, prompt: r.prompt, cached: r.cached,
      fresh: r.fresh, hitPct: r.hitPct, prefillMs: r.prefillMs, reasonLabel: r.reasonLabel,
      reasonDetail: r.reasonDetail, reasonCode: r.reasonCode,
    })),
    events: events.map((e) => ({ time: e.time, type: e.type, label: e.label, detail: e.detail, seq: e.seq })),
    purposeColors: model.purposeColors,
  }).replace(/</g, '\\u003c')
  const ctxSection = ctxRecords.length ? ctxSectionHtml(ctxRecords, ctxJoins, meta) : ''
  // Section 8: context size vs checkpoints over time — toggleable between the
  // checkpoint-count view and a checkpoint-position view (same token scale).
  // '' when there is nothing to plot, so the section is skipped and numbering
  // stays contiguous.
  const ctxGrowth = ctxGrowthSectionHtml(rows, ctxRecords)

  // Single-session header: identify the session and its activity window.
  let sessionLine = ''
  if (meta.session) {
    let firstAt = null
    let lastAt = null
    for (const r of rows) {
      if (firstAt == null || r.start < firstAt) firstAt = r.start
      const e = Date.parse(displayIso(r))
      if (Number.isFinite(e) && (lastAt == null || e > lastAt)) lastAt = e
    }
    sessionLine = '<br>会话 ' + esc(meta.session)
    if (firstAt != null) {
      sessionLine += ' · 请求时间 ' + esc(localStamp(new Date(firstAt).toISOString()))
      if (lastAt != null && lastAt !== firstAt) sessionLine += ' ~ ' + esc(localStamp(new Date(lastAt).toISOString()))
    }
  }

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"/>'
    + '<title>' + esc(meta.title || '本地模型遥测报告') + '</title><style>' + htmlStyle() + '</style></head><body><main>'
    + '<h1>' + esc(meta.title || '本地模型遥测报告') + '</h1>'
    + '<div class="sub">生成时间 ' + esc(localStamp(meta.generatedAt || new Date().toISOString()))
    + ' · 数据条数 ' + rows.length + ' · 运行批次 ' + esc(meta.runs != null ? meta.runs : '-')
    + ' · 不含 prompt 原文' + sessionLine
    + (meta.session ? '<br>单会话报告：全部数据仅由该会话的请求计算，未标记会话的记录已忽略' : '')
    + (source ? '<br>' + esc(source) : '') + '</div>'
    + '<div class="cards">' + summaryHtml(summary) + '</div>'
    + calloutHtml(model)
    + '<section><h2>1. 缓存命中率与事件时间轴</h2>' + chartLegendHtml()
    + '<div class="chart-wrap" id="chartWrap"><svg id="cacheChart" role="img" aria-label="缓存命中率与事件"></svg><div id="chartTooltip"></div></div>'
    + '<div class="chart-controls"><button id="zoomIn" type="button">放大</button><button id="zoomOut" type="button">缩小</button>'
    + '<button id="zoomReset" type="button">重置缩放</button><span>滚轮也可缩放；悬停点/事件看详情</span></div>'
    + '<div class="sub">每个点是一条请求；红色点=0 命中；虚线=prune；红带=压缩；灰叉=取消。事件与请求按同一时间轴对齐。</div></section>'
    + '<section><h2>2. 逐请求明细</h2>' + filtersHtml(purposes) + requestTable(displayRows) + '</section>'
    + '<section><h2>3. 按用途分组的耗时占比与缓存口径</h2>' + purposeTable(aggs)
    + '<div class="sub">算术平均：每条请求等权，容易被大量审阅 0 命中拉低（本报告 ' + fmtPct(summary.arithmetic * 100)
    + '）。Token 加权：按 prompt 量加权（本报告 ' + fmtPct(summary.weighted * 100)
    + '），更接近整体计算成本。两者差异来自请求大小与 0 命中请求数量。</div></section>'
    + '<section><h2>4. 零命中浪费成本 Top 10</h2>' + wasteTable(displayRows)
    + '<div class="sub">wastedTokens = 0 命中的 prompt；wastedPrefillMs = 该请求 prefill。可避免=由审阅/prune/压缩重试等归因导致；冷启动和必要压缩不标可避免。</div></section>'
    + '<section><h2>5. 诊断字段</h2>' + diagnosticsTable(displayRows)
    + '<div class="sub">旧日志没有这些字段时显示 —，不报错。新日志可在请求记录中直接写入同名可选字段。</div></section>'
    + '<section><h2>6. prompt 规模分布</h2>'
    + '<div class="sub">' + (pb.mode === 'relative' ? '相对上下文窗口 ' + fmtInt(pb.contextWindow) + ' tokens' : '旧日志缺少 contextWindow，使用对数刻度桶') + '</div>'
    + svgBars(pb.buckets) + '</section>'
    + '<section><h2>7. prefill / decode 吞吐时序</h2>' + svgThroughput(rows) + '</section>'
    + (ctxGrowth ? '<section><h2>8. 上下文与检查点随时间增长</h2>' + ctxGrowth + '</section>' : '')
    + ctxSection
    + '<footer>由 dsh-local-llm-controller 生成 · 仅含 token 计数、耗时与可选诊断哈希，不含 prompt 内容</footer>'
    + '<script id="reportData" type="application/json">' + dataJson + '</script>'
    + '<script>' + clientScript() + '</script>'
    + '</main></body></html>'
}

export { PURPOSE_META, REASON_LABEL, normalizeEvent }
