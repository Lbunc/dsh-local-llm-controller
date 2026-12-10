import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PRESET_GROUPS,
  isSwitchFlag,
  buildPresetArgv,
  deriveModelNames,
  modelShardInfo,
  isSelectableModelFile,
  defaultPresetArgs,
  normalizeArgRow,
  normalizePresets,
  argValue,
  maxTokensFor,
  normalizeLogging,
  mergeConfig,
  extractUsage,
  detectPurpose,
  SplitLog,
  stripAnsi,
  formatRunId,
  cleanupOldRuns,
  cleanupOldSnapshots,
  humanRequestLine,
  requestStatus,
  buildReportHtml,
} from '../lib/index.js'
import LocalLlmService from '../lib/index.js'
import { marginTokens, resolveSpec, summaryCallBudget } from '../lib/compaction-math.js'
import { selectCompactableRange } from '../lib/compaction.js'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'

test('deriveModelNames: slugifies a GGUF filename into alias + provider key', () => {
  const d = deriveModelNames('Qwen3.6-35B-A3B-Q8_K.gguf')
  assert.equal(d.alias, 'Qwen3.6-35B-A3B-Q8_K')
  assert.equal(d.providerKey, 'dsh-local-qwen3-6-35b-a3b-q8-k')
})

test('deriveModelNames: empty or junk input still yields a usable provider key', () => {
  assert.equal(deriveModelNames('').providerKey, 'dsh-local-model')
  assert.equal(deriveModelNames('...GGUF').providerKey, 'dsh-local-model')
})

test('defaultPresetArgs: covers the base set and carries -c per group', () => {
  const fast = defaultPresetArgs('text:fast')
  const long = defaultPresetArgs('text:long')
  assert.ok(fast.length > 5)
  assert.equal(argValue(fast, '-c'), '32768')
  assert.equal(argValue(long, '-c'), '131072')
  assert.equal(argValue(fast, '--metrics'), null) // pure flag: no value
  // neutralized penalties are part of the required sampling set
  assert.equal(argValue(fast, '--repeat-penalty'), '1')
  assert.equal(argValue(fast, '--presence-penalty'), '0')
  assert.equal(argValue(long, '--repeat-penalty'), '1')
  assert.equal(argValue(long, '--presence-penalty'), '0')
})

test('defaultPresetArgs: no value-taking flag ships with an empty value', () => {
  // 回归：默认模板曾带 `--reasoning-budget`（空值）→ buildPresetArgv 发出裸 flag
  // → llama.cpp 把后面的 -c 当成它的值 → "invalid stoi argument"，服务器起不来。
  for (const g of PRESET_GROUPS) {
    for (const r of defaultPresetArgs(g)) {
      if (isSwitchFlag(r.flag) || r.switch) continue
      assert.notEqual(r.value, '', `${g} ${r.flag} 需要值但为空`)
    }
  }
})

test('defaultPresetArgs: 只含通用参数，不针对特定模型做调优', () => {
  // -ncmoe 是「模型大小 vs 显卡」相关的调优项，无法在不知道模型的前提下取值
  // （llama.cpp 自动 fit 在 -ngl 被显式指定时会放弃选它），因此不属于通用默认值
  for (const g of PRESET_GROUPS) {
    assert.equal(argValue(defaultPresetArgs(g), '-ncmoe'), null)
    assert.equal(argValue(defaultPresetArgs(g), '-ncffn'), null)
  }
  // 但通用参数必须齐备
  const fast = defaultPresetArgs('text:fast')
  for (const f of ['-ngl', '-fa', '-t', '-tb', '-np', '--cache-type-k', '--cache-type-v',
                   '--temp', '--top-k', '--top-p', '--min-p', '--repeat-penalty',
                   '--presence-penalty', '--reasoning-budget', '-c']) {
    assert.ok(argValue(fast, f) !== null, `默认参数缺少 ${f}`)
  }
})

test('defaultPresetArgs: 思考预算默认 8192（8 组一致，必须是具体值）', () => {
  for (const g of PRESET_GROUPS) {
    assert.equal(argValue(defaultPresetArgs(g), '--reasoning-budget'), '8192')
  }
})

test('buildPresetArgv: 空值的取值型 flag 被整行丢弃，绝不发裸 flag（顺序回归）', () => {
  // 这是上面那条 bug 的核心：裸 --reasoning-budget 会吞掉紧随其后的 -c
  const argv = buildPresetArgv([
    { flag: '--reasoning-budget', value: '' },
    { flag: '-c', value: '32768' },
  ])
  assert.deepEqual(argv, ['-c', '32768'])
})

test('buildPresetArgv: 取值型且无值 → 丢弃并把 flag 报给 onDrop（不再静默）', () => {
  // -cmoe 事故回归（2026-10-21）：空值非开关行曾无声消失，只能靠 A/B 实验定位；
  // 现在丢弃时把 flag 报给 onDrop，由调用方在启动日志里点名
  const dropped = []
  const argv = buildPresetArgv([
    { flag: '--reasoning-budget', value: '' },
    { flag: '-c', value: '131072' },
  ], (flag) => dropped.push(flag))
  assert.deepEqual(argv, ['-c', '131072'])
  assert.deepEqual(dropped, ['--reasoning-budget'])
})

test('buildPresetArgv: 显式 switch 标记优先于白名单', () => {
  // 开关标记（方案 B）：未知 flag 标了开关 → 空值也照发
  assert.deepEqual(
    buildPresetArgv([{ flag: '--my-custom-switch', value: '', switch: true }]),
    ['--my-custom-switch'],
  )
  // 取值标记：白名单内的 flag 被显式标为取值 → 空值照样丢弃
  assert.deepEqual(
    buildPresetArgv([{ flag: '--metrics', value: '', switch: false }]),
    [],
  )
  // 开关标记带值时值跟随
  assert.deepEqual(
    buildPresetArgv([{ flag: '-cmoe', value: 'x', switch: true }]),
    ['-cmoe', 'x'],
  )
})

test('buildPresetArgv: 纯开关始终发出，带值时值跟随；空 flag 行被忽略', () => {
  // 白名单兜底路径：未带 switch 字段的旧行按名单推断（含长别名 --cpu-moe）
  assert.deepEqual(
    buildPresetArgv([
      { flag: '--metrics', value: '' },
      { flag: '--slots', value: '' },
      { flag: '--cpu-moe', value: '' },
      { flag: '-ngl', value: '99' },
      { flag: '', value: 'x' },
      null,
    ]),
    ['--metrics', '--slots', '--cpu-moe', '-ngl', '99'],
  )
  assert.deepEqual(buildPresetArgv(null), [])
  assert.deepEqual(buildPresetArgv([]), [])
})

test('isSwitchFlag: 前导横线归一化，长别名独立成词干', () => {
  assert.equal(isSwitchFlag('-cmoe'), true)
  assert.equal(isSwitchFlag('--cmoe'), true)
  assert.equal(isSwitchFlag('--metrics'), true)
  assert.equal(isSwitchFlag('-metrics'), true)
  assert.equal(isSwitchFlag('--cpu-moe'), true)
  assert.equal(isSwitchFlag('-cpu-moe'), true)
  // 不同的 flag 不是同一词干，不能因为长得像就放行
  assert.equal(isSwitchFlag('--no-cmoe'), false)
  assert.equal(isSwitchFlag('-c'), false)
  assert.equal(isSwitchFlag('-ncmoe'), false)
  assert.equal(isSwitchFlag(''), false)
  assert.equal(isSwitchFlag(undefined), false)
  assert.equal(isSwitchFlag(42), false)
})

test('buildPresetArgv: 默认模板产出的 argv 里每个取值型 flag 后面都跟着值', () => {
  const argv = buildPresetArgv(defaultPresetArgs('text:fast'))
  // 从 -ngl 起逐对检查：非开关 flag 必须紧跟一个值
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (!tok.startsWith('-')) continue
    if (isSwitchFlag(tok)) continue
    const next = argv[i + 1]
    assert.ok(next !== undefined && !next.startsWith('--'), `${tok} 后面缺少值`)
  }
})

test('normalizeArgRow: drops invalid rows, coerces values', () => {
  assert.equal(normalizeArgRow(null), null)
  assert.equal(normalizeArgRow({}), null)
  assert.equal(normalizeArgRow({ flag: ' ' }), null)
  assert.deepEqual(normalizeArgRow({ flag: '-ngl', value: 99 }), { flag: '-ngl', value: '99', switch: false })
  // switch 物化：未标记的行按白名单推断，显式标记原样保留
  assert.deepEqual(normalizeArgRow({ flag: '--metrics' }), { flag: '--metrics', value: '', switch: true })
  assert.deepEqual(normalizeArgRow({ flag: '-cmoe' }), { flag: '-cmoe', value: '', switch: true })
  assert.deepEqual(normalizeArgRow({ flag: '-cmoe', switch: false }), { flag: '-cmoe', value: '', switch: false })
  assert.deepEqual(normalizeArgRow({ flag: '-x', value: '1', switch: true }), { flag: '-x', value: '1', switch: true })
})

test('normalizePresets: fills all eight groups', () => {
  const p = normalizePresets(null)
  assert.deepEqual(Object.keys(p).sort(), [...PRESET_GROUPS].sort())
  for (const g of PRESET_GROUPS) assert.ok(Array.isArray(p[g]) && p[g].length > 0)
})

test('normalizePresets: keeps provided rows verbatim, prefills the missing groups', () => {
  // a stored group is user state: rows are kept EXACTLY as saved — deletions
  // and value edits persist across reloads, restarts, and plugin upgrades
  // (switch is materialized by normalizeArgRow, not reset to template state)
  const p = normalizePresets({ 'text:fast': [{ flag: '-ncmoe', value: '20' }] })
  assert.deepEqual(p['text:fast'], [{ flag: '-ncmoe', value: '20', switch: false }])
  assert.notEqual(p['text:long'], undefined)
  assert.equal(argValue(p['text:fast'], '-ncmoe'), '20')
  assert.equal(argValue(p['text:fast'], '--repeat-penalty'), null)
})

test('normalizePresets: a group the user emptied stays empty', () => {
  const p = normalizePresets({ 'text:fast': [], 'text:long': [{ flag: '-ngl', value: '99' }] })
  assert.deepEqual(p['text:fast'], [])
  assert.deepEqual(p['text:long'], [{ flag: '-ngl', value: '99', switch: false }])
  // absent groups still get the template
  assert.ok(p['vision:fast'].length > 0)
  assert.ok(p['vision:long'].length > 0)
})

test('normalizePresets: template updates never backfill stored groups', () => {
  // a stored group that lacks template rows keeps lacking them after an
  // upgrade — new defaults reach NEW groups only, never tuned ones
  const p = normalizePresets({ 'text:fast': [{ flag: '-ngl', value: '99' }] })
  assert.equal(argValue(p['text:fast'], '--repeat-penalty'), null)
  assert.equal(argValue(p['text:fast'], '--presence-penalty'), null)
  assert.equal(argValue(p['text:fast'], '-ngl'), '99')
})

test('round-trip: 存量配置的 -cmoe 行全程保住（2026-10-21 事故端到端回归）', () => {
  // 配置里存的是 {"flag":"-cmoe","value":""}（无标记）——事故当天它在序列化时
  // 被白名单静默丢弃，MoE 缓存总开关缺失，解码 70 → 10 t/s。修复后经
  // normalizePresets → buildPresetArgv 必须原样出现在 argv 中
  const p = normalizePresets({ 'text:long': [
    { flag: '-cmoe', value: '' },
    { flag: '--moe-cache-mib', value: '7600' },
    { flag: '-c', value: '131072' },
  ] })
  assert.deepEqual(
    buildPresetArgv(p['text:long']),
    ['-cmoe', '--moe-cache-mib', '7600', '-c', '131072'],
  )
})

test('argValue: returns null when the flag is absent', () => {
  assert.equal(argValue([{ flag: '-c', value: '4096' }], '-ngl'), null)
  assert.equal(argValue(null, '-c'), null)
})

test('maxTokensFor: quarter of -c per preset group (fast 8192, long 32768)', () => {
  assert.equal(maxTokensFor(defaultPresetArgs('text:fast')), 8192)
  assert.equal(maxTokensFor(defaultPresetArgs('text:long')), 32768)
  assert.equal(maxTokensFor([{ flag: '-c', value: '40961' }]), 10240) // floor
})

test('maxTokensFor: null on absent or non-positive -c — caller keeps stored value', () => {
  assert.equal(maxTokensFor([]), null)
  assert.equal(maxTokensFor([{ flag: '-ngl', value: '99' }]), null)
  assert.equal(maxTokensFor([{ flag: '-c', value: '' }]), null)
  assert.equal(maxTokensFor([{ flag: '-c', value: 'abc' }]), null)
  assert.equal(maxTokensFor([{ flag: '-c', value: '0' }]), null)
})

// --- compaction-math: 比例阈值压缩引擎的预算推导 ---

test('compaction-math: marginTokens 随窗口 5% 缩放并限制在 [1024, 8192]', () => {
  assert.equal(marginTokens(32768), 1638)
  assert.equal(marginTokens(131072), 6553)
  assert.equal(marginTokens(8192), 1024) // 下限
  assert.equal(marginTokens(1e9), 8192) // 上限
})

test('compaction-math: c/4 预留下 32k/131k 阈值恰为 70%', () => {
  const fast = resolveSpec({ windowSize: 32768, reserved: 8192 })
  assert.equal(fast.thresholdTokens, 22937)
  assert.equal(fast.thresholdTokens, Math.floor(32768 * 0.7))
  const long = resolveSpec({ windowSize: 131072, reserved: 32768 })
  assert.equal(long.thresholdTokens, 91750)
  assert.equal(long.thresholdTokens, Math.floor(131072 * 0.7))
})

test('compaction-math: 预留输出过大时阈值自动下调而不是归零', () => {
  // c/2 预留（旧模型条目）：min(0.7W, 0.5W − margin) 仍可触发
  const squeezed = resolveSpec({ windowSize: 131072, reserved: 65536 })
  assert.equal(squeezed.thresholdTokens, 131072 - 65536 - 6553)
  assert.ok(squeezed.thresholdTokens > 0)
  assert.ok(squeezed.thresholdTokens < squeezed.proportional)
  // 极端：reserved + margin 吃满窗口 → 无法触发（上层转为一次性配置警告）
  const dead = resolveSpec({ windowSize: 32768, reserved: 31130 })
  assert.equal(dead.thresholdTokens, 0)
})

test('compaction-math: 尾巴封顶保证压缩后总占用低于阈值（根治二次触发）', () => {
  for (const [w, reserved] of [[32768, 8192], [65536, 16384], [131072, 32768], [150000, 37500]]) {
    const spec = resolveSpec({ windowSize: w, reserved })
    // 压缩后总占用上界 = 尾巴 + 摘要预留 ≤ 阈值 − 边距
    assert.ok(spec.retainTokens + spec.summaryUpper <= spec.thresholdTokens, `W=${w}`)
    // 尾巴同时受比例约束（0.16×消息预算）
    assert.ok(spec.retainTokens <= Math.floor((w - reserved) * 0.16), `W=${w}`)
    assert.ok(spec.retainTokens > 0, `W=${w}`)
  }
})

test('compaction-math: summaryCallBudget 按剩余空间推导，不足 1024 返回 null', () => {
  assert.equal(summaryCallBudget(32768, 20000, 1638), 11130)
  assert.equal(summaryCallBudget(131072, 90000, 6553), 34519)
  assert.equal(summaryCallBudget(32768, 30106, 1638), 1024) // 边界：恰为下限
  assert.equal(summaryCallBudget(32768, 30107, 1638), null) // 1023 < 1024
})

// --- 区间选取：纯检查点守卫与非单调 seq 回归（静夜思会话 [130,130] / [148,144]） ---

/** 最小会话桩：仅提供区间选取与工具配对缓存所需的 API（无工具调用 → 全部边界平衡）。 */
function fakeSession(events, nodes) {
  const seqs = nodes ?? events.map((_, seq) => seq)
  return {
    surface: { nodes: seqs, replaceGeneration: 0 },
    eventAt: (seq) => (events[seq] === undefined ? undefined : { ...events[seq], seq }),
    deriveEventMessage: (event) => (event === undefined || event.type !== 'user/message' ? null : event.data),
  }
}

const priced = (seqs, tokens) => ({
  nodes: seqs.map((seq, index) => ({ seq, tokens: tokens[index] })),
  totalTokens: tokens.reduce((a, b) => a + b, 0),
})
const systemEv = (tokens) => ({ type: 'system/message', data: {}, tokens })
const userEv = (tokens) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hello' }] }, tokens })
const checkpointEv = (tokens) => ({
  type: 'user/message',
  data: { role: 'user', content: [{ type: 'text', text: '## 检查点' }], source: compactCheckpointSource('test-id') },
  tokens,
})

test('selectCompactableRange: 纯检查点区间返回 null（[130,130] 回归）', () => {
  // 表面 = [system, 检查点C1, 大消息]：尾巴预算恰被大消息吃满时，唯一候选区间
  // 是刚生成的检查点本身 —— 旧实现会选取它（摘要的摘要），几乎必然触发
  // “摘要不小于被替换内容”并浪费一次 LLM 调用；修复后直接返回 null
  const session = fakeSession([systemEv(10), checkpointEv(200), userEv(5000)])
  assert.equal(selectCompactableRange(session, priced([0, 1, 2], [10, 200, 5000]), 4000), null)
})

test('selectCompactableRange: 检查点+真实消息的区间正常选取（[130,135] 形态）', () => {
  const session = fakeSession([systemEv(10), checkpointEv(200), userEv(1000), userEv(1000)])
  const range = selectCompactableRange(session, priced([0, 1, 2, 3], [10, 200, 1000, 1000]), 900)
  assert.deepEqual(range, { start: 1, end: 2 })
})

test('selectCompactableRange: 检查点 seq 高于逻辑后继（[148,144] 形态）按表面顺序选取', () => {
  // 检查点提交时才追加到事件日志，seq(148) 大于逻辑后继(136/137)；表面逻辑
  // 顺序仍是 [system, C2, 136, 137] —— 区间合法，两端 seq 非单调不是倒挂
  const events = []
  events[0] = systemEv(10)
  events[148] = checkpointEv(200)
  events[136] = userEv(500)
  events[137] = userEv(500)
  const seqs = [0, 148, 136, 137]
  const session = fakeSession(events, seqs)
  const range = selectCompactableRange(session, priced(seqs, [10, 200, 500, 500]), 500)
  assert.deepEqual(range, { start: 148, end: 136 })
})

test('selectCompactableRange: 表面仅剩检查点时返回 null（/compact 空转形态）', () => {
  const session = fakeSession([checkpointEv(100), checkpointEv(200)])
  assert.equal(selectCompactableRange(session, priced([0, 1], [100, 200]), 0), null)
})

test('selectCompactableRange: 单条真实消息的区间仍合法（守卫不误伤）', () => {
  // 尾巴预算 1000 恰由末条消息满足 → keepFromIdx=2，区间 = 表面[1..1] 单条真实消息
  const session = fakeSession([systemEv(10), userEv(1000), userEv(1000)])
  const range = selectCompactableRange(session, priced([0, 1, 2], [10, 1000, 1000]), 1000)
  assert.deepEqual(range, { start: 1, end: 1 })
})

// ---------------------------------------------------------------------------
// Observability helpers (server log + request telemetry)
// ---------------------------------------------------------------------------

test('normalizeLogging: 默认写到 <DSH_HOME>/logs/local-llm，带体量上限', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-logging-default-home')
  try {
    const l = normalizeLogging({}, '')
    assert.equal(l.dir, path.join(process.env.DSH_HOME, 'logs', 'local-llm'))
    assert.equal(l.enabled, true)
    assert.equal(l.serverLog, true)
    assert.equal(l.serverLogMaxBytes, 64 * 1024 * 1024)
    assert.equal(l.serverLogKeep, 5)
    assert.equal(l.requestLog, true)
    assert.equal(l.requestLogMaxBytes, 32 * 1024 * 1024)
    assert.equal(l.partMaxBytes, 128 * 1024 * 1024)
    assert.equal(l.snapshotKeepDays, 30)
    assert.equal(l.timeoutMs, 300000)
    assert.equal(l.proxy, true)
    assert.equal(l.proxyPort, 0)
    assert.equal(l.verbose, true)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('normalizeLogging: 文件层覆盖 + 相对路径按 DSH_HOME 解析', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-logging-override-home')
  try {
    const l = normalizeLogging({ dir: 'logs/custom', serverLog: false, proxy: false, proxyPort: 70001, serverLogMaxBytes: 10, partMaxBytes: 10 }, '/models')
    assert.equal(l.dir, path.join(process.env.DSH_HOME, 'logs', 'custom'))
    assert.equal(l.serverLog, false)
    assert.equal(l.proxy, false)
    assert.equal(l.proxyPort, 0) // 越界端口回落 0
    assert.equal(l.serverLogMaxBytes, 1024 * 1024) // 小于 1MiB 会被抬到下限
    assert.equal(l.partMaxBytes, 1024 * 1024)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('extractUsage: 优先 usage，只有 timings 时用 prompt_n+cache_n', () => {
  const a = extractUsage({
    usage: { prompt_tokens: 151559, completion_tokens: 9395, prompt_tokens_details: { cached_tokens: 145795 } },
    timings: { prompt_n: 5764, cache_n: 145795, predicted_n: 9395, prompt_ms: 12000, predicted_ms: 232000 },
  })
  assert.equal(a.promptTokens, 151559)
  assert.equal(a.cachedTokens, 145795)
  assert.equal(a.completionTokens, 9395)
  assert.equal(a.serverPromptMs, 12000)
  assert.equal(a.serverDecodeMs, 232000)

  const b = extractUsage({ timings: { prompt_n: 140450, cache_n: 0, predicted_n: 25390, prompt_ms: 293000, predicted_ms: 627000 } })
  assert.equal(b.promptTokens, 140450)
  assert.equal(b.cachedTokens, 0)
  assert.equal(b.completionTokens, 25390)
  assert.equal(b.totalTokens, 165840)

  const c = extractUsage({ timings: {
    prompt_n: 394, cache_n: 179892, predicted_n: 22401,
    prompt_ms: 1094.44, prompt_per_second: 359.9,
    predicted_ms: 545400, predicted_per_second: 41.07,
    draft_n: 18800, draft_n_accepted: 13001,
  } })
  assert.equal(c.promptN, 394)
  assert.equal(c.cacheN, 179892)
  assert.equal(c.promptTps, 359.9)
  assert.equal(c.decodeTps, 41.07)
  assert.equal(c.draftN, 18800)
  assert.equal(c.draftAccepted, 13001)

  assert.equal(extractUsage({ choices: [] }), null)
})

test('detectPurpose: 摘要指令正文命中 compaction，其余 normal', () => {
  assert.equal(detectPurpose('You are now acting as a compaction engine for this AI coding assistant. Condense...'), 'compaction')
  assert.equal(detectPurpose('read this file and fix the bug'), 'normal')
  assert.equal(detectPurpose(Buffer.from('compaction engine for this AI coding assistant')), 'compaction')
})

test('stripAnsi: 去掉 llama.cpp 的终端颜色', () => {
  assert.equal(stripAnsi('\u001b[32mok\u001b[0m'), 'ok')
})

test('SplitLog: 超过 128MiB 切成 .part2/.part3，不删除分片', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-split-log-'))
  try {
    const log = new SplitLog(dir, 'requests-20261211-153012.jsonl', 1024 * 1024)
    for (let i = 0; i < 3000; i += 1) log.write('x'.repeat(1000) + '\n')
    log.close()
    const files = fs.readdirSync(dir).sort()
    assert.ok(files.includes('requests-20261211-153012.jsonl'))
    assert.ok(files.some((f) => f.endsWith('.part2')))
    assert.ok(files.every((f) => !/\.part1$/.test(f)))
    for (const f of files) assert.ok(fs.statSync(path.join(dir, f)).size <= 1024 * 1024)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('SplitLog: 每行加控制器时间戳，且不跨分片截断行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-split-stamp-'))
  try {
    const log = new SplitLog(dir, 'llama-server-x.log', 1024 * 1024, { prefixTimestamp: true })
    log.write('hello\nworld\n')
    log.close()
    const text = fs.readFileSync(path.join(dir, 'llama-server-x.log'), 'utf8')
    assert.match(text, /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] hello\n\[\d{4}-\d{2}-\d{2}T[^\]]+\] world\n$/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('run 文件命名与保留：只留当前与上一次启动，两个产物成对删除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-cleanup-'))
  try {
    for (const id of ['20261210-100000', '20261211-100000', '20261211-110000']) {
      fs.writeFileSync(path.join(dir, 'llama-server-' + id + '.log'), 's')
      fs.writeFileSync(path.join(dir, 'requests-' + id + '.jsonl'), 'j')
      fs.writeFileSync(path.join(dir, 'requests-' + id + '.txt'), 't')
      fs.writeFileSync(path.join(dir, 'snapshot-' + id + '.json'), '{}')
    }
    fs.writeFileSync(path.join(dir, 'requests-20261211-110000.jsonl.part2'), 'p2')
    const res = cleanupOldRuns(dir, '20261211-120000', 2)
    const left = fs.readdirSync(dir).sort()
    assert.deepEqual(left.filter((f) => f.includes('20261210-100000') && !f.startsWith('snapshot-')), [])
    assert.ok(left.includes('snapshot-20261210-100000.json'), '快照由 30 天策略管理，不参与两次启动轮转')
    assert.ok(res.removed.some((f) => f.includes('20261210-100000') && !f.startsWith('snapshot-')))
    assert.ok(left.includes('requests-20261211-110000.jsonl.part2'))
    assert.ok(left.includes('requests-20261211-110000.txt'))
    assert.ok(left.filter((f) => f.includes('20261211-120000')).length === 0, '当前 run 尚未创建')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('snapshot 30 天清理：旧文件删除，新文件保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-snap-cleanup-'))
  try {
    const old = path.join(dir, 'snapshot-20261101-100000.json')
    const fresh = path.join(dir, 'snapshot-20261211-100000.json')
    fs.writeFileSync(old, '{}')
    fs.writeFileSync(fresh, '{}')
    const past = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    fs.utimesSync(old, past, past)
    const removed = cleanupOldSnapshots(dir, 30)
    assert.deepEqual(removed, ['snapshot-20261101-100000.json'])
    assert.ok(fs.existsSync(fresh))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('formatRunId: 本地时间 YYYYMMDD-HHmmss', () => {
  assert.match(formatRunId(new Date(2026, 11, 11, 15, 30, 12)), /^20261211-153012$/)
})

test('requestStatus: 正常/超时/取消/错误', () => {
  assert.equal(requestStatus({}), 'normal')
  assert.equal(requestStatus({ aborted: true, timedOut: true }), 'timeout')
  assert.equal(requestStatus({ aborted: true, timedOut: false }), 'cancel')
  assert.equal(requestStatus({ error: 'boom' }), 'error')
  assert.equal(requestStatus({ httpStatus: 500 }), 'error')
})

test('humanRequestLine: 一行含用途、缓存/新算、tps、draft、TTFB、排队、状态', () => {
  const line = humanRequestLine({
    ts: '2026-12-11T07:30:12.000Z', purpose: 'compaction', session: 's1',
    promptTokens: 180286, cachedTokens: 179892, newPromptTokens: 394,
    promptN: 394, prefillMs: 1094, prefillTps: 359.9,
    decodeMs: 545400, decodeTps: 41.07, completionTokens: 22401,
    draftN: 18800, draftAccepted: 13001, draftAcceptRate: 13001 / 18800,
    ttfbMs: 1094, queueMs: 0, status: 'normal',
  })
  assert.ok(line.includes('用途=compaction'))
  assert.ok(line.includes('缓存=179,892'))
  assert.ok(line.includes('新算=394'))
  assert.ok(line.includes('prefill=1.09s (359.9 t/s)'))
  assert.ok(line.includes('decode=545.40s (41.1 t/s)'))
  assert.ok(line.includes('draft=18,800/13,001 (69.2%)'))
  assert.ok(line.includes('状态=正常'))
  assert.ok(!line.includes('\n'))
})

test('buildReportHtml: 自包含、四块图表、不含 prompt 原文', () => {
  const html = buildReportHtml([
    {
      kind: 'request', startedAt: '2026-12-11T07:30:00.000Z', purpose: 'compaction',
      promptTokens: 180286, cachedTokens: 179892, prefillTps: 359.9, decodeTps: 41.07,
      totalMs: 546700, status: 'normal', body: 'PROMPT-TEXT-MUST-NOT-APPEAR',
    },
  ], { generatedAt: '2026-12-11T08:00:00.000Z', runs: 1 })
  assert.ok(html.startsWith('<!doctype html>'))
  assert.ok(html.includes('prefill / decode 吞吐时序'))
  assert.ok(html.includes('缓存命中率'))
  assert.ok(html.includes('prompt 规模分布'))
  assert.ok(html.includes('按用途分组的耗时占比'))
  assert.ok(html.includes('<svg'))
  assert.ok(!html.includes('PROMPT-TEXT-MUST-NOT-APPEAR'))
  assert.ok(!/<script[^>]+src=/.test(html))
})

test('run 日志：按启动命名、jsonl 与人读版成对、快照与报告可生成', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-logs-'))
  try {
    const svc = Object.create(LocalLlmService.prototype)
    svc.CFG = { logging: normalizeLogging({ dir }, ''), port: 55555, llamaDir: '', serverExe: 'llama-server.exe' }
    svc.status = 'stopped'
    svc.slot = 'a'
    svc.mode = 'text'
    svc.preset = 'long'
    svc.run = null
    svc.requestSeq = 0
    svc._openLogs()
    svc._onServerChunk(Buffer.from('llama-server ready\n'), 'stdout')
    svc._writeRequest({
      ts: new Date().toISOString(), kind: 'request', source: 'proxy', requestId: 'r1',
      purpose: 'compaction', session: 's1', status: 'normal', promptTokens: 180286,
      cachedTokens: 179892, newPromptTokens: 394, prefillMs: 1094, prefillTps: 359.9,
      decodeMs: 545400, decodeTps: 41.07, completionTokens: 22401, totalMs: 546700,
      draftN: 18800, draftAccepted: 13001, draftAcceptRate: 13001 / 18800, ttfbMs: 1094, queueMs: 0,
    })
    svc._writeServerPerf('r1', {
      serverPromptMs: 1094, promptTps: 359.9, promptN: 394, cacheN: 179892,
      serverDecodeMs: 545400, decodeTps: 41.07, predictedN: 22401, draftN: 18800, draftAccepted: 13001,
    })
    const runId = svc.run.runId
    svc._closeLogs()
    const names = fs.readdirSync(dir).sort()
    assert.ok(names.includes('llama-server-' + runId + '.log'))
    assert.ok(names.includes('requests-' + runId + '.jsonl'))
    assert.ok(names.includes('requests-' + runId + '.txt'))
    assert.ok(names.includes('snapshot-' + runId + '.json'))
    const human = fs.readFileSync(path.join(dir, 'requests-' + runId + '.txt'), 'utf8').trim()
    assert.ok(human.includes('用途=compaction'))
    assert.ok(human.includes('状态=正常'))
    const jsonl = fs.readFileSync(path.join(dir, 'requests-' + runId + '.jsonl'), 'utf8').trim().split('\n')
    assert.equal(jsonl.length, 2)
    assert.equal(JSON.parse(jsonl[1]).requestId, 'r1')
    const report = svc.generateReport()
    assert.ok(fs.existsSync(report.path))
    assert.ok(report.path.includes(path.join('logs', 'local-llm', 'reports')) || report.path.includes('reports'))
    const html = fs.readFileSync(report.path, 'utf8')
    assert.ok(html.includes('缓存命中率'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('mergeConfig: 载荷只覆盖提供的字段，未知顶层键与对象子字段保留', () => {
  const merged = mergeConfig(
    { a: 1, nested: { x: 1, y: 2 }, arr: [1, 2], unknown: { keep: true } },
    { nested: { y: 9, z: 3 }, arr: [3] },
  )
  assert.deepEqual(merged, {
    a: 1,
    nested: { x: 1, y: 9, z: 3 },
    arr: [3],
    unknown: { keep: true },
  })
})

test('saveConfig: 通用合并保留 alias/serverExe/settingsNs/curlPath/未知键/logging/port', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-save-merge-'))
  const slotDir = path.join(home, 'models')
  fs.mkdirSync(slotDir)
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const existing = {
      llamaDir: slotDir,
      serverExe: 'custom-server.exe',
      settingsNs: 'custom-ns',
      curlPath: 'C:/tools/curl.exe',
      port: 54321,
      apiKey: 'old-key',
      futureTop: { keep: true },
      logging: { enabled: true, dir: '{DSH_HOME}/logs/custom', timeoutMs: 600000 },
      slots: {
        a: {
          dir: slotDir, file: 'a.gguf', alias: 'KEEP-A', futureSlot: 'x',
          presets: { 'text:fast': [{ flag: '-c', value: '32768', switch: false }] },
        },
        b: {
          dir: slotDir, file: 'b.gguf', alias: 'KEEP-B',
          presets: { 'text:fast': [{ flag: '-c', value: '16384', switch: false }] },
        },
      },
    }
    const cfgPath = path.join(home, 'local-llm.config.json')
    fs.writeFileSync(cfgPath, JSON.stringify(existing, null, 2), 'utf8')
    const svc = Object.create(LocalLlmService.prototype)
    svc.config = {}
    svc.saveConfig({
      llamaDir: slotDir,
      apiKey: '',
      // port omitted on purpose: the card omits a blank port
      slots: {
        a: {
          dir: slotDir, file: 'a2.gguf',
          presets: { 'text:fast': [{ flag: '-c', value: '65536', switch: false }] },
        },
      },
    })
    let saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    assert.equal(saved.serverExe, 'custom-server.exe')
    assert.equal(saved.settingsNs, 'custom-ns')
    assert.equal(saved.curlPath, 'C:/tools/curl.exe')
    assert.equal(saved.port, 54321)
    assert.equal(saved.apiKey, '')
    assert.deepEqual(saved.futureTop, { keep: true })
    assert.deepEqual(saved.logging, existing.logging)
    assert.equal(saved.slots.a.alias, 'KEEP-A')
    assert.equal(saved.slots.a.futureSlot, 'x')
    assert.equal(saved.slots.a.file, 'a2.gguf')
    assert.equal(argValue(saved.slots.a.presets['text:fast'], '-c'), '65536')
    assert.equal(saved.slots.b.alias, 'KEEP-B')
    assert.equal(argValue(saved.slots.b.presets['text:fast'], '-c'), '16384')

    // A partial logging patch keeps the rest of the block (single merge path).
    svc.saveConfig({ slots: {}, logging: { timeoutMs: 900000 } })
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    assert.equal(saved.logging.timeoutMs, 900000)
    assert.equal(saved.logging.enabled, true)
    assert.equal(saved.logging.dir, '{DSH_HOME}/logs/custom')

    // Empty/non-integer port must not overwrite the file's value.
    svc.saveConfig({ port: '', slots: {} })
    svc.saveConfig({ port: 0, slots: {} })
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    assert.equal(saved.port, 54321)

    // A valid port is written through.
    svc.saveConfig({ port: 23456, slots: {} })
    saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    assert.equal(saved.port, 23456)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('addProviders: 每次调用重新 resolveConfig，手工改文件后立即生效', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-add-providers-'))
  const slotDir = path.join(home, 'models')
  fs.mkdirSync(slotDir)
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const cfgPath = path.join(home, 'local-llm.config.json')
  try {
    const cfg = {
      llamaDir: slotDir,
      settingsNs: 'llm-pi-ai',
      slots: {
        a: {
          dir: slotDir, file: 'model.gguf', alias: 'alpha',
          presets: { 'text:fast': [{ flag: '-c', value: '32768', switch: false }] },
        },
        b: { dir: slotDir, file: '', alias: '', presets: {} },
      },
    }
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
    const calls = []
    const svc = Object.create(LocalLlmService.prototype)
    svc.config = {}
    svc.status = 'stopped'
    svc.ctx = {
      settings: {
        describe: () => [{ ns: 'llm-pi-ai', revision: 1, value: { providers: {} } }],
        mutate: async (ns, ops, revision) => { calls.push({ ns, ops, revision }) },
      },
    }
    await svc.addProviders()
    assert.equal(calls[0].ops[0].value['dsh-local'].models[0].id, 'alpha')
    cfg.slots.a.alias = 'beta'
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
    await svc.addProviders()
    assert.equal(calls[1].ops[0].value['dsh-local'].models[0].id, 'beta')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('D2: 多分片只有首片可选，显示名不带分片后缀', () => {
  assert.deepEqual(modelShardInfo('m-00001-of-00002.gguf'), { part: 1, total: 2 })
  assert.equal(isSelectableModelFile('m-00001-of-00002.gguf'), true)
  assert.equal(isSelectableModelFile('m-00002-of-00002.gguf'), false)
  assert.equal(isSelectableModelFile('single.gguf'), true)
  assert.equal(isSelectableModelFile('mmproj-single.gguf'), false)
  assert.equal(deriveModelNames('Qwen4-35B-00001-of-00002.gguf').alias, 'Qwen4-35B')
  assert.equal(deriveModelNames('Qwen4-35B-00002-of-00002.gguf').alias, 'Qwen4-35B')
})

test('D2: resolveModelFiles 缺文件/选错分片时明确报错，不静默回退', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shards-'))
  try {
    for (const n of ['m-00001-of-00002.gguf', 'm-00002-of-00002.gguf', 'other.gguf', 'mmproj-x.gguf']) {
      fs.writeFileSync(path.join(dir, n), '')
    }
    const svc = Object.create(LocalLlmService.prototype)
    svc.CFG = { slots: { a: { dir, file: 'm-00001-of-00002.gguf' } } }
    assert.equal(svc.resolveModelFiles('a').file, dir + '/m-00001-of-00002.gguf')
    svc.CFG.slots.a.file = 'm-00002-of-00002.gguf'
    assert.throws(() => svc.resolveModelFiles('a'), /part-2/)
    svc.CFG.slots.a.file = 'missing.gguf'
    assert.throws(() => svc.resolveModelFiles('a'), /不存在/)
    svc.CFG.slots.a.file = ''
    assert.throws(() => svc.resolveModelFiles('a'), /未选择/)
    svc.CFG.slots.a.file = 'mmproj-x.gguf'
    assert.throws(() => svc.resolveModelFiles('a'), /视觉投影/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('D4: argValue 识别 -c/--ctx-size 与 -n/--predict 别名', () => {
  assert.equal(argValue([{ flag: '--ctx-size', value: '131072' }], '-c'), '131072')
  assert.equal(argValue([{ flag: '-c', value: '32768' }], '--ctx-size'), '32768')
  assert.equal(argValue([{ flag: '--predict', value: '4096' }], '-n'), '4096')
  assert.equal(argValue([{ flag: '-n', value: '2048' }], '--predict'), '2048')
  assert.equal(maxTokensFor([{ flag: '--ctx-size', value: '131072' }]), 32768)
})

test('A4: fail 清空 proc/proxy/run，允许再次启动', () => {
  const svc = Object.create(LocalLlmService.prototype)
  let terminated = 0, proxyStopped = 0, logsClosed = 0, pollingStopped = 0
  svc.proc = { terminate() { terminated += 1 } }
  svc.status = 'starting'
  svc.starting = true
  svc.readLogTail = () => 'tail'
  svc.stopPolling = () => { pollingStopped += 1 }
  svc._stopProxy = () => { proxyStopped += 1 }
  svc._closeLogs = () => { logsClosed += 1 }
  svc.fail('boom')
  assert.equal(svc.status, 'error')
  assert.equal(svc.lastError, 'boom')
  assert.equal(svc.logTail, 'tail')
  assert.equal(svc.proc, null)
  assert.equal(svc.starting, false)
  assert.equal(terminated, 1)
  assert.equal(proxyStopped, 1)
  assert.equal(logsClosed, 1)
  assert.equal(pollingStopped, 1)
})

test('A3: startupTimeoutMs 从配置读取并夹到 10s 下限', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-start-timeout-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const cfgPath = path.join(home, 'local-llm.config.json')
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ llamaDir: home, startupTimeoutMs: 180000, slots: {} }), 'utf8')
    const svc = Object.create(LocalLlmService.prototype)
    svc.config = {}
    assert.equal(svc.resolveConfig().startupTimeoutMs, 180000)
    fs.writeFileSync(cfgPath, JSON.stringify({ llamaDir: home, startupTimeoutMs: 5000, slots: {} }), 'utf8')
    assert.equal(svc.resolveConfig().startupTimeoutMs, 10000)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('A6: startSlot 在入口即把状态置为 starting', () => {
  const svc = Object.create(LocalLlmService.prototype)
  svc.status = 'stopped'
  svc.starting = false
  let observed = null
  svc.resolveConfig = () => {
    observed = svc.status
    throw new Error('stop after observation')
  }
  assert.throws(() => svc.startSlot('a', 'text', 'long'))
  assert.equal(observed, 'starting')
})

test('D1: 人读行标记模型挂名不符', () => {
  const line = humanRequestLine({
    ts: '2026-12-11T00:00:00Z', purpose: 'normal', status: 'normal',
    modelMismatch: true, expectedModel: 'alpha',
  })
  assert.ok(line.includes('模型不符(期望=alpha)'))
})

test('SplitLog: 单次超大写入也会切到 part2/part3', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-split-big-'))
  try {
    const log = new SplitLog(dir, 'big.log', 1024 * 1024)
    log.write('x'.repeat(2_500_000) + '\n')
    log.close()
    const files = fs.readdirSync(dir).sort()
    assert.ok(files.includes('big.log'))
    assert.ok(files.includes('big.log.part2'))
    assert.ok(files.includes('big.log.part3'))
    assert.ok(fs.statSync(path.join(dir, 'big.log')).size <= 1024 * 1024)
    assert.ok(fs.statSync(path.join(dir, 'big.log.part2')).size <= 1024 * 1024)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
