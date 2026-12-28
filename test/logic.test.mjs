import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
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
  inputModalitiesFor,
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
  nearestCheckpoint,
  requestStatus,
  buildReportHtml,
  providerAuthFields,
  migrateProviderAuth,
  PROVIDER_API_KEY_REF,
  listSessions,
  resolveSingleSessionReport,
  sessionIdSuffix,
} from '../lib/index.js'
import LocalLlmService from '../lib/index.js'
import { createCtxLogParser } from '../lib/ctx-log.js'
import {
  serverEvents,
  serverLogParts,
  ctxRecordsFromServerLog,
  selectCtxRecords,
  parseArgs,
} from '../lib/report-cli.mjs'
import { marginTokens, MIN_SUMMARY_CALL_BUDGET_TOKENS, resolveSpec, summaryCallBudget, summaryCapTokens, utilizationSummaryTarget } from '../lib/compaction-math.js'
import {
  selectCompactableRange,
  resolveCompactionPlan,
  pruneBeforeCompaction,
  nextCooldownState,
  buildSummarizationInput,
  cappedSummaryBudget,
  summaryReplayFloor,
  shouldShrinkReplay,
  pickReplayInput,
  conversationReasoningEffort,
  thresholdBindingLabel,
  resolveConfig as resolveCompactionEngineConfig,
  LocalCompactionEngine,
} from '../lib/compaction.js'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'

test('host dependencies use the current std:timer service key', () => {
  assert.deepEqual(LocalLlmService.inject, ['subprocess', 'std:timer', 'settings'])
  assert.equal(LocalLlmService.inject.includes('timer'), false)
})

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
                   '--presence-penalty', '-c']) {
    assert.ok(argValue(fast, f) !== null, `默认参数缺少 ${f}`)
  }
})

test('defaultPresetArgs: 四种组合同一模板，只有 -c 不同，--metrics 开关收尾', () => {
  const flags = ['-ngl', '-fa', '-t', '-tb', '-np', '--cache-type-k', '--cache-type-v',
    '--temp', '--top-k', '--top-p', '--min-p', '--repeat-penalty', '--presence-penalty',
    '-c', '--metrics']
  for (const g of PRESET_GROUPS) {
    const rows = defaultPresetArgs(g)
    assert.deepEqual(rows.map((r) => r.flag), flags, `${g} 默认行顺序不一致`)
    assert.equal(rows[rows.length - 1].switch, true, `${g} --metrics 必须是开关`)
    assert.deepEqual(buildPresetArgv(rows).slice(-1), ['--metrics'], `${g} --metrics 未实际发出`)
    assert.equal(argValue(rows, '-c'), g.indexOf('long') >= 0 ? '131072' : '32768')
    assert.equal(argValue(rows, '--reasoning-budget'), null)
    assert.equal(argValue(rows, '--slots'), null)
  }
})

test('defaultPresetArgs: 不残留 -ctk/-ctv 短写法', () => {
  for (const g of PRESET_GROUPS) {
    const flags = defaultPresetArgs(g).map((r) => r.flag)
    assert.ok(!flags.includes('-ctk') && !flags.includes('-ctv'), `${g} 仍含旧短写法`)
    assert.ok(flags.includes('--cache-type-k') && flags.includes('--cache-type-v'))
  }
})

test('normalizePresets: 首次安装四组行一致，仅 -c 随预设', () => {
  const p = normalizePresets({})
  const flagSets = PRESET_GROUPS.map((g) => p[g].map((r) => r.flag).join(','))
  assert.equal(new Set(flagSets).size, 1)
  for (const g of PRESET_GROUPS) {
    assert.equal(argValue(p[g], '-c'), g.indexOf('long') >= 0 ? '131072' : '32768')
    assert.equal(p[g].some((r) => r.flag === '--metrics' && r.switch === true), true)
    assert.equal(p[g].some((r) => r.flag === '--slots'), false)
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

test('inputModalitiesFor: 文本档只声明文本，视觉档声明文本+图片', () => {
  assert.deepEqual(inputModalitiesFor('text'), ['text'])
  assert.deepEqual(inputModalitiesFor('vision'), ['text', 'image'])
  assert.deepEqual(inputModalitiesFor(''), ['text'])
  assert.deepEqual(inputModalitiesFor(undefined), ['text'])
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

test('compaction-math: 压力项按模型条目注册的 maxTokens 全量扣除，不再只扣一成窗口', () => {
  // c/2 预留（0.5W）：全量扣除后阈值退到 ≈ 45%，任何一步满输出都不越界
  const squeezed = resolveSpec({ windowSize: 131072, reserved: 65536 })
  assert.equal(squeezed.thresholdTokens, 131072 - 65536 - marginTokens(131072)) // 58983
  assert.ok(squeezed.thresholdTokens < Math.floor(131072 * 0.7))
  // 比例只作为上限：c/8 预留时比例项绑定
  const loose = resolveSpec({ windowSize: 131072, reserved: 16384 })
  assert.equal(loose.thresholdTokens, Math.floor(131072 * 0.7)) // 91750
  // 256k @0.9 + c/4 预留：压力线绑定在 188416（≈ 71.9%），不再被摘要线或比例线挤压成 86.9%
  const big = resolveSpec({ windowSize: 262144, reserved: 65536, thresholdRatio: 0.9 })
  assert.equal(big.thresholdTokens, 262144 - 65536 - marginTokens(262144)) // 188416
  assert.ok(big.thresholdTokens < big.proportional) // 被压力项钳制
  // 131k @0.9 + c/4：阈值 91751（70%），此前封顶版给的是 111412（85%）
  const long = resolveSpec({ windowSize: 131072, reserved: 32768, thresholdRatio: 0.9 })
  assert.equal(long.thresholdTokens, 131072 - 32768 - marginTokens(131072)) // 91751
  // reserved=0：压力线不绑定，32k@0.9 由摘要项绑定
  const small = resolveSpec({ windowSize: 32768, reserved: 0, thresholdRatio: 0.9 })
  assert.equal(small.thresholdTokens, 32768 - summaryCapTokens(32768) - marginTokens(32768))
  // 极端小窗：摘要上限 + 边距吃满窗口 → 无法触发（上层转为一次性配置警告）
  const dead = resolveSpec({ windowSize: 2048, reserved: 0 })
  assert.equal(dead.thresholdTokens, 0)
})

test('compaction-math: 默认触发比例为 0.7，maxTokens 改动后阈值自动跟随', () => {
  assert.equal(resolveSpec({ windowSize: 32768 }).thresholdTokens, Math.floor(32768 * 0.7))
  assert.equal(resolveSpec({ windowSize: 131072 }).thresholdTokens, Math.floor(131072 * 0.7))
  // 同一窗口下阈值随注册的 maxTokens 单调不增（c/8 与 c/4 都落在比例线上，c/2 才把它压下去）
  const windowSize = 131072
  const byReserve = [16384, 32768, 65536].map((reserved) => resolveSpec({ windowSize, reserved }).thresholdTokens)
  assert.equal(byReserve[0], Math.floor(windowSize * 0.7))
  assert.equal(byReserve[1], Math.floor(windowSize * 0.7))
  assert.ok(byReserve[0] >= byReserve[1] && byReserve[1] > byReserve[2])
  // 任何一步满输出都不越界：阈值 + 预留 + 边距 ≤ 窗口
  for (const reserved of [0, 8192, 16384, 32768, 65536]) {
    for (const w of [32768, 131072, 262144]) {
      const spec = resolveSpec({ windowSize: w, reserved })
      if (spec.thresholdTokens <= 0) {
        // 预留吃满窗口：压缩不可用（上层转为一次性配置警告），非越界
        assert.ok(reserved + spec.margin >= w, `W=${w} reserved=${reserved}`)
        continue
      }
      assert.ok(spec.thresholdTokens + reserved + spec.margin <= w, `W=${w} reserved=${reserved}`)
      assert.ok(spec.thresholdTokens + spec.summaryUpper + spec.margin <= w, `W=${w} 摘要项`)
    }
  }
})

test('compaction-math: 尾巴按 floor(0.25T) 封顶并受比例约束（summaryUpper 仅保留兼容字段）', () => {
  for (const [w, reserved] of [[32768, 8192], [65536, 16384], [131072, 32768], [150000, 37500]]) {
    const spec = resolveSpec({ windowSize: w, reserved })
    assert.equal(spec.tailCap, Math.floor(0.25 * spec.thresholdTokens), `W=${w} tailCap`)
    assert.ok(spec.retainTokens <= spec.tailCap, `W=${w}`)
    assert.ok(spec.retainTokens <= Math.floor((w - reserved) * 0.16), `W=${w}`)
    assert.ok(spec.retainTokens > 0, `W=${w}`)
    assert.equal(spec.summaryUpper, spec.summaryCap) // 兼容字段保留，内部计算不再使用
  }
})

test('compaction-math: summaryCallBudget 按剩余空间推导，不足跳过阈值（4096）返回 null', () => {
  assert.equal(MIN_SUMMARY_CALL_BUDGET_TOKENS, 4096) // 依据实测摘要输出分布（见常量 JSDoc）
  assert.equal(summaryCallBudget(32768, 20000, 1638), 11130)
  assert.equal(summaryCallBudget(131072, 90000, 6553), 34519)
  assert.equal(summaryCallBudget(32768, 32768 - 1638 - 4096, 1638), 4096) // 边界：恰为门槛
  assert.equal(summaryCallBudget(32768, 32768 - 1638 - 4095, 1638), null) // 4095 < 4096
})

test('compaction-math: summaryCapTokens 为 max(8192, floor(0.1W)) 并忽略已废弃的 summaryReserveTokens', () => {
  assert.equal(summaryCapTokens(32768), 8192)         // 8192 地板（32k→8k）
  assert.equal(summaryCapTokens(65536), 8192)         // 64k：0.1W=6553 < 8192 → 8192
  assert.equal(summaryCapTokens(102400), 10240)       // 102.4k 后纯 10% 曲线
  assert.equal(summaryCapTokens(131072), 13107)       // 131k→13107
  assert.equal(summaryCapTokens(262144), 26214)       // 256k→26214
  assert.equal(summaryCapTokens(262144, 6000), 26214) // 旧第二参数被忽略
  assert.equal(summaryCapTokens(262144, 200000), 26214)
  assert.equal(summaryCapTokens(1048576), 104857)     // 1M→104857
  assert.equal(summaryCapTokens(2048), 8192)          // 下限固定 8192
})

test('compaction-math: 阈值加入摘要安全项，小窗被摘要上限压低', () => {
  // 256k @0.9：摘要线（0.1W 封顶）现绑定于比例值之下 → 227738（≈ 86.9%）
  const big = resolveSpec({ windowSize: 262144, reserved: 8192, thresholdRatio: 0.9 })
  assert.equal(big.thresholdTokens, 227738) // 262144 − 26214（0.1W 摘要上限）− 8192（margin）
  // 32k @0.9：摘要项绑定，压到 ~70% 而非 90%
  const small = resolveSpec({ windowSize: 32768, reserved: 0, thresholdRatio: 0.9 })
  assert.equal(small.thresholdTokens, 32768 - summaryCapTokens(32768) - marginTokens(32768)) // 22938
  assert.ok(small.thresholdTokens < Math.floor(32768 * 0.9))
  // summaryUpper 兼容字段与摘要上限取同一值
  assert.equal(small.summaryUpper, summaryCapTokens(32768))
})

test('compaction: cappedSummaryBudget 取动态预算与自适应上限的较小者', () => {
  // 大窗：动态预算大，被窗口 10% 地板绑定（131k→13107）
  assert.equal(cappedSummaryBudget(131072, 90000, 10240), 13107)
  // 小窗：动态预算低于跳过阈值（4096）→ null，不再发出注定截断的请求（回归：旧门槛 1024 时会返回 1130）
  assert.equal(cappedSummaryBudget(32768, 30000, 10240), null) // 动态 1130 < 4096
  // 动态预算越过门槛后仍由动态值绑定
  assert.equal(cappedSummaryBudget(32768, 24000, 10240), 7130) // min(8192, 32768 − 24000 − 1638)
  // 上限抬开后动态余量绑定（回归）：min(26214, 262144 − 233331 − 8192) = 20621
  assert.equal(cappedSummaryBudget(262144, 233331, 10240), 20621)
  // 剩余空间不足 → null（降级）
  assert.equal(cappedSummaryBudget(32768, 31000, 10240), null)
})

test('compaction: 摘要回放降级门槛为 max(2048, 摘要上限的一半)', () => {
  assert.equal(summaryReplayFloor(32768), 4096)    // 上限 8192 → 一半
  assert.equal(summaryReplayFloor(131072), 6553)   // 上限 13107 → 一半
  assert.equal(summaryReplayFloor(262144), 13107)  // 上限 26214 → 一半
  assert.equal(summaryReplayFloor(32768, 0), 4096) // 旧 reserve 参数忽略，上限仍为 8192 → 一半 4096
  // 预算恰好等于门槛（4096，同时是摘要上限的一半）时不降级（常态保 full-tail 的 KV 命中）
  assert.equal(shouldShrinkReplay(32768, 32768 - 1638 - 4096), false)
  // 4095：跌破跳过阈值（MIN_SUMMARY_CALL_BUDGET_TOKENS）→ 动态预算 null → 归入降级
  assert.equal(shouldShrinkReplay(32768, 32768 - 1638 - 4095), true)
  // 大窗门槛随摘要上限抬高（131k：6553）
  assert.equal(shouldShrinkReplay(131072, 117000), false) // 动态 7519 ≥ 6553
  assert.equal(shouldShrinkReplay(131072, 120000), true)  // 动态 4519 < 6553
  // 窗口完全装不下摘要（dynamic=null）也归入降级
  assert.equal(shouldShrinkReplay(32768, 31000), true)
})

/** 摘要回放判定用的会话桩：system + 阴影区 + 保留尾巴，按 token 估算计价。 */
function replaySession(tailChars) {
  const events = [
    { type: 'system/message', data: { role: 'system', content: [{ type: 'text', text: 'SYS' }] } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'SHADOW_START ' + 'x'.repeat(4000) }] } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'TAIL_MARKER ' + 'y'.repeat(tailChars) }] } },
  ]
  return summarySession(events)
}

const replayMeter = { estimateMessage: (message) => Math.ceil(JSON.stringify(message).length / 4) }

test('compaction: full-tail 回放预算不足时降级为只回放阴影区', () => {
  const selection = { shadowedSeqs: [1] }
  // 常态：回放全量（含尾巴）以命中 KV 缓存
  const kept = pickReplayInput(replaySession(200), selection, { meter: replayMeter, fullTail: true, windowSize: 32768 })
  assert.equal(kept.degraded, false)
  assert.ok(JSON.stringify(kept.input).includes('TAIL_MARKER'), '常态回放含保留尾巴')
  assert.ok(JSON.stringify(kept.input).includes('SHADOW_START'), '常态回放含阴影区')
  // 尾巴吃到窗口大半：可用预算跌破门槛 → 只回放阴影区
  const shrunk = pickReplayInput(replaySession(200000), selection, { meter: replayMeter, fullTail: true, windowSize: 32768 })
  assert.equal(shrunk.degraded, true)
  assert.equal(shrunk.windowSize, 32768)
  assert.ok(shrunk.replayTokens > 20000)
  assert.ok(JSON.stringify(shrunk.input).includes('SHADOW_START'), '降级回放仍含阴影区')
  assert.ok(!JSON.stringify(shrunk.input).includes('TAIL_MARKER'), '降级回放不含保留尾巴')
  // 非 full-tail 档（legacy / merge）本来就是阴影区，不参与降级判定
  const legacy = pickReplayInput(replaySession(200000), selection, { meter: replayMeter, fullTail: false, windowSize: 32768 })
  assert.equal(legacy.degraded, false)
  assert.ok(!JSON.stringify(legacy.input).includes('TAIL_MARKER'))
  // 窗口未知（适配器未声明 contextWindow）→ 保持 full-tail
  const unknown = pickReplayInput(replaySession(200000), selection, { meter: replayMeter, fullTail: true })
  assert.equal(unknown.degraded, false)
  assert.ok(JSON.stringify(unknown.input).includes('TAIL_MARKER'))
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

// --- 压缩模式选择器：legacy / merge / merge-full-tail-request ---

/** 带 requestHeader 的会话桩：够 buildSummarizationInput 与裁剪器改写用。 */
function summarySession(events, nodes) {
  const seqs = nodes ?? events.map((_, seq) => seq)
  return {
    surface: { nodes: seqs, replaceGeneration: 0 },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (event) => (event === undefined || event.type !== 'user/message' ? null : event.data),
    requestHeader: () => ({}),
  }
}

/** 伪裁剪器：把大工具结果改写成标记，并从表面删掉一条尾部消息（模拟"变少"）。 */
function fakePruner(marker) {
  return {
    calls: 0,
    pruneSession(session) {
      this.calls += 1
      session.eventAt(1).data.content[0].text = marker
      if (session.surface.nodes.length > 2) session.surface.nodes.splice(2, 1)
    },
  }
}

const toolSessionEvents = () => [
  { type: 'system/message', data: {} },
  { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'RAW_TOOL_OUTPUT '.repeat(80) }] } },
  { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'tail detail' }] } },
]

test('compactionMode: 三档的裁剪时机与默认 retainRatio', () => {
  assert.deepEqual(resolveCompactionPlan('legacy'), { mode: 'legacy', pruneBefore: true, pruneAfter: false, fullTailRequest: false, retainRatio: 0.16 })
  assert.deepEqual(resolveCompactionPlan('merge'), { mode: 'merge', pruneBefore: false, pruneAfter: true, fullTailRequest: false, retainRatio: 0.16 }, 'merge 的 retain 不放大（越大释放越少、首次全量越贵）')
  assert.deepEqual(resolveCompactionPlan('merge-full-tail-request'), { mode: 'merge-full-tail-request', pruneBefore: false, pruneAfter: true, fullTailRequest: true, retainRatio: 0.16 }, 'full-tail 同 merge 的裁剪时机，但摘要回放全量')
  assert.equal(resolveCompactionPlan().mode, 'merge-full-tail-request', '缺省档为 merge-full-tail-request')
  assert.throws(() => resolveCompactionPlan('bogus'), /未知 compactionMode/)
  assert.throws(() => resolveCompactionPlan('no-prune'), /未知 compactionMode/, 'no-prune 已下线')
})

test('merge: 摘要输入取自裁剪前的 surface（裁剪只在摘要提交后发生）', () => {
  const session = summarySession(toolSessionEvents())
  const pruner = fakePruner('PRUNED_MARKER')

  // 1) 压缩前不裁剪
  assert.equal(pruneBeforeCompaction('merge', pruner, session), false)
  assert.equal(pruner.calls, 0)

  // 2) 摘要请求构造输入时，被裁内容仍是原文
  const input = buildSummarizationInput(session, [1, 2])
  const sentText = JSON.stringify(input)
  assert.ok(sentText.includes('RAW_TOOL_OUTPUT'), '摘要输入必须含裁剪前的原始工具结果')
  assert.ok(!sentText.includes('PRUNED_MARKER'), '摘要输入不得含裁剪标记')

  // 3) 摘要提交后（引擎 afterCompaction）才裁剪：表面变小，但已发出的输入不变
  pruner.pruneSession(session)
  assert.equal(pruner.calls, 1)
  assert.equal(session.surface.nodes.length, 2, '裁剪后表面节点数应变少')
  assert.ok(JSON.stringify(buildSummarizationInput(session, [1])).includes('PRUNED_MARKER'))
  // 发送时的序列化快照（sentText）不受后续裁剪影响
  assert.ok(sentText.includes('RAW_TOOL_OUTPUT'), '摘要请求载荷快照不受后续裁剪影响')
})

test('legacy / merge-full-tail-request: 裁剪时机不同，且 legacy 行为保持不变', () => {
  const legacySession = summarySession(toolSessionEvents())
  const legacyPruner = fakePruner('PRUNED_MARKER')
  assert.equal(pruneBeforeCompaction('legacy', legacyPruner, legacySession), true)
  assert.equal(legacyPruner.calls, 1)
  // legacy 的摘要输入是裁剪后的内容（历史行为）
  assert.ok(JSON.stringify(buildSummarizationInput(legacySession, [1, 2])).includes('PRUNED_MARKER'))

  const fullTailSession = summarySession(toolSessionEvents())
  const fullTailPruner = fakePruner('PRUNED_MARKER')
  assert.equal(pruneBeforeCompaction('merge-full-tail-request', fullTailPruner, fullTailSession), false)
  assert.equal(fullTailPruner.calls, 0)
  // full-tail 回放全部节点（含尾巴），且仍为原始内容
  const fullTailInput = JSON.stringify(buildSummarizationInput(fullTailSession, [1, 2]))
  assert.ok(fullTailInput.includes('RAW_TOOL_OUTPUT'), 'full-tail 摘要输入含原始工具结果')
  assert.ok(fullTailInput.includes('tail detail'), 'full-tail 摘要输入含保留尾巴')

  // 没有修剪器时不应报错
  assert.equal(pruneBeforeCompaction('legacy', undefined, legacySession), false)
})

test('压缩后冷却：同一 turn 内不再裁剪/压缩，跨 turn 恢复', () => {
  // 压缩提交置位
  assert.equal(nextCooldownState(false, 'compaction/commit'), true)
  // 同一 turn 内的其它事件保持冷却
  assert.equal(nextCooldownState(true, 'assistant/message'), true)
  assert.equal(nextCooldownState(true, 'tool/result'), true)
  // 下一次 turn/start 解除
  assert.equal(nextCooldownState(true, 'turn/start'), false)
  assert.equal(nextCooldownState(false, 'turn/start'), false)
})

// --- 摘要调用的推理等级继承：prompt 前缀对齐（KV 缓存命中） ---

test('conversationReasoningEffort: 目标为会话自身路由时继承请求头的 reasoningEffort', () => {
  // Qwen4 模板把 effort 值渲染进 prompt 首块；摘要调用不继承就会在第 9 个 token
  // 与对话分叉（实测 lcp=9），整段 KV 前缀缓存作废。
  const session = {
    requestHeader: () => ({ config: { provider: 'dsh-local', model: 'Qwen4-35B-A3B-UD-IQ4_NL', reasoningEffort: 'medium' } }),
  }
  assert.equal(conversationReasoningEffort(session, { provider: 'dsh-local', model: 'Qwen4-35B-A3B-UD-IQ4_NL' }), 'medium')
})

test('conversationReasoningEffort: 跨模型目标 / 无头 / 无等级 → undefined', () => {
  const withEffort = { requestHeader: () => ({ config: { provider: 'dsh-local', model: 'm', reasoningEffort: 'high' } }) }
  // 云端摘要目标（另一模型）：不传——不共享 KV 缓存，且等级可能不被目标模型支持
  assert.equal(conversationReasoningEffort(withEffort, { provider: 'deepseek', model: 'deepseek-chat' }), undefined)
  // 头里没有 reasoningEffort：不传（普通轮同样不传，双方都回退 profile 默认 → 仍对齐）
  const noEffort = { requestHeader: () => ({ config: { provider: 'dsh-local', model: 'm' } }) }
  assert.equal(conversationReasoningEffort(noEffort, { provider: 'dsh-local', model: 'm' }), undefined)
  // 尚无路由头 / 空请求头
  assert.equal(conversationReasoningEffort({ requestHeader: () => ({}) }, { provider: 'dsh-local', model: 'm' }), undefined)
  assert.equal(conversationReasoningEffort({ requestHeader: () => undefined }, { provider: 'dsh-local', model: 'm' }), undefined)
  // 头里 provider/model 为空 → routedTarget 为 undefined
  assert.equal(conversationReasoningEffort({ requestHeader: () => ({ config: { provider: '', model: '' } }) }, { provider: 'dsh-local', model: 'm' }), undefined)
})

test('compactIfNeeded: 冷却只挡压力路径，溢出分支仍在冷却中兜底压缩', async () => {
  const engine = Object.create(LocalCompactionEngine.prototype)
  engine.config = {
    compactionMode: 'merge-full-tail-request',
    thresholdRatio: 0.7,
    retainRatio: 0.16,
    summaryReserveTokens: 10240,
    summarizationProvider: '',
    summarizationModel: '',
    compactionRetries: 1,
    maxOverflowRetries: 1,
    auto: true,
  }
  engine.cooledSessions = new WeakMap()
  engine.warnedTargets = new Set()
  engine.overflowRetries = new WeakMap()
  const events = [
    { type: 'system/message', data: {} },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
  ]
  const session = {
    surface: { nodes: [0, 1, 2], replaceGeneration: 0 },
    eventAt: (seq) => (events[seq] === undefined ? undefined : { ...events[seq], seq }),
    deriveEventMessage: (event) => (event === undefined || event.type !== 'user/message' ? null : event.data),
    requestHeader: () => ({ config: { provider: 'local', model: 'm', maxTokens: 8192 } }),
  }
  const measurement = { nodes: [{ seq: 0, tokens: 10 }, { seq: 1, tokens: 5000 }, { seq: 2, tokens: 5000 }], totalTokens: 10010 }
  engine.ctx = {
    tokenMeter: { measure: () => measurement },
    get: () => undefined,
    logger: { warn: () => {}, info: () => {} },
  }
  const calls = []
  engine.compactRegion = async (start, end) => {
    calls.push({ start, end })
    return { shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: 5000 }
  }
  engine.afterCompaction = () => {}
  const agent = { session }

  // 本回合已压过一次（冷却置位）→ 再次溢出必须仍走压缩，否则请求硬失败
  engine.cooledSessions.set(session, true)
  const overflowed = await engine.compactIfNeeded(agent, 'context-overflow')
  assert.equal(calls.length, 1, '冷却中溢出分支仍应压缩')
  assert.equal(overflowed.shadowedRange.start, 1) // 尾巴按 retainTokens=0 只剩最后一条

  // 同一冷却状态下压力路径仍被挡住（不重复压缩）
  const pressured = await engine.compactIfNeeded(agent, 'pressure')
  assert.equal(pressured, null)
  assert.equal(calls.length, 1, '冷却只挡压力路径')
})

test('compaction-math: retainRatio 只校验各自 (0, 1]，与 thresholdRatio 解耦', () => {
  assert.ok(resolveSpec({ windowSize: 262144, retainRatio: 0.1 }).retainTokens > 0)
  assert.ok(resolveSpec({ windowSize: 262144, retainRatio: 0.16 }).retainTokens > 0)
  // 交叉比例不再拒绝：K 由 tailCap = floor(0.25T) 封顶
  const relaxed = resolveSpec({ windowSize: 131072, reserved: 32768, thresholdRatio: 0.2, retainRatio: 0.3 })
  assert.equal(relaxed.thresholdTokens, 26214)
  assert.equal(relaxed.retainTokens, Math.min(29491, 6553))
  assert.throws(() => resolveSpec({ windowSize: 131072, retainRatio: 0 }), /retainRatio/)
  assert.throws(() => resolveSpec({ windowSize: 131072, retainRatio: 1.5 }), /retainRatio/)
  assert.throws(() => resolveSpec({ windowSize: 131072, thresholdRatio: 0 }), /thresholdRatio/)
})

// --- 阈值模式：default（三线取最小）与 utilization（方案 B） ---

test('thresholdMode: 默认 default 且溢出重试为 1，utilization 默认溢出重试为 3，显式配置优先且非法模式报错', () => {
  const def = resolveCompactionEngineConfig({})
  assert.equal(def.thresholdMode, 'default')
  assert.equal(def.maxOverflowRetries, 1)
  assert.equal(def.thresholdRatio, 0.7)
  assert.equal(def.summaryReserveTokens, 10240) // 兼容字段保留，数值不再参与计算
  assert.equal(def.compactionRetries, 1)
  assert.equal(def.compactionMode, 'merge-full-tail-request')

  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'default' }).maxOverflowRetries, 1)
  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'default', maxOverflowRetries: 4 }).maxOverflowRetries, 4)
  const util = resolveCompactionEngineConfig({ thresholdMode: 'utilization' })
  assert.equal(util.thresholdMode, 'utilization')
  assert.equal(util.maxOverflowRetries, 3)
  assert.equal(util.compactionRetries, 1, 'utilization 只改溢出恢复重试，普通压缩重试保持 1')
  assert.equal(util.compactionMode, 'merge-full-tail-request', '阈值模式与裁剪模式正交')
  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'utilization', compactionMode: 'merge' }).compactionMode, 'merge')
  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'utilization', maxOverflowRetries: 0 }).maxOverflowRetries, 0)
  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'utilization', maxOverflowRetries: 5 }).maxOverflowRetries, 5)

  assert.throws(() => resolveCompactionEngineConfig({ thresholdMode: 'bogus' }), /thresholdMode/)
  assert.throws(() => resolveCompactionEngineConfig({ thresholdMode: 123 }), /thresholdMode/)
  assert.throws(() => resolveSpec({ windowSize: 32768, thresholdMode: 'bogus' }), /thresholdMode/)
  // retainRatio 与 thresholdRatio 交叉约束已移除；各自范围约束保留
  assert.equal(resolveCompactionEngineConfig({ thresholdMode: 'default', thresholdRatio: 0.2, retainRatio: 0.3 }).retainRatio, 0.3)
  assert.doesNotThrow(() => resolveCompactionEngineConfig({ thresholdMode: 'utilization', thresholdRatio: 0.2, retainRatio: 0.3 }))
  assert.throws(() => resolveCompactionEngineConfig({ thresholdRatio: 0 }), /thresholdRatio/)
  assert.throws(() => resolveCompactionEngineConfig({ retainRatio: 0 }), /retainRatio/)
  assert.throws(() => resolveCompactionEngineConfig({ retainRatio: 1.2 }), /retainRatio/)
})

test('thresholdMode: default 与显式 default 的 resolveSpec 逐字段一致，四档触发点与保留量不变', () => {
  for (const [windowSize, reserved] of [[32768, 8192], [131072, 32768], [262144, 65536], [1048576, 262144], [131072, 0]]) {
    const implicit = resolveSpec({ windowSize, reserved })
    const explicit = resolveSpec({ windowSize, reserved, thresholdMode: 'default' })
    assert.deepEqual(explicit, implicit)
  }
  const defaults = [
    [32768, 8192, 22937, 3932],
    [131072, 32768, 91750, 15728],
    [262144, 65536, 183500, 31457],
    [1048576, 262144, 734003, 125829],
  ]
  for (const [windowSize, reserved, expectedT, expectedK] of defaults) {
    const spec = resolveSpec({ windowSize, reserved })
    assert.equal(spec.thresholdTokens, expectedT)
    assert.equal(spec.retainTokens, expectedK)
  }
})

test('thresholdMode: utilization 阈值公式、绑定线与保留尾巴（maxTokens = c/4）', () => {
  const expected = [
    { W: 32768, reserved: 8192, Q: 6144, lineQ: 24986, cap: 30146, T: 24986, label: '摘要预算目标线', tailCap: 6246, K: 3932 },
    { W: 131072, reserved: 32768, Q: 8192, lineQ: 116327, cap: 120586, T: 116327, label: '摘要预算目标线', tailCap: 29081, K: 15728 },
    { W: 262144, reserved: 65536, Q: 16384, lineQ: 237568, cap: 241172, T: 237568, label: '摘要预算目标线', tailCap: 59392, K: 31457 },
    { W: 1048576, reserved: 262144, Q: 16384, lineQ: 1024000, cap: 964689, T: 964689, label: '92%比例帽线', tailCap: 241172, K: 125829 },
  ]
  for (const row of expected) {
    assert.equal(utilizationSummaryTarget(row.W), row.Q)
    const spec = resolveSpec({ windowSize: row.W, reserved: row.reserved, thresholdMode: 'utilization' })
    assert.equal(spec.thresholdTokens, row.T, `W=${row.W} T`)
    assert.equal(spec.summaryTargetLine, row.lineQ)
    assert.equal(spec.proportional, row.cap)
    assert.equal(spec.tailCap, row.tailCap)
    assert.equal(spec.retainTokens, row.K, `W=${row.W} K`)
    assert.equal(thresholdBindingLabel(spec, row.W, row.reserved, 'utilization'), row.label)
    // 默认模式不被新分支污染
    assert.notEqual(resolveSpec({ windowSize: row.W, reserved: row.reserved }).thresholdTokens, row.T)
  }
  const tieSpec = { margin: 100, proportional: 700, summaryCap: 200, thresholdTokens: 700 }
  assert.equal(thresholdBindingLabel(tieSpec, 1000, 200, 'default'), '比例线+压力线+摘要线')
  const tiny = resolveSpec({ windowSize: 2048, reserved: 512, thresholdMode: 'utilization' })
  assert.equal(tiny.thresholdTokens, 0)
  assert.equal(tiny.retainTokens, 0)
  assert.equal(tiny.tailCap, 0)
})

test('thresholdMode: utilization 摘要额度不与 summaryCap 取小，回放降级门槛统一 4096，判定与结果一次复用', () => {
  assert.equal(cappedSummaryBudget(131072, 90000, 10240), 13107)
  assert.equal(cappedSummaryBudget(131072, 90000, 10240, 'default'), 13107)
  assert.equal(cappedSummaryBudget(131072, 90000, 10240, 'utilization'), 34519)
  for (const mode of ['default', 'utilization']) {
    assert.equal(cappedSummaryBudget(32768, 32768 - 1638 - 4096, 10240, mode), 4096)
    assert.equal(cappedSummaryBudget(32768, 32768 - 1638 - 4095, 10240, mode), null)
  }
  assert.equal(summaryReplayFloor(131072, 10240, 'default'), 6553)
  assert.equal(summaryReplayFloor(131072, 10240, 'utilization'), 4096)
  assert.equal(summaryReplayFloor(262144, 10240, 'utilization'), 4096)
  assert.equal(shouldShrinkReplay(131072, 120000), true)
  assert.equal(shouldShrinkReplay(131072, 120000, 10240, 'default'), true)
  assert.equal(shouldShrinkReplay(131072, 120000, 10240, 'utilization'), false)
  assert.equal(shouldShrinkReplay(131072, 120424, 10240, 'utilization'), true) // 预算 4095

  // shouldShrinkReplay 与公开的 budget / floor 逐点等价（跨两模式与边界网格）
  for (const mode of ['default', 'utilization']) {
    for (const windowSize of [8192, 32768, 131072, 262144]) {
      for (let replay = 0; replay <= windowSize; replay += 512) {
        const budget = cappedSummaryBudget(windowSize, replay, 10240, mode)
        const floor = summaryReplayFloor(windowSize, 10240, mode)
        assert.equal(shouldShrinkReplay(windowSize, replay, 10240, mode), budget === null || budget < floor, `${mode} W=${windowSize} R=${replay}`)
      }
    }
  }

  const selection = { shadowedSeqs: [1] }
  let messageCount = 0
  pickReplayInput(replaySession(200), selection, { meter: { estimateMessage: () => { messageCount += 1; return 0 } }, fullTail: true, windowSize: 131072 })
  const fixedMeter = { estimateMessage: () => 120000 / messageCount } // 总回放精确 120000
  const defReplay = pickReplayInput(replaySession(200), selection, { meter: fixedMeter, fullTail: true, windowSize: 131072 })
  assert.equal(defReplay.degraded, true)
  assert.equal(defReplay.budget, 4519)
  assert.equal(defReplay.floor, 6553)
  assert.ok(!JSON.stringify(defReplay.input).includes('TAIL_MARKER'))
  const utilReplay = pickReplayInput(replaySession(200), selection, { meter: fixedMeter, fullTail: true, windowSize: 131072, thresholdMode: 'utilization' })
  assert.equal(utilReplay.degraded, false)
  assert.ok(JSON.stringify(utilReplay.input).includes('TAIL_MARKER'), 'utilization 预算 4519 ≥ 4096 时不砍保留尾巴回放')
  // utilization 预算 null 触发降级时带出的预算与 floor 精确可复用
  const utilNull = pickReplayInput(replaySession(200), selection, { meter: { estimateMessage: () => 120000 }, fullTail: true, windowSize: 32768, thresholdMode: 'utilization' })
  assert.equal(utilNull.degraded, true)
  assert.equal(utilNull.budget, null)
  assert.equal(utilNull.floor, 4096)
})

test('summaryReserveTokens: 显式配置不报错但忽略数值，构造时只打一次弃用警告', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const req = createRequire(import.meta.url)
  const cordisRequire = createRequire(req.resolve('@deepseek-ai/dsh-compaction'))
  const { Context } = await import(pathToFileURL(cordisRequire.resolve('@deepseek-ai/cordis')).href)
  const makeCtx = (warnings) => {
    const ctx = new Context() // 每个实例独立 root，避免 compaction service 重复注册
    ctx.logger = { warn: (m) => warnings.push(m), info: () => {}, error: () => {} }
    return ctx
  }
  const warnings1 = []
  new LocalCompactionEngine(makeCtx(warnings1), { auto: false, summaryReserveTokens: 999 })
  assert.equal(warnings1.length, 1)
  assert.match(warnings1[0], /summaryReserveTokens 已弃用/)

  const warnings2 = []
  new LocalCompactionEngine(makeCtx(warnings2), { auto: false })
  assert.equal(warnings2.length, 0, '未显式配置旧键时不打弃用警告')

  assert.deepEqual(resolveSpec({ windowSize: 32768, reserved: 8192, summaryReserveTokens: 1 }), resolveSpec({ windowSize: 32768, reserved: 8192, summaryReserveTokens: 500000 }))
  assert.equal(cappedSummaryBudget(32768, 20000, 1), cappedSummaryBudget(32768, 20000, 500000))
})

/** 压力路径集成桩：surface 计量可变，compactRegion 打桩记录触发次数。 */
function pressureEngineStub(thresholdMode, windowSize, initialSurface, reserved) {
  const events = [0, 1, 2, 3].map((seq) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'm' + seq }] }, seq }))
  const session = {
    seq: events.length,
    surface: { nodes: [0, 1, 2, 3], replaceGeneration: 0 },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (event) => (event?.type === 'user/message' ? event.data : null),
    requestHeader: () => ({ config: { provider: 'local', model: 'm', maxTokens: reserved } }),
  }
  let surfaceTotal = initialSurface
  const nodes = [0, 1, 2, 3].map((seq) => ({ seq, tokens: 60000, heuristicTokens: 60000 }))
  let compactCalls = 0
  const engine = Object.create(LocalCompactionEngine.prototype)
  engine.config = resolveCompactionEngineConfig({ thresholdMode, compactionRetries: 0 })
  engine.cooledSessions = new WeakMap()
  engine.warnedTargets = new Set()
  engine.overflowRetries = new WeakMap()
  engine.overflowAgents = new WeakMap()
  engine.ctx = {
    tokenMeter: { measure: () => ({ nodes, totalTokens: surfaceTotal }) },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: windowSize } }) },
    logger: { info: () => {}, warn: () => {} },
    get: () => undefined,
  }
  engine.compactRegion = async () => {
    compactCalls += 1
    surfaceTotal = 50000
    session.surface.replaceGeneration += 1
    return { shadowedSeqs: [0], shadowedRange: { start: 0, end: 0 }, shadowedTokenCount: 60000 }
  }
  const agent = { session }
  return { engine, agent, calls: () => compactCalls, regionThresholdMode: () => engine.regionDependencies(agent).thresholdMode }
}

test('thresholdMode: compactIfNeeded 压力路径按模式使用各自触发阈值与尾巴', async () => {
  // 256K surface=200000：default 阈值 183500 触发；utilization 阈值 237568 不触发
  const def = pressureEngineStub('default', 262144, 200000, 65536)
  assert.equal(def.regionThresholdMode(), 'default')
  const defResult = await def.engine.compactIfNeeded(def.agent, 'pressure')
  assert.notEqual(defResult, null)
  assert.equal(def.calls(), 1)

  const utilBelow = pressureEngineStub('utilization', 262144, 200000, 65536)
  assert.equal(utilBelow.regionThresholdMode(), 'utilization')
  assert.equal(await utilBelow.engine.compactIfNeeded(utilBelow.agent, 'pressure'), null)
  assert.equal(utilBelow.calls(), 0)

  // utilization 刚低于阈值不触发，等于阈值（237568）触发
  const utilJustBelow = pressureEngineStub('utilization', 262144, 237567, 65536)
  assert.equal(await utilJustBelow.engine.compactIfNeeded(utilJustBelow.agent, 'pressure'), null)
  const utilAtThreshold = pressureEngineStub('utilization', 262144, 237568, 65536)
  assert.notEqual(await utilAtThreshold.engine.compactIfNeeded(utilAtThreshold.agent, 'pressure'), null)
  assert.equal(utilAtThreshold.calls(), 1)
})

test('thresholdMode: 溢出恢复（agent/request-finish）重试 handler 在 default 允许 1 次、utilization 允许 3 次（冷却中仍生效）', async () => {
  for (const [thresholdMode, maxRetries] of [['default', 1], ['utilization', 3], ['utilization', 2]]) {
    const events = [{ type: 'turn/start', data: { turn: 1 }, seq: 0 }, { type: 'user/message', data: { role: 'user', content: [] }, seq: 1 }]
    const session = {
      seq: events.length,
      surface: { nodes: [1], replaceGeneration: 0 },
      eventAt: (seq) => events[seq],
      deriveEventMessage: (event) => event?.data ?? null,
      requestHeader: () => ({ config: { provider: 'local', model: 'm' } }),
    }
    const agent = { session }
    const handlers = {}
    const engine = Object.create(LocalCompactionEngine.prototype)
    engine.config = resolveCompactionEngineConfig(thresholdMode === 'utilization' && maxRetries === 2 ? { thresholdMode, maxOverflowRetries: 2 } : { thresholdMode })
    engine.warnedTargets = new Set()
    engine.overflowRetries = new WeakMap()
    engine.overflowAgents = new WeakMap()
    engine.cooledSessions = new WeakMap()
    engine.cooledSessions.set(session, true) // 验证冷却不会拦截溢出恢复
    engine.ctx = { on: (event, fn) => { handlers[event] = fn }, logger: { info: () => {}, warn: () => {} } }
    let compactCalls = 0
    engine.compactIfNeeded = async (_agent, trigger) => {
      assert.equal(trigger, 'context-overflow')
      compactCalls += 1
      session.surface.replaceGeneration += 1
      return { shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 }, shadowedTokenCount: 10 }
    }
    engine._registerAutomaticCompaction()
    const onFinish = handlers['agent/request-finish']
    const overflowPayload = () => ({ agent, reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } }, signal: { aborted: false } })
    const next = async () => ({ kind: 'next' })
    for (let i = 0; i < maxRetries; i += 1) {
      const action = await onFinish(overflowPayload(), next)
     assert.deepEqual(action, { kind: 'retry' }, `${thresholdMode} 第 ${i + 1} 次溢出应恢复重试`)
   }
   assert.equal(compactCalls, maxRetries)
   // 第 maxRetries + 1 次连续溢出不再恢复，交回下游 next()
    const exhausted = await onFinish(overflowPayload(), next)
   assert.deepEqual(exhausted, { kind: 'next' })
   assert.equal(compactCalls, maxRetries)
  }
 })

test('agent/request-finish: max-tokens 静默截断也触发溢出恢复（beforeResend 内压缩）', async () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 }, seq: 0 },
    { type: 'user/message', data: { role: 'user', content: [] }, seq: 1 },
    { type: 'assistant/message', data: { message: { content: [] } }, seq: 2 },
  ]
  const session = {
    seq: events.length,
    surface: { nodes: [1, 2], replaceGeneration: 0 },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (event) => event?.data ?? null,
    requestHeader: () => ({ config: { provider: 'local', model: 'm' } }),
  }
  const agent = { session }
  const handlers = {}
  const engine = Object.create(LocalCompactionEngine.prototype)
  engine.config = resolveCompactionEngineConfig({})
  engine.warnedTargets = new Set()
  engine.overflowRetries = new WeakMap()
  engine.overflowAgents = new WeakMap()
  engine.cooledSessions = new WeakMap()
  engine.ctx = {
    on: (event, fn) => { handlers[event] = fn },
    logger: { info: () => {}, warn: () => {} },
    tokenMeter: { measure: () => ({ nodes: [{ seq: 1, tokens: 10 }, { seq: 2, tokens: 10 }], totalTokens: 20 }) },
  }
  let compactCalls = 0
  engine.compactIfNeeded = async (_agent, trigger) => {
    assert.equal(trigger, 'context-overflow')
    compactCalls += 1
    session.surface.replaceGeneration += 1
    return { shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 }, shadowedTokenCount: 10 }
  }
  engine._registerAutomaticCompaction()
  const onFinish = handlers['agent/request-finish']
  const next = async () => ({ kind: 'next' })
  const action = await onFinish({ agent, reason: { kind: 'max-tokens', maxTokens: 16384 }, signal: { aborted: false } }, next)
  assert.equal(action?.kind, 'retry')
  assert.equal(typeof action.beforeResend, 'function')
  await action.beforeResend()
  assert.equal(compactCalls, 1)
  // 默认溢出重试上限 1 已用尽：下一次溢出交回 next()
  const exhausted = await onFinish({ agent, reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } }, signal: { aborted: false } }, next)
  assert.deepEqual(exhausted, { kind: 'next' })
  assert.equal(compactCalls, 1)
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

test('run 保留：serverLogKeep 与 requestLogKeep 分别生效，互不牵连', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-keep-'))
  try {
    for (const id of ['20261210-100000', '20261211-080000', '20261211-090000', '20261211-100000', '20261211-110000']) {
      fs.writeFileSync(path.join(dir, 'llama-server-' + id + '.log'), 's')
      fs.writeFileSync(path.join(dir, 'requests-' + id + '.jsonl'), 'j')
    }
    cleanupOldRuns(dir, '20261211-120000', { serverKeep: 2, requestKeep: 4 })
    const left = fs.readdirSync(dir).sort()
    const server = left.filter((f) => f.startsWith('llama-server-'))
    const request = left.filter((f) => f.startsWith('requests-'))
    // server 2 = current + newest previous; request 4 = current + 3 previous
    assert.deepEqual(server, ['llama-server-20261211-110000.log'])
    assert.deepEqual(request, [
      'requests-20261211-090000.jsonl',
      'requests-20261211-100000.jsonl',
      'requests-20261211-110000.jsonl',
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('run 保留：keep=1 只留当前 run；非法值回退到 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-keep2-'))
  try {
    for (const id of ['20261211-090000', '20261211-100000', '20261211-110000']) {
      fs.writeFileSync(path.join(dir, 'llama-server-' + id + '.log'), 's')
      fs.writeFileSync(path.join(dir, 'requests-' + id + '.jsonl.part2'), 'j')
    }
    cleanupOldRuns(dir, '20261211-120000', { serverKeep: 1, requestKeep: 1 })
    assert.deepEqual(fs.readdirSync(dir).sort(), [])

    for (const id of ['20261211-090000', '20261211-100000', '20261211-110000']) {
      fs.writeFileSync(path.join(dir, 'llama-server-' + id + '.log'), 's')
    }
    // 0 / 负数 / 小数的 keep 不当作“只留当前”，统一回退 2
    cleanupOldRuns(dir, '20261211-120000', { serverKeep: 0, requestKeep: -3 })
    assert.deepEqual(fs.readdirSync(dir).sort(), ['llama-server-20261211-110000.log'])
    cleanupOldRuns(dir, '20261211-120000', { serverKeep: 2.5, requestKeep: NaN })
    assert.deepEqual(fs.readdirSync(dir).sort(), ['llama-server-20261211-110000.log'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeLogging: 保留份数只接受正整数，其它值回退默认', () => {
  const a = normalizeLogging({ serverLogKeep: 0, requestLogKeep: 2.5 }, '/models')
  assert.equal(a.serverLogKeep, 5)
  assert.equal(a.requestLogKeep, 10)
  const b = normalizeLogging({ serverLogKeep: -4, requestLogKeep: '3' }, '/models')
  assert.equal(b.serverLogKeep, 5)
  assert.equal(b.requestLogKeep, 3)
  const c = normalizeLogging({ serverLogKeep: 1, requestLogKeep: 7 }, '/models')
  assert.equal(c.serverLogKeep, 1)
  assert.equal(c.requestLogKeep, 7)
})

test('report-cli: --server-log 自动合并同一 run 的 .part2/.part3 分片', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-log-parts-'))
  try {
    const base = path.join(dir, 'llama-server-20261211-142435.log')
    fs.writeFileSync(base, '[2026-12-11T06:24:00.000Z] srv llama_server: n_ctx_slot = 262144\n')
    fs.writeFileSync(base + '.part2',
      '[2026-12-11T06:29:18.575Z] srv slot: selected slot by LCP similarity, f_sim_best = 0.969 (> 0.100 thold), f_keep = 0.973\n')
    fs.writeFileSync(base + '.part3', '[2026-12-11T06:59:01.017Z] srv slot: n_ctx_slot = 1\n')

    assert.deepEqual(serverLogParts(base), [base, base + '.part2', base + '.part3'])
    // 从中间分片指进来也要回溯到 part1
    assert.deepEqual(serverLogParts(base + '.part2'), [base, base + '.part2', base + '.part3'])

    const ev = serverEvents(base)
    assert.equal(ev.files.length, 3)
    // n_ctx_slot 取首次出现，后面的 verbose 重复行不会把它覆盖
    assert.equal(ev.contextWindow, 262144)
    assert.equal(ev.selects.length, 1)
    assert.equal(ev.selects[0].fSim, 0.969)
    assert.equal(ev.selects[0].fKeep, 0.973)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('report-cli: 分片必须连续，缺号即停止，不会误读别的 run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-log-parts2-'))
  try {
    const base = path.join(dir, 'llama-server-20261211-142435.log')
    fs.writeFileSync(base, '[2026-12-11T06:24:00.000Z] srv llama_server: n_ctx_slot = 8192\n')
    fs.writeFileSync(base + '.part3', '[2026-12-11T06:59:00.000Z] srv slot: n_ctx_slot = 1\n')
    assert.deepEqual(serverLogParts(base), [base])
    assert.equal(serverEvents(base).files.length, 1)
    assert.equal(serverEvents(base).contextWindow, 8192)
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

test('humanRequestLine: ctx 检查点——普通行加数量+位置，压缩行追加读取检查点+距离', () => {
  const base = {
    ts: '2026-12-11T07:30:12.000Z', session: 's1',
    promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000,
    prefillMs: 100, decodeMs: 200, completionTokens: 10, status: 'normal',
  }
  // 普通请求：只有检查点数量+位置，不出现「读取检查点」
  const normal = humanRequestLine({ ...base, purpose: 'normal' }, {
    enabled: true, positions: [129, 3488, 14011], nearest: null, gap: null,
  })
  assert.ok(normal.includes('检查点=3 [129, 3,488, 14,011]'))
  assert.ok(!normal.includes('读取检查点'))
  // 压缩请求：额外显示读取的检查点与距离
  const comp = humanRequestLine({ ...base, purpose: 'compaction' }, {
    enabled: true, positions: [3488, 14011], nearest: 14011, gap: 24174,
  })
  assert.ok(comp.includes('检查点=2 [3,488, 14,011]'))
  assert.ok(comp.includes('读取检查点=14,011（距 prompt 24,174 tokens）'))
  // 未开启 -lv 4：检查点与读取检查点都显示 —
  const off = humanRequestLine({ ...base, purpose: 'compaction' }, {
    enabled: false, positions: [], nearest: null, gap: null,
  })
  assert.ok(off.includes('检查点=—'))
  assert.ok(off.includes('读取检查点=—'))
  // 不传 ctx：与旧行为一致，不出现任何检查点字段
  const legacy = humanRequestLine({ ...base, purpose: 'normal' })
  assert.ok(!legacy.includes('检查点'))
})

test('nearestCheckpoint: 取 ≤ tokens 的最大位置，否则 null', () => {
  assert.equal(nearestCheckpoint([129, 3488, 14011], 14011), 14011)
  assert.equal(nearestCheckpoint([129, 3488, 14011], 14000), 3488)
  assert.equal(nearestCheckpoint([129, 3488, 14011], 100), null)
  assert.equal(nearestCheckpoint([], 500), null)
  assert.equal(nearestCheckpoint([129, 3488], null), null)
  assert.equal(nearestCheckpoint(null, 500), null)
})

test('buildReportHtml: 第 8 区块「上下文与检查点随时间增长」渲染个数/位置切换，无数据省略', () => {
  const records = [
    { kind: 'request', requestId: 'g1', purpose: 'normal', session: 's1',
      startedAt: '2026-12-14T15:00:00.000Z', endedAt: '2026-12-14T15:00:10.000Z',
      promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000, prefillMs: 100, status: 'normal' },
    { kind: 'request', requestId: 'g2', purpose: 'normal', session: 's1',
      startedAt: '2026-12-14T15:01:00.000Z', endedAt: '2026-12-14T15:01:10.000Z',
      promptTokens: 5000, cachedTokens: 0, newPromptTokens: 5000, prefillMs: 200, status: 'normal' },
  ]
  const ctxRecords = [
    { kind: 'ctx-config', ts: '2026-12-14T14:58:00.000Z', max: 8, minSpacing: 8192 },
    { kind: 'ctx-state', ts: '2026-12-14T14:59:00.000Z', positions: [129, 3488], detail: [], taskId: 1, cacheTable: [] },
    { kind: 'ctx-state', ts: '2026-12-14T15:00:30.000Z', positions: [129, 3488, 14011], detail: [], taskId: 2, cacheTable: [] },
  ]
  const html = buildReportHtml(records, { ctxRecords, generatedAt: '2026-12-14T16:00:00.000Z' })
  assert.ok(html.includes('8. 上下文与检查点随时间增长'))
  assert.ok(html.includes('上下文 prompt tokens（左轴）'))
  assert.ok(html.includes('检查点数量（右轴）'))
  assert.ok(html.includes('aria-label="上下文与检查点随时间变化"'))
  // 切换开关 + 检查点位置视图（token 同刻度散点，与上下文同一根轴）
  assert.ok(html.includes('id="ctxTabPos"'))
  assert.ok(html.includes('id="ctxTabCount"'))
  assert.ok(html.includes('id="ctxViewPos"'))
  assert.ok(html.includes('id="ctxViewCount" style="display:none"'))
  assert.ok(html.includes('检查点位置（token，与上下文同刻度）'))
  assert.ok(html.includes('aria-label="检查点位置与上下文（同刻度）"'))
  assert.ok(html.includes('opacity="0.45"'))
  assert.ok(html.includes('检查点位置 14,011 tok'))
  // 有请求但无 ctx 记录：仍渲染（仅上下文曲线），并注明无检查点数据；无检查点则无切换开关
  const noCtx = buildReportHtml(records, { generatedAt: '2026-12-14T16:00:00.000Z' })
  assert.ok(noCtx.includes('8. 上下文与检查点随时间增长'))
  assert.ok(noCtx.includes('仅显示上下文曲线'))
  assert.ok(!noCtx.includes('id="ctxTabPos"'))
  assert.ok(!noCtx.includes('检查点位置（token，与上下文同刻度）'))
  // 请求缺 promptTokens 且无 ctx：第 8 区块整体省略
  const noPrompt = buildReportHtml([
    { kind: 'request', requestId: 'np', purpose: 'normal', session: 's1',
      startedAt: '2026-12-14T15:00:00.000Z', status: 'normal' },
  ], { generatedAt: '2026-12-14T16:00:00.000Z' })
  assert.ok(!noPrompt.includes('8. 上下文与检查点随时间增长'))
})

test('ctx-log: state().enabled 反映是否见过 checkpoint 配置行', () => {
  const parser = createCtxLogParser()
  assert.equal(parser.state().enabled, false)
  parser.feedLine('context checkpoints enabled, max = 8, min spacing = 8192')
  assert.equal(parser.state().enabled, true)
  assert.deepEqual(parser.state().positions, [])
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

test('ctx-log: config + create/erase events update the checkpoint set and ctx-state', () => {
  const records = []
  const parser = createCtxLogParser({ onRecord: (rec) => records.push(rec) })
  parser.feedLine('[2026-12-14T14:58:22.852Z] I srv load_model: context checkpoints enabled, max = 8, min spacing = 8192')
  parser.feedLine('[2026-12-14T15:42:21.963Z] I slot create_check: id 0 | task 2127 | created context checkpoint 4 of 8 (pos_min = 14011, pos_max = 14011, n_tokens = 18008, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:42:21.964Z] I slot create_check: id 0 | task 2127 | created context checkpoint 5 of 8 (pos_min = 5892, pos_max = 5892, n_tokens = 9889, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:42:35.665Z] I slot create_check: id 0 | task 2127 | erasing context checkpoint too close to a later one (pos_min = 5892, pos_max = 5892, n_tokens = 9889, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T16:31:27.000Z] I slot create_check: id 0 | task 3784 | created context checkpoint 8 of 8 (pos_min = 9943, pos_max = 9943, n_tokens = 9944, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T16:31:28.022Z] W slot create_check: id 0 | task 3784 | erasing old context checkpoint (pos_min = 9943, pos_max = 9943, n_tokens = 9944, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T16:32:00.000Z] I slot create_check: id 0 | task 2876 | created context checkpoint 1 of 8 (pos_min = 3488, pos_max = 3488, n_tokens = 3489, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T16:32:01.000Z] I slot operator(): id 0 | task 2876 | erased invalidated context checkpoint (pos_min = 3488, pos_max = 3488, n_tokens = 3489, n_swa = 0, pos_next = 0, size = 71.522 MiB)')
  parser.flush()

  const config = records.find((r) => r.kind === 'ctx-config')
  assert.equal(config.max, 8)
  assert.equal(config.minSpacing, 8192)
  assert.equal(config.ts, '2026-12-14T14:58:22.852Z')

  const events = records.filter((r) => r.kind === 'ctx-event')
  assert.deepEqual(events.map((e) => e.op), [
    'create', 'create', 'erase-close', 'create', 'erase-old', 'create', 'erase-invalid',
  ])
  const create = events[0]
  assert.equal(create.slot, 0)
  assert.equal(create.taskId, 2127)
  assert.equal(create.posMin, 14011)
  assert.equal(create.posMax, 14011)
  assert.equal(create.nTokens, 18008)
  assert.equal(create.sizeMiB, 71.522)
  assert.equal(create.seq, 4)
  assert.equal(create.max, 8)
  const invalid = events.find((e) => e.op === 'erase-invalid')
  assert.equal(invalid.slot, 0)
  assert.equal(invalid.taskId, 2876)
  assert.equal(invalid.posMin, 3488)
  assert.equal(invalid.nSwa, 0)
  assert.equal(invalid.posNext, 0)

  const states = records.filter((r) => r.kind === 'ctx-state')
  assert.equal(states.length, 7)
  assert.deepEqual(states[0].positions, [14011])
  assert.deepEqual(states[0].detail, [{ pos: 14011, nTokens: 18008, sizeMiB: 71.522 }])
  assert.deepEqual(states[states.length - 1].positions, [14011])
  assert.deepEqual(parser.state().positions, [14011])
})

test('ctx-log: a task check flushes one ctx-check with against, erased, fullReprocess and positions', () => {
  const records = []
  const parser = createCtxLogParser({ onRecord: (rec) => records.push(rec) })
  parser.feedLine('[2026-12-14T14:58:22.852Z] srv load_model: context checkpoints enabled, max = 8, min spacing = 8192')
  parser.feedLine('[2026-12-14T15:42:21.662Z] I slot operator(): id 0 | task 2127 | new prompt, n_ctx_slot = 262144, n_keep = 0, task.n_tokens = 19291')
  parser.feedLine('[2026-12-14T15:42:21.662Z] I slot operator(): id 0 | task 2127 | cached n_tokens = 18006, memory_seq_rm [14010, end)')
  parser.feedLine('[2026-12-14T15:42:21.963Z] I slot create_check: id 0 | task 2127 | created context checkpoint 1 of 8 (pos_min = 3488, pos_max = 3488, n_tokens = 3489, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:42:21.964Z] I slot create_check: id 0 | task 2127 | created context checkpoint 2 of 8 (pos_min = 14011, pos_max = 14011, n_tokens = 18008, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:42:21.965Z] I slot create_check: id 0 | task 2127 | created context checkpoint 3 of 8 (pos_min = 14290, pos_max = 14290, n_tokens = 19287, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I slot operator(): id 0 | task 2876 | new prompt, n_ctx_slot = 262144, n_keep = 0, task.n_tokens = 192')
  parser.feedLine('[2026-12-14T15:56:55.531Z] I slot operator(): id 0 | task 2876 | cached n_tokens = 0, memory_seq_rm [0, end)')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I srv operator(): checking checkpoint with [14290, 14290] against 9...')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I srv operator(): checking checkpoint with [14011, 14011] against 9...')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I srv operator(): checking checkpoint with [3488, 3488] against 9...')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I slot operator(): id 0 | task 2876 | forcing full prompt re-processing due to lack of cache data (likely due to SWA)')
  parser.feedLine('[2026-12-14T15:56:55.531Z] I slot operator(): id 0 | task 2876 | erased invalidated context checkpoint (pos_min = 3488, pos_max = 3488, n_tokens = 3489, n_swa = 0, pos_next = 0, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:56:55.531Z] I slot operator(): id 0 | task 2876 | erased invalidated context checkpoint (pos_min = 14011, pos_max = 14011, n_tokens = 18008, n_swa = 0, pos_next = 0, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:56:55.531Z] I slot operator(): id 0 | task 2876 | erased invalidated context checkpoint (pos_min = 14290, pos_max = 14290, n_tokens = 19287, n_swa = 0, pos_next = 0, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:57:45.908Z] I slot release: id 0 | task 2876 | stop processing: n_tokens = 188, truncated = 0')
  parser.flush()

  const checks = records.filter((r) => r.kind === 'ctx-check')
  // The first task's pending check is flushed by the next task's new-prompt.
  assert.equal(checks.length, 2)
  assert.equal(checks[0].taskId, 2127)
  const check = checks.find((r) => r.taskId === 2876)
  assert.equal(check.ts, '2026-12-14T15:57:45.908Z')
  assert.equal(check.slot, 0)
  assert.equal(check.promptTokens, 192)
  assert.equal(check.cachedTokensAtStart, 0)
  assert.equal(check.against, 9)
  assert.equal(check.againstAmbiguous, undefined)
  assert.equal(check.fullReprocess, true)
  assert.deepEqual(check.positionsBefore, [3488, 14011, 14290])
  assert.deepEqual(check.checked, [[14290, 14290], [14011, 14011], [3488, 3488]])
  assert.deepEqual(check.erased, [3488, 14011, 14290])
  assert.deepEqual(check.positionsAfter, [])
  parser.flush()
  assert.equal(records.filter((r) => r.kind === 'ctx-check').length, 2, 'second flush must not duplicate')
})

test('ctx-log: conflicting against values keep the first and set againstAmbiguous', () => {
  const records = []
  const parser = createCtxLogParser({ onRecord: (rec) => records.push(rec) })
  parser.feedLine('[2026-12-14T15:00:00.000Z] I slot operator(): id 0 | task 7 | new prompt, n_ctx_slot = 262144, n_keep = 0, task.n_tokens = 100')
  parser.feedLine('[2026-12-14T15:00:00.001Z] I srv operator(): checking checkpoint with [10, 10] against 9...')
  parser.feedLine('[2026-12-14T15:00:00.002Z] I srv operator(): checking checkpoint with [20, 20] against 8...')
  parser.feedLine('[2026-12-14T15:00:01.000Z] I slot release: id 0 | task 7 | stop processing: n_tokens = 100, truncated = 0')
  const check = records.find((r) => r.kind === 'ctx-check')
  assert.equal(check.against, 9)
  assert.equal(check.againstAmbiguous, true)
})

test('ctx-log: chunked push buffers partial lines, gating skips ordinary lines, cacheTable rides next state', () => {
  const records = []
  const parser = createCtxLogParser({ onRecord: (rec) => records.push(rec) })
  parser.feedLine('[2026-12-14T15:00:00.000Z] 1.00.0 I sched_reserve: reserve took 21.28 ms')
  parser.feedLine('[2026-12-14T15:00:00.001Z] 1.00.1 I slot print_timing: id 0 | task 1 | prompt processing, n_tokens = 1')
  assert.equal(records.length, 0)

  parser.push('[2026-12-14T15:42:21.963Z] I slot create_check: id 0 | task 2127 | created context checkpoint 4 of 8 (pos_min = 14011')
  parser.push(', pos_max = 14011, n_tokens = 18008, size = 71.522 MiB)\n')
  assert.equal(records.filter((r) => r.kind === 'ctx-event').length, 1)
  assert.equal(records.filter((r) => r.kind === 'ctx-event')[0].posMin, 14011)

  parser.feedLine('[2026-12-14T15:56:55.529Z] I srv update: - prompt 000001EDE7025760: 21907 tokens, checkpoints: 3, 600.611 MiB')
  parser.feedLine('[2026-12-14T15:56:55.529Z] I srv update: - prompt 000001EDE7025761: 100 tokens, checkpoints: 1, 10.000 MiB')
  parser.feedLine('[2026-12-14T15:56:55.530Z] I slot create_check: id 0 | task 2876 | created context checkpoint 1 of 8 (pos_min = 14290, pos_max = 14290, n_tokens = 19287, size = 71.522 MiB)')
  parser.feedLine('[2026-12-14T15:56:55.531Z] I slot create_check: id 0 | task 2876 | created context checkpoint 2 of 8 (pos_min = 3488, pos_max = 3488, n_tokens = 3489, size = 71.522 MiB)')
  const states = records.filter((r) => r.kind === 'ctx-state')
  assert.equal(states.length, 3)
  assert.deepEqual(states[0].cacheTable, [])
  assert.equal(states[1].cacheTable.length, 2)
  assert.equal(states[1].cacheTable[0].promptId, '000001EDE7025760')
  assert.equal(states[1].cacheTable[0].tokens, 21907)
  assert.equal(states[1].cacheTable[0].checkpoints, 3)
  assert.equal(states[1].cacheTable[0].sizeMiB, 600.611)
  assert.deepEqual(states[2].cacheTable, [])

  parser.push('[2026-12-14T16:00:00.000Z] I slot create_check: id 0 | task 3000 | created context checkpoint 1 of 8 (pos_min = 500, pos_max = 500, n_tokens = 501, size = 71.522 MiB)')
  parser.flush()
  assert.ok(records.some((r) => r.kind === 'ctx-event' && r.posMin === 500), 'dangling line is processed on flush')
})

test('report-cli: ctx 提取可合并 server log 分片；requests.jsonl 已有 ctx 记录时优先且不重复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctx-log-'))
  try {
    const base = path.join(dir, 'llama-server-20261214-225802.log')
    fs.writeFileSync(base, [
      '[2026-12-14T14:58:22.852Z] I srv load_model: context checkpoints enabled, max = 8, min spacing = 8192',
      '[2026-12-14T15:56:55.530Z] I slot operator(): id 0 | task 2876 | new prompt, n_ctx_slot = 262144, n_keep = 0, task.n_tokens = 192',
      '[2026-12-14T15:56:55.531Z] I slot operator(): id 0 | task 2876 | cached n_tokens = 0, memory_seq_rm [0, end)',
    ].join('\n') + '\n')
    fs.writeFileSync(base + '.part2', [
      '[2026-12-14T15:56:55.532Z] I slot create_check: id 0 | task 2876 | created context checkpoint 1 of 8 (pos_min = 129, pos_max = 129, n_tokens = 130, size = 71.522 MiB)',
      '[2026-12-14T15:56:55.533Z] I srv operator(): checking checkpoint with [129, 129] against 9...',
      '[2026-12-14T15:57:45.908Z] I slot release: id 0 | task 2876 | stop processing: n_tokens = 188, truncated = 0',
    ].join('\n') + '\n')

    const fromLog = ctxRecordsFromServerLog(base)
    assert.ok(fromLog.some((r) => r.kind === 'ctx-config' && r.max === 8))
    const check = fromLog.find((r) => r.kind === 'ctx-check')
    assert.equal(check.against, 9)
    assert.deepEqual(check.positionsBefore, [129])

    const request = { kind: 'request', requestId: 'r1', startedAt: '2026-12-14T15:56:55.530Z' }
    const embedded = [{ kind: 'ctx-config', ts: '2026-12-14T14:58:22.852Z', max: 4, minSpacing: 1024 }]
    const fromJsonl = selectCtxRecords([request, ...embedded], base)
    assert.equal(fromJsonl.source, 'requests-jsonl')
    assert.deepEqual(fromJsonl.records, embedded)
    const fromServer = selectCtxRecords([request], base)
    assert.equal(fromServer.source, 'server-log')
    assert.ok(fromServer.records.length > 0)
    const none = selectCtxRecords([request], null)
    assert.deepEqual(none, { records: [], source: null })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('run 日志：ctx 记录实时写入 jsonl，close 时 flush 悬挂 ctx-check，报告含 ctx 区块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-ctx-'))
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
    svc._onServerChunk(Buffer.from('context checkpoints enabled, max = 8, min spacing = 8192\n'), 'stdout')
    svc._onServerChunk(Buffer.from('I slot operator(): id 0 | task 2876 | new prompt, n_ctx_slot = 262144, n_keep = 0, task.n_tokens = 192\n'), 'stdout')
    svc._onServerChunk(Buffer.from('I slot operator(): id 0 | task 2876 | cached n_tokens = 0, memory_seq_rm [0, end)\n'), 'stdout')
    svc._onServerChunk(Buffer.from('I slot create_check: id 0 | task 2876 | created context checkpoint 1 of 8 (pos_min = 129, pos_max = 129, n_tokens = 130, size = 71.522 MiB)\n'), 'stdout')
    svc._onServerChunk(Buffer.from('I srv operator(): checking checkpoint with [129, 129] against 9...\n'), 'stdout')
    const t0 = Date.now()
    svc._writeRequest({
      ts: new Date(t0).toISOString(), kind: 'request', source: 'proxy', requestId: 'r-ctx',
      purpose: 'compaction', session: 's1', status: 'normal',
      startedAt: new Date(t0).toISOString(), endedAt: new Date(t0 + 50).toISOString(),
      promptTokens: 500, cachedTokens: 0, newPromptTokens: 500, prefillMs: 10,
      completionTokens: 1, decodeMs: 5, totalMs: 100,
    })
    const runId = svc.run.runId
    svc._closeLogs()

    const jsonl = fs.readFileSync(path.join(dir, 'requests-' + runId + '.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line))
    const kinds = jsonl.map((r) => r.kind)
    assert.ok(kinds.includes('ctx-config'))
    assert.ok(kinds.includes('ctx-event'))
    assert.ok(kinds.includes('ctx-state'))
    assert.ok(kinds.includes('ctx-check'))
    const check = jsonl.find((r) => r.kind === 'ctx-check')
    assert.equal(check.taskId, 2876)
    assert.deepEqual(check.positionsBefore, [129])
    assert.equal(check.against, 9)
    assert.equal(check.promptTokens, 192)
    assert.equal(check.fullReprocess, false)
    const human = fs.readFileSync(path.join(dir, 'requests-' + runId + '.txt'), 'utf8')
    assert.ok(!human.includes('ctx-'), 'ctx records stay out of the human-readable file')

    const report = svc.generateReport()
    const html = fs.readFileSync(report.path, 'utf8')
    assert.ok(html.includes('9. ctx 检查点与压缩距离'))
    assert.ok(html.includes('压缩离最近 ctx 平均距离'))
    assert.ok(html.includes('63 tok'))
    assert.ok(html.includes('token 不一致'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildReportHtml: compaction joins nearest ctx-check and renders gap; no ctx -> section omitted', () => {
  const records = [{
    kind: 'request', requestId: 'r-comp', purpose: 'compaction', session: 's1',
    startedAt: '2026-12-14T15:56:55.530Z', endedAt: '2026-12-14T15:57:45.908Z',
    promptTokens: 38185, cachedTokens: 0, newPromptTokens: 38185,
    prefillMs: 1000, completionTokens: 100, decodeMs: 2000, status: 'normal',
  }]
  const ctxRecords = [
    { kind: 'ctx-config', ts: '2026-12-14T14:58:22.852Z', max: 8, minSpacing: 8192 },
    { kind: 'ctx-event', ts: '2026-12-14T15:42:21.963Z', op: 'create', slot: 0, taskId: 2127,
      posMin: 14290, posMax: 14290, nTokens: 19287, sizeMiB: 71.522, seq: 3, max: 8 },
    { kind: 'ctx-state', ts: '2026-12-14T15:42:21.964Z', positions: [3488, 14011, 14290],
      detail: [{ pos: 14290, nTokens: 19287, sizeMiB: 71.522 }], taskId: 2127, cacheTable: [] },
    { kind: 'ctx-check', ts: '2026-12-14T15:57:45.908Z', taskId: 2876, slot: 0,
      promptTokens: 38185, cachedTokensAtStart: 0, against: 9,
      positionsBefore: [3488, 14011, 14290], checked: [[14290, 14290]],
      erased: [3488, 14011, 14290], fullReprocess: true, positionsAfter: [] },
  ]
  const html = buildReportHtml(records, {
    ctxRecords, ctxSource: 'server-log', generatedAt: '2026-12-14T16:00:00.000Z',
  })
  assert.ok(html.includes('9. ctx 检查点与压缩距离'))
  assert.ok(html.includes('压缩离最近 ctx 平均距离'))
  assert.ok(html.includes('23,895'))
  assert.ok(html.includes('由 llama-server 日志补解析'))
  assert.ok(html.includes('ctx-event 全清单（1 条）'))
  assert.ok(html.includes('ctx-state 变动史（1 条）'))

  const noCtx = buildReportHtml(records, { generatedAt: '2026-12-14T16:00:00.000Z' })
  assert.ok(!noCtx.includes('9. ctx 检查点与压缩距离'))
  assert.ok(!noCtx.includes('压缩离最近 ctx 平均距离'))
})

test('buildReportHtml: no checkpoint before the prompt renders a missing gap as —, never 0', () => {
  const end = '2026-12-14T15:57:45.908Z'
  const html = buildReportHtml([{
    kind: 'request', requestId: 'r-comp', purpose: 'compaction', session: 's1',
    startedAt: '2026-12-14T15:56:55.530Z', endedAt: end,
    promptTokens: 500, cachedTokens: 0, newPromptTokens: 500,
    prefillMs: 1000, completionTokens: 100, decodeMs: 2000, status: 'normal',
  }], {
    ctxRecords: [{
      kind: 'ctx-check', ts: end, taskId: 1, slot: 0, promptTokens: 500,
      cachedTokensAtStart: 0, against: 9, positionsBefore: [1000],
      checked: [[1000, 1000]], erased: [], fullReprocess: false, positionsAfter: [1000],
    }],
    generatedAt: end,
  })
  const card = /<div class="k">压缩离最近 ctx 平均距离<\/div><div class="v">([^<]*)<\/div>/.exec(html)
  assert.equal(card[1], '—')
  assert.ok(html.includes('<td class="num">—</td><td class="num">—</td><td class="num">9</td>'))
})

test('buildReportHtml: prefers the ctx-check whose promptTokens matches the compaction request', () => {
  const html = buildReportHtml([{
    kind: 'request', requestId: 'r-comp', purpose: 'compaction', session: 's1',
    startedAt: '2026-12-14T17:49:36.145Z', endedAt: '2026-12-14T17:53:08.159Z',
    promptTokens: 88754, cachedTokens: 0, newPromptTokens: 88754,
    prefillMs: 1000, completionTokens: 100, decodeMs: 2000, status: 'normal',
  }], {
    ctxRecords: [
      // A previous task's check, closer to the request start but wrong.
      { kind: 'ctx-check', ts: '2026-12-14T17:49:36.097Z', taskId: 24387, slot: 0,
        promptTokens: 130545, cachedTokensAtStart: 0, against: null,
        positionsBefore: null, checked: [], erased: [], fullReprocess: false, positionsAfter: [] },
      // The compaction task's own check (same prompt token count).
      { kind: 'ctx-check', ts: '2026-12-14T17:53:08.158Z', taskId: 24619, slot: 0,
        promptTokens: 88754, cachedTokensAtStart: 0, against: 9,
        positionsBefore: [88604], checked: [[88604, 88604]], erased: [88604],
        fullReprocess: true, positionsAfter: [88749] },
    ],
    generatedAt: '2026-12-14T17:54:00.000Z',
  })
  const card = /<div class="k">压缩离最近 ctx 平均距离<\/div><div class="v">([^<]*)<\/div>/.exec(html)
  assert.equal(card[1], '150 tok')
  assert.ok(html.includes('<td class="num">88,604</td><td class="num">150</td><td class="num">9</td>'))
  assert.ok(!html.includes('token 不一致'))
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

test('provider auth: 有密钥时只写 apiKeyEnv，不再写 Authorization 头', () => {
  assert.deepEqual(providerAuthFields('114514', true), { apiKeyEnv: PROVIDER_API_KEY_REF })
  assert.equal('headers' in providerAuthFields('114514', true), false)
  assert.deepEqual(providerAuthFields('114514', false), { headers: { authorization: 'Bearer 114514' } })
  assert.deepEqual(providerAuthFields('', true), { headers: { authorization: 'Bearer dsh-local-llm' } })
})

test('migrateProviderAuth: 移除旧头、保留其他头、幂等', () => {
  const p = {
    apiKey: 'legacy-direct-field',
    apiKeyEnv: undefined,
    headers: { authorization: 'Bearer 114514', 'x-extra': '1' },
  }
  assert.equal(migrateProviderAuth(p, '114514', true), true)
  assert.equal(p.apiKeyEnv, PROVIDER_API_KEY_REF)
  assert.equal('apiKey' in p, false)
  assert.deepEqual(p.headers, { 'x-extra': '1' })
  assert.equal(migrateProviderAuth(p, '114514', true), false)
  assert.equal(p.apiKeyEnv, PROVIDER_API_KEY_REF)
  assert.deepEqual(p.headers, { 'x-extra': '1' })
})

test('syncProviderConfig: 切槽/切模式把模型条目的输入类型同步成文本或文本+图片', async () => {
  let provider = {
    displayName: 'Local LLM',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:55555/v1',
    defaultInput: ['text', 'image'],
    models: [
      { id: 'alpha', name: 'alpha', contextWindow: 32768, maxTokens: 8192 },
      { id: 'beta', name: 'beta', contextWindow: 32768, maxTokens: 8192 },
    ],
  }
  let revision = 1
  const mutations = []
  const svc = Object.create(LocalLlmService.prototype)
  svc.CFG = {
    port: 55555,
    settingsNs: 'llm-pi-ai',
    apiKey: '',
    logging: null,
    slots: {
      a: {
        alias: 'alpha',
        presets: {
          'text:fast': [{ flag: '-c', value: '32768' }],
          'text:long': [{ flag: '-c', value: '131072' }],
          'vision:fast': [{ flag: '-c', value: '32768' }],
        },
      },
      b: {
        alias: 'beta',
        presets: {
          'text:fast': [{ flag: '-c', value: '32768' }],
          'vision:fast': [{ flag: '-c', value: '32768' }],
        },
      },
    },
  }
  svc.ctx = {
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: { 'dsh-local': provider } } }],
      mutate: async (ns, ops) => {
        mutations.push(JSON.parse(JSON.stringify(ops[0].value['dsh-local'])))
        provider = ops[0].value['dsh-local']
        revision += 1
      },
    },
  }
  const sync = async (slot, mode, preset) => {
    const before = mutations.length
    svc.slot = slot
    svc.mode = mode
    svc.preset = preset
    svc.syncProviderConfig()
    await new Promise((r) => setTimeout(r, 0))
    return mutations.length - before
  }
  const entry = (id) => provider.models.find((m) => m.id === id)

  // 文本档槽位 A：条目只声明文本，视觉槽条目不动（仍继承 provider 默认）。
  assert.equal(await sync('a', 'text', 'fast'), 1)
  assert.deepEqual(entry('alpha').input, ['text'])
  assert.equal('input' in entry('beta'), false)
  assert.deepEqual(provider.defaultInput, ['text', 'image'])

  // 同一槽切到视觉档：条目变成文本+图片。
  assert.equal(await sync('a', 'vision', 'fast'), 1)
  assert.deepEqual(entry('alpha').input, ['text', 'image'])

  // 值未变时不再写设置（幂等）。
  assert.equal(await sync('a', 'vision', 'fast'), 0)

  // 切到槽位 B（视觉档）：B 的条目同步，A 的条目保持上次结果。
  assert.equal(await sync('b', 'vision', 'fast'), 1)
  assert.deepEqual(entry('beta').input, ['text', 'image'])
  assert.deepEqual(entry('alpha').input, ['text', 'image'])

  // 回到槽位 A 文本档 + 长上下文：输入类型与 -c 派生值一起回到文本档。
  assert.equal(await sync('a', 'text', 'long'), 1)
  assert.deepEqual(entry('alpha').input, ['text'])
  assert.equal(entry('alpha').contextWindow, 131072)
  assert.equal(entry('alpha').maxTokens, 32768)
  assert.deepEqual(entry('beta').input, ['text', 'image'])
})

test('_migrateProviderSecret: 存量 authorization 头迁到 apiKeyEnv 且幂等', async () => {
  const stored = []
  const mutations = []
  let provider = {
    displayName: 'Local LLM',
    headers: { authorization: 'Bearer 114514', 'x-extra': '1' },
  }
  const svc = Object.create(LocalLlmService.prototype)
  svc.CFG = { apiKey: '', settingsNs: 'llm-pi-ai' }
  svc.ctx = {
    get: (name) => name === 'credentials' ? {
      set: async (ref, value) => { stored.push([ref, value]) },
      unset: async () => {},
      resolve: async () => stored.length ? { value: stored[stored.length - 1][1] } : undefined,
    } : undefined,
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', revision: 1, value: { providers: { 'dsh-local': provider } } }],
      mutate: async (ns, ops) => { mutations.push(ops[0].value); provider = ops[0].value['dsh-local'] },
    },
  }
  await svc._migrateProviderSecret()
  assert.deepEqual(stored, [[PROVIDER_API_KEY_REF, '114514']])
  assert.equal(provider.apiKeyEnv, PROVIDER_API_KEY_REF)
  assert.deepEqual(provider.headers, { 'x-extra': '1' })
  const first = mutations.length
  await svc._migrateProviderSecret()
  assert.equal(mutations.length, first)
})

test('addProviders: 密钥写入凭据服务，provider 结构无自定义 Authorization', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-provider-auth-'))
  const slotDir = path.join(home, 'models')
  fs.mkdirSync(slotDir)
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    fs.writeFileSync(path.join(home, 'local-llm.config.json'), JSON.stringify({
      llamaDir: slotDir,
      apiKey: '114514',
      settingsNs: 'llm-pi-ai',
      slots: {
        a: {
          dir: slotDir, file: 'model.gguf', alias: 'alpha',
          presets: { 'text:fast': [{ flag: '-c', value: '32768', switch: false }] },
        },
        b: { dir: slotDir, file: '', alias: '', presets: {} },
      },
    }, null, 2), 'utf8')
    const stored = []
    let mutated = null
    const svc = Object.create(LocalLlmService.prototype)
    svc.config = {}
    svc.status = 'stopped'
    svc.ctx = {
      get: (name) => name === 'credentials' ? {
        set: async (ref, value) => { stored.push([ref, value]) },
        unset: async () => {},
      } : undefined,
      settings: {
        describe: () => [{ ns: 'llm-pi-ai', revision: 1, value: { providers: {} } }],
        mutate: async (ns, ops) => { mutated = ops[0].value },
      },
    }
    await svc.addProviders()
    assert.deepEqual(stored, [[PROVIDER_API_KEY_REF, '114514']])
    const provider = mutated['dsh-local']
    assert.equal(provider.apiKeyEnv, PROVIDER_API_KEY_REF)
    assert.equal('headers' in provider, false)
    assert.equal('apiKey' in provider, false)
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

test('buildReportHtml: 逐请求表、事件时间轴、归因、浪费排行与诊断降级', () => {
  const at = (s) => Date.parse('2026-12-11T00:00:' + String(s).padStart(2, '0') + 'Z')
  const req = (id, purpose, start, end, prompt, cached, extra = {}) => ({
    kind: 'request', requestId: id, purpose, session: 's1',
    startedAt: new Date(at(start)).toISOString(), endedAt: new Date(at(end)).toISOString(),
    promptTokens: prompt, cachedTokens: cached, newPromptTokens: prompt - cached,
    prefillMs: extra.prefillMs ?? 1000, status: extra.status || 'normal',
    toolSchemaHash: extra.toolSchemaHash, maxTokens: extra.maxTokens,
  })
  const records = [
    req('title-1', 'session-title', 0, 1, 200, 0),
    req('normal-1', 'normal', 2, 10, 5000, 0),
    req('review-1', 'auto-review', 11, 12, 3000, 0),
    req('normal-prune', 'normal', 13, 20, 5000, 0),
    req('comp-1', 'compaction', 21, 25, 10000, 0),
    req('comp-2', 'compaction', 26, 30, 10000, 0),
    req('normal-compacted', 'normal', 31, 35, 6000, 0),
    req('normal-hit', 'normal', 36, 40, 7000, 7000),
    req('review-cancel', 'auto-review', 41, 42, 4000, 0, { status: 'cancel' }),
  ]
  const events = [
    { type: 'compaction/prune', time: at(12), seq: 40, data: { shadowedSeqs: [39], shadowedTokenCount: 5000 } },
    { type: 'compaction/start', time: at(21), data: { compactionId: 'c1' } },
    { type: 'compaction/end', time: at(25), data: { compactionId: 'c1' } },
  ]
  const html = buildReportHtml(records, {
    generatedAt: new Date(at(50)).toISOString(), source: 'fixture.jsonl',
    contextWindow: 32768, events,
  })
  assert.ok(html.includes('id="reqTable"'))
  assert.ok(html.includes('prune 重算'))
  assert.ok(html.includes('压缩重复全量'))
  assert.ok(html.includes('wastedPrefillMs'))
  assert.ok(html.includes('toolSchemaHash'))
  assert.ok(html.includes('算术平均命中率'))
  assert.ok(html.includes('Token 加权命中率'))
  assert.ok(html.includes('4. 零命中浪费成本 Top 10'))
  assert.ok(html.includes('7. prefill / decode 吞吐时序'))
  assert.ok(html.includes('data-zero="1"'))
  assert.ok(html.includes('data-reason="prune"'))
  assert.ok(html.includes('data-reason="duplicate-compaction"'))
  assert.ok(html.includes('data-session="s1"'))
  assert.ok(html.includes('type="application/json"'))
  assert.ok(html.includes('promptPrefixHash'))
  assert.ok(html.includes('—'))
  assert.ok(!html.includes('SECRET_PROMPT_BODY'))
  assert.ok(!html.includes('cdn.'))
  assert.ok(!/<script[^>]+src=/.test(html))
})

test('buildReportHtml: 接受 session 原始数字时间且无事件时降级', () => {
  const t = Date.parse('2026-12-11T01:00:00Z')
  const html = buildReportHtml([{
    kind: 'request', requestId: 'r1', purpose: 'normal', session: 's2',
    startedAt: new Date(t).toISOString(), endedAt: new Date(t + 1000).toISOString(),
    promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000, prefillMs: 500,
  }], { events: [{ type: 'compaction/prune', time: t - 1000, seq: 7, data: { shadowedTokenCount: 300 } }] })
  assert.ok(html.includes('prune #7'))
  assert.ok(html.includes('事件与请求按同一时间轴对齐'))
})

function throughputSvg(html) {
  const m = /<svg viewBox="0 0 960 \d+" role="img" aria-label="prefill 与 decode 吞吐时序">([\s\S]*?)<\/svg>/.exec(html)
  assert.ok(m, 'throughput svg must exist')
  return m[1]
}

test('吞吐图：prefill 与 decode 各自独立纵轴，量级差 10 倍也可见', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const rec = (id, start, prompt, prefillMs, completion, decodeMs, extra = {}) => ({
    kind: 'request', requestId: id, purpose: 'normal', session: 's1',
    startedAt: at(start), endedAt: at(start + 1),
    promptTokens: prompt, cachedTokens: 0, newPromptTokens: prompt,
    prefillMs, completionTokens: completion, decodeMs, status: 'normal', ...extra,
  })
  const html = buildReportHtml([
    rec('a', 0, 100000, 200000, 1000, 20000), // prefill 500 t/s, decode 50 t/s
    rec('b', 60, 20000, 20000, 500, 10000), // prefill 1000 t/s, decode 50 t/s
  ], { generatedAt: at(120) })
  const svg = throughputSvg(html)
  // two panels, each with its own caption and peak
  assert.ok(svg.includes('prefill t/s'))
  assert.ok(svg.includes('decode t/s'))
  assert.ok(svg.includes('peak 1000 t/s'))
  assert.ok(svg.includes('peak 50 t/s'))
  // fully dynamic: prefill peak 1000 → step 200, top tick 1,200 (one step of
  // headroom); decode peak 50 → step 10, top tick 60. No shared axis, no fixed
  // 1,500 / 150 floor.
  assert.ok(svg.includes('>1,200</text>'))
  assert.ok(svg.includes('>1,000</text>'))
  assert.ok(svg.includes('>200</text>'))
  assert.ok(svg.includes('>60</text>'))
  assert.ok(svg.includes('>20</text>'))
  assert.ok(!svg.includes('>1,500</text>'))
  assert.ok(!svg.includes('>150</text>'))
  // point tooltips carry the same numbers the axis/peak use
  assert.ok(svg.includes('prefill 500.0 t/s（100,000 新算 tok / 200.00s）'))
  assert.ok(svg.includes('decode 50.0 t/s（1,000 输出 tok / 20.00s）'))
  assert.ok(html.includes('纵轴按各序列峰值动态取 1/2/5 取整刻度'))
  assert.ok(html.includes('prefill 0–1,200（步长 200）'))
  assert.ok(html.includes('decode 0–60（步长 10）'))
})

test('吞吐图：纵轴随峰值动态放大，峰值超过任何旧上限也不丢点', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const rec = (id, start, prompt, prefillMs, completion, decodeMs) => ({
    kind: 'request', requestId: id, purpose: 'normal', session: 's1',
    startedAt: at(start), endedAt: at(start + 1),
    promptTokens: prompt, cachedTokens: 0, newPromptTokens: prompt,
    prefillMs, completionTokens: completion, decodeMs, status: 'normal',
  })
  // prefill 1800 t/s, decode 200 t/s
  const html = buildReportHtml([
    rec('hot', 0, 180000, 100000, 4000, 20000),
    rec('cold', 60, 20000, 20000, 500, 10000),
  ], { generatedAt: at(120) })
  const svg = throughputSvg(html)
  assert.ok(svg.includes('peak 1800 t/s'))
  assert.ok(svg.includes('peak 200 t/s'))
  // 1800 → step 500, top tick 2,500 (peak in the 2,000–2,500 cell, one full
  // step of headroom); 200 → step 50, top 250
  assert.ok(svg.includes('>2,500</text>'))
  assert.ok(svg.includes('>250</text>'))
  assert.ok(html.includes('prefill 0–2,500（步长 500）'))
  assert.ok(html.includes('decode 0–250（步长 50）'))
  assert.ok(html.includes('未裁剪任何点'))
  // both series keep both points
  assert.equal((svg.match(/<circle/g) || []).length, 4)
})

test('吞吐图：峰值很低时仍有足够刻度，图线不贴顶', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const rec = (id, start, prompt, prefillMs, completion, decodeMs) => ({
    kind: 'request', requestId: id, purpose: 'normal', session: 's1',
    startedAt: at(start), endedAt: at(start + 1),
    promptTokens: prompt, cachedTokens: 0, newPromptTokens: prompt,
    prefillMs, completionTokens: completion, decodeMs, status: 'normal',
  })
  // prefill 7 t/s, decode 3 t/s
  const html = buildReportHtml([
    rec('slow', 0, 70, 10000, 30, 10000),
  ], { generatedAt: at(20) })
  const svg = throughputSvg(html)
  // 7 → step 2, top 10; 3 → step 1, top 4 — peak strictly below the top tick
  assert.ok(svg.includes('>10</text>'))
  assert.ok(svg.includes('>8</text>'))
  assert.ok(svg.includes('>4</text>'))
  assert.ok(svg.includes('>3</text>'))
  assert.ok(html.includes('prefill 0–10（步长 2）'))
  assert.ok(html.includes('decode 0–4（步长 1）'))
  // at least 4 gridlines per panel → 8 + 1 dashed zero line etc., never a
  // two-line degenerate axis
  assert.ok((svg.match(/text-anchor="end" font-size="10"/g) || []).length >= 9)
})

test('吞吐图：prefill 用新算 token 作分子，缓存命中不会把吞吐虚高百倍', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const html = buildReportHtml([{
    kind: 'request', requestId: 'cached', purpose: 'normal', session: 's1',
    startedAt: at(0), endedAt: at(1),
    promptTokens: 100000, cachedTokens: 99000, newPromptTokens: 1000,
    prefillMs: 2000, completionTokens: 900, decodeMs: 9000, status: 'normal',
  }], { generatedAt: at(2) })
  const svg = throughputSvg(html)
  // 1000 new tokens / 2 s = 500 t/s; using the whole 100k prompt would print 50,000
  assert.ok(svg.includes('500.0 t/s（1,000 新算 tok / 2.00s）'))
  assert.ok(!svg.includes('50,000 t/s'))
  assert.ok(svg.includes('peak 500 t/s'))
})

test('吞吐图：取消/超时/错误请求与空值、零值不参与缩放', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const rec = (id, start, extra) => ({
    kind: 'request', requestId: id, purpose: 'normal', session: 's1',
    startedAt: at(start), endedAt: at(start + 1),
    promptTokens: 10000, cachedTokens: 0, newPromptTokens: 10000,
    prefillMs: 20000, completionTokens: 200, decodeMs: 4000, status: 'normal', ...extra,
  })
  const html = buildReportHtml([
    rec('live', 0, {}), // prefill 500 t/s, decode 50 t/s
    rec('canceled', 30, { status: 'cancel', promptTokens: 900000, prefillMs: 1000, completionTokens: 0, decodeMs: 1000 }),
    rec('no-completion', 60, { completionTokens: null }), // decode point must be dropped
    rec('zero-prefill', 90, { prefillMs: 0 }), // prefill point must be dropped
  ], { generatedAt: at(120) })
  const svg = throughputSvg(html)
  // canceled request would otherwise be 900,000 t/s and blow up the axis
  assert.ok(!svg.includes('900,000'))
  assert.ok(!svg.includes('900000'))
  assert.ok(svg.includes('peak 500 t/s'))
  assert.ok(svg.includes('peak 50 t/s'))
  assert.ok(html.includes('已排除 1 条取消/超时/错误请求'))
  // one prefill point and two decode points remain
  assert.equal((svg.match(/prefill \d/g) || []).length >= 1, true)
})

test('吞吐图：某一序列完全没有有效值时不伪造 0 点', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const html = buildReportHtml([{
    kind: 'request', requestId: 'p1', purpose: 'normal', session: 's1',
    startedAt: at(0), endedAt: at(1), promptTokens: 5000, cachedTokens: 0, newPromptTokens: 5000,
    prefillMs: 10000, completionTokens: null, decodeMs: null, status: 'normal',
  }], { generatedAt: at(2) })
  const svg = throughputSvg(html)
  assert.ok(svg.includes('无有效数据'))
  assert.ok(svg.includes('peak 500 t/s'))
})

test('主请求 0 命中：服务端已找到相似缓存时归因为“候选可复用但全量算”', () => {
  const at = '2026-12-11T06:29:18.552Z'
  const html = buildReportHtml([{
    kind: 'request', requestId: 'r6', purpose: 'normal', session: 's1',
    startedAt: '2026-12-11T06:27:48.130Z', endedAt: '2026-12-11T06:29:17.500Z',
    promptTokens: 32268, cachedTokens: 18613, newPromptTokens: 13655,
    prefillMs: 25666, completionTokens: 4617, decodeMs: 63680, status: 'normal',
  }, {
    kind: 'request', requestId: 'r7', purpose: 'normal', session: 's1',
    startedAt: at, endedAt: '2026-12-11T06:31:24.500Z',
    promptTokens: 37054, cachedTokens: 0, newPromptTokens: 37054,
    prefillMs: 64330, completionTokens: 4074, decodeMs: 63680, status: 'normal',
    fSim: 0.969, fKeep: 0.973,
  }], { events: [] })
  assert.ok(html.includes('候选可复用但全量算'))
  assert.ok(html.includes('data-reason="server-cache-miss"'))
  assert.ok(html.includes('f_sim 0.969'))
  assert.ok(html.includes('f_keep 0.973'))
  assert.ok(html.includes('>fSim</th>'))
  assert.ok(html.includes('0.969'))
})

test('主请求 0 命中：压缩后首次 prefill 归因为「压缩后首次prefill」而非待查', () => {
  const atMs = (s) => Date.parse('2026-12-11T00:00:00Z') + s * 1000
  const at = (s) => new Date(atMs(s)).toISOString()
  const html = buildReportHtml([{
    kind: 'request', requestId: 'n1', purpose: 'normal', session: 's1',
    startedAt: at(0), endedAt: at(30), promptTokens: 90000, cachedTokens: 88000, newPromptTokens: 2000,
    prefillMs: 3000, completionTokens: 500, decodeMs: 8000, status: 'normal',
  }, {
    kind: 'request', requestId: 'c1', purpose: 'compaction', session: 's1',
    startedAt: at(40), endedAt: at(100), promptTokens: 92000, cachedTokens: 80000, newPromptTokens: 12000,
    prefillMs: 20000, completionTokens: 1500, decodeMs: 30000, status: 'normal',
  }, {
    // 压缩结束 204s 后才发起的主请求：超出 180s 事件窗口，旧逻辑会标「待查」
    kind: 'request', requestId: 'n2', purpose: 'normal', session: 's1',
    startedAt: at(304), endedAt: at(360), promptTokens: 52000, cachedTokens: 0, newPromptTokens: 52000,
    prefillMs: 40000, completionTokens: 800, decodeMs: 12000, status: 'normal',
  }, {
    kind: 'request', requestId: 'n3', purpose: 'normal', session: 's1',
    startedAt: at(400), endedAt: at(430), promptTokens: 54000, cachedTokens: 52000, newPromptTokens: 2000,
    prefillMs: 2500, completionTokens: 600, decodeMs: 9000, status: 'normal',
  }], {
    generatedAt: at(500),
    events: [{ type: 'compaction/end', time: atMs(100), data: { compactionId: 'c1' } }],
  })
  assert.ok(html.includes('data-reason="post-compaction-prefill"'))
  assert.ok(html.includes('压缩后首次prefill'))
  assert.ok(html.includes('压缩后首次 prefill（预期）'))
  assert.ok(!html.includes('data-reason="unknown"'))
})

test('主请求 0 命中：压缩后首个主请求优先于 prune 归因（压缩提交产生的 compaction/prune 事件）', () => {
  const atMs = (s) => Date.parse('2026-12-11T00:00:00Z') + s * 1000
  const at = (s) => new Date(atMs(s)).toISOString()
  const html = buildReportHtml([{
    kind: 'request', requestId: 'n1', purpose: 'normal', session: 's1',
    startedAt: at(0), endedAt: at(30), promptTokens: 90000, cachedTokens: 88000, newPromptTokens: 2000,
    prefillMs: 3000, completionTokens: 500, decodeMs: 8000, status: 'normal',
  }, {
    kind: 'request', requestId: 'c1', purpose: 'compaction', session: 's1',
    startedAt: at(40), endedAt: at(100), promptTokens: 92000, cachedTokens: 80000, newPromptTokens: 12000,
    prefillMs: 20000, completionTokens: 1500, decodeMs: 30000, status: 'normal',
  }, {
    // n2 距压缩结束仅 4s，且压缩提交产生了同刻 prune 事件——旧顺序会标「prune 重算」
    kind: 'request', requestId: 'n2', purpose: 'normal', session: 's1',
    startedAt: at(104), endedAt: at(160), promptTokens: 52000, cachedTokens: 0, newPromptTokens: 52000,
    prefillMs: 40000, completionTokens: 800, decodeMs: 12000, status: 'normal',
  }], {
    generatedAt: at(200),
    events: [
      { type: 'compaction/end', time: atMs(100), data: { compactionId: 'c1' } },
      { type: 'compaction/prune', time: atMs(100), data: { shadowedSeqs: [543], shadowedTokenCount: 1532 } },
    ],
  })
  assert.ok(html.includes('data-reason="post-compaction-prefill"'))
  assert.ok(!html.includes('data-reason="prune"'))
})

test('投机解码卡片：按 draft token 加权，并注明覆盖条数与总 draft 数', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const rec = (id, start, prompt, draftN, draftAccepted, extra = {}) => ({
    kind: 'request', requestId: id, purpose: 'normal', session: 's1',
    startedAt: at(start), endedAt: at(start + 1),
    promptTokens: prompt, cachedTokens: 0, newPromptTokens: prompt,
    prefillMs: 1000, completionTokens: 100, decodeMs: 2000, status: 'normal',
    draftN, draftAccepted, ...extra,
  })
  const html = buildReportHtml([
    rec('a', 0, 1000, 100, 60), // 60%
    rec('b', 10, 2000, 300, 150), // 50%
    rec('c', 20, 3000, 0, 0), // draft_n = 0 → 不参与
  ], { generatedAt: at(30) })
  // 加权 = (60+150)/(100+300) = 52.5%，不是算术平均 (60+50)/2 = 55%
  assert.ok(html.includes('投机解码平均接受率'))
  assert.ok(html.includes('52.5%'))
  assert.ok(html.includes('按 token 加权 · 覆盖 2 条请求 · 400 draft tokens'))
  assert.ok(!html.includes('55.0%'))
})

test('投机解码卡片：没有 draft 数据时显示 — 并说明原因', () => {
  const at = (s) => new Date(Date.parse('2026-12-11T00:00:00Z') + s * 1000).toISOString()
  const html = buildReportHtml([{
    kind: 'request', requestId: 'a', purpose: 'normal', session: 's1',
    startedAt: at(0), endedAt: at(1), promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000,
    prefillMs: 1000, completionTokens: 100, decodeMs: 2000, status: 'normal',
  }], { generatedAt: at(2) })
  assert.ok(html.includes('投机解码平均接受率'))
  assert.ok(html.includes('无投机解码数据（日志缺 draft_n / draft_n_accepted）'))
  const card = /<div class="card"><div class="k">投机解码平均接受率<\/div><div class="v">([^<]*)<\/div>/.exec(html)
  assert.equal(card[1], '—')
})

// ---------------------------------------------------------------------------
// 单会话报告：会话选择辅助函数、generateReport、CLI 解析
// ---------------------------------------------------------------------------

test('resolveSingleSessionReport: 默认取最近活跃会话，忽略未标记请求，保留 ctx 记录', () => {
  const records = [
    { kind: 'request', requestId: 'old-1', session: 'old', startedAt: '2026-12-11T00:00:00.000Z', endedAt: '2026-12-11T00:01:00.000Z' },
    { kind: 'request', requestId: 'old-2', session: 'old', startedAt: '2026-12-11T00:02:00.000Z', endedAt: '2026-12-11T00:03:00.000Z' },
    { kind: 'request', requestId: 'new-1', session: 'new', startedAt: '2026-12-12T00:00:00.000Z', endedAt: '2026-12-12T00:01:00.000Z' },
    { kind: 'request', requestId: 'untagged', startedAt: '2026-12-13T00:00:00.000Z' },
    { kind: 'ctx-config', ts: '2026-12-13T00:00:00.000Z', max: 8 },
  ]
  const chosen = resolveSingleSessionReport(records)
  assert.equal(chosen.sessionId, 'new')
  assert.deepEqual(chosen.records.map((r) => r.requestId || r.kind), ['ctx-config', 'new-1'])

  const explicit = resolveSingleSessionReport(records, 'old')
  assert.equal(explicit.sessionId, 'old')
  assert.equal(explicit.records.filter((r) => r.kind === 'request').length, 2)
  assert.equal(explicit.records.filter((r) => r.kind === 'ctx-config').length, 1, 'ctx 记录不分会话，始终保留')

  assert.throws(() => resolveSingleSessionReport(records, 'nope'), /不在请求日志中/)
  try {
    resolveSingleSessionReport(records, 'nope')
    assert.fail('未知会话必须报错')
  } catch (e) {
    assert.ok(e.message.includes('old'), '报错要列出可用会话 old')
    assert.ok(e.message.includes('new'), '报错要列出可用会话 new')
  }

  assert.throws(
    () => resolveSingleSessionReport([{ kind: 'request', requestId: 'x', startedAt: '2026-12-13T00:00:00.000Z' }]),
    /没有带会话标记/,
  )
  assert.throws(() => resolveSingleSessionReport([]), /没有带会话标记/)
})

test('listSessions: 按最近活跃排序并给出请求数与时间窗', () => {
  const records = [
    { kind: 'request', requestId: 'a1', session: 'old', startedAt: '2026-12-11T00:00:00.000Z', endedAt: '2026-12-11T00:01:00.000Z' },
    { kind: 'request', requestId: 'b1', session: 'new', startedAt: '2026-12-12T00:00:00.000Z', endedAt: '2026-12-12T00:05:00.000Z' },
    { kind: 'request', requestId: 'b2', session: 'new', startedAt: '2026-12-12T00:06:00.000Z' },
    { kind: 'request', requestId: 'u1', startedAt: '2026-12-13T00:00:00.000Z' },
  ]
  const sessions = listSessions(records)
  assert.deepEqual(sessions.map((s) => s.session), ['new', 'old'])
  assert.equal(sessions[0].count, 2)
  assert.equal(sessions[0].firstAt, Date.parse('2026-12-12T00:00:00.000Z'))
  assert.equal(sessions[0].lastAt, Date.parse('2026-12-12T00:06:00.000Z'))
  assert.equal(sessions[1].count, 1)
})

test('sessionIdSuffix: 文件名安全且非空', () => {
  assert.equal(sessionIdSuffix('abc-123_XYZ'), 'abc-123_XYZ')
  assert.equal(sessionIdSuffix('a/b:c d'), 'a-b-c-d')
  assert.ok(sessionIdSuffix('').length > 0)
  assert.ok(sessionIdSuffix(null).length > 0)
  assert.ok(sessionIdSuffix('x'.repeat(30)).length <= 12)
})

test('generateReport: 卡片报告固定取最近会话，只含该会话数据', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-report-session-'))
  try {
    fs.writeFileSync(path.join(dir, 'requests-20261211-100000.jsonl'), [
      JSON.stringify({ kind: 'request', requestId: 'old-sess-req', purpose: 'normal', session: 'session-old',
        startedAt: '2026-12-11T02:00:00.000Z', endedAt: '2026-12-11T02:00:05.000Z',
        promptTokens: 100, cachedTokens: 0, newPromptTokens: 100, prefillMs: 10, status: 'normal' }),
    ].join('\n') + '\n', 'utf8')
    fs.writeFileSync(path.join(dir, 'requests-20261212-100000.jsonl'), [
      JSON.stringify({ kind: 'request', requestId: 'new-sess-req', purpose: 'normal', session: 'session-new',
        startedAt: '2026-12-12T02:00:00.000Z', endedAt: '2026-12-12T02:00:05.000Z',
        promptTokens: 200, cachedTokens: 0, newPromptTokens: 200, prefillMs: 20, status: 'normal' }),
    ].join('\n') + '\n', 'utf8')
    const svc = Object.create(LocalLlmService.prototype)
    svc.CFG = { logging: normalizeLogging({ dir }, ''), port: 55555, llamaDir: '', serverExe: 'llama-server.exe' }
    const report = svc.generateReport()
    assert.equal(report.sessionId, 'session-new')
    assert.equal(report.requests, 1)
    assert.ok(report.path.includes('-s' + sessionIdSuffix('session-new')))
    const html = fs.readFileSync(report.path, 'utf8')
    assert.ok(html.includes('new-sess-req'))
    assert.ok(!html.includes('old-sess-req'))
    assert.ok(html.includes('会话 session-new'))
    assert.ok(html.includes('单会话报告'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('generateReport: 日志无会话标记时明确报错，不产出报告', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-report-nosession-'))
  try {
    fs.writeFileSync(path.join(dir, 'requests-20261211-100000.jsonl'),
      JSON.stringify({ kind: 'request', requestId: 'legacy-req', purpose: 'normal',
        startedAt: '2026-12-11T02:00:00.000Z', promptTokens: 100, cachedTokens: 0, prefillMs: 10 }) + '\n', 'utf8')
    const svc = Object.create(LocalLlmService.prototype)
    svc.CFG = { logging: normalizeLogging({ dir }, ''), port: 55555, llamaDir: '', serverExe: 'llama-server.exe' }
    assert.throws(() => svc.generateReport(), /没有带会话标记/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildReportHtml: 单会话报告无会话筛选下拉，页眉标识会话与时间范围', () => {
  const at = '2026-12-11T00:00:00.000Z'
  const html = buildReportHtml([{
    kind: 'request', requestId: 'r1', purpose: 'normal', session: 's1',
    startedAt: at, endedAt: '2026-12-11T00:00:05.000Z',
    promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000, prefillMs: 500, status: 'normal',
  }], { session: 's1', generatedAt: '2026-12-11T01:00:00.000Z' })
  assert.ok(!html.includes('id="fSession"'))
  assert.ok(!html.includes('会话数'))
  assert.ok(html.includes('会话 s1'))
  assert.ok(html.includes('单会话报告'))
  assert.ok(html.includes('请求时间'))
  // 无 meta.session 时不显示会话行（内部渲染接口保持兼容）
  const plain = buildReportHtml([{
    kind: 'request', requestId: 'r1', purpose: 'normal', session: 's1',
    startedAt: at, endedAt: '2026-12-11T00:00:05.000Z',
    promptTokens: 1000, cachedTokens: 0, newPromptTokens: 1000, prefillMs: 500, status: 'normal',
  }], { generatedAt: '2026-12-11T01:00:00.000Z' })
  assert.ok(!plain.includes('单会话报告'))
})

test('report-cli: parseArgs 支持多文件 --requests、--session-id 与 --list-sessions', () => {
  const a = parseArgs(['--requests', 'a.jsonl', 'b.jsonl', '--session-id', 's9', '--list-sessions'])
  assert.deepEqual(a.requestsFiles, ['a.jsonl', 'b.jsonl'])
  assert.equal(a.sessionId, 's9')
  assert.equal(a.listSessions, true)
  const b = parseArgs(['-r', 'c.jsonl', '--out', 'x.html'])
  assert.deepEqual(b.requestsFiles, ['c.jsonl'])
  assert.equal(b.out, 'x.html')
  assert.equal(b.sessionId, undefined)
})

test('proxy: 客户端中止立即切断上游连接（llama-server 随断开停生成），记 cancel + 即时 aborted perf', async () => {
  // 全自包含：假 llama-server（随机端口的 SSE 慢速流）+ 进程内遥测代理。
  // 不触碰真实 llama-server / DSH；日志写入全部 stub，不落真实文件。
  let upstreamClosedAt = null
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let sent = 0
    const timer = setInterval(() => {
      sent += 1
      res.write('data: {"choices":[{"delta":{"content":"tok"}}]}\n\n')
      if (sent >= 20) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end() }
    }, 300) // 全程约 6s：远长于下面断言的中止窗口
    res.on('close', () => {
      clearInterval(timer)
      if (!res.writableEnded) upstreamClosedAt = Date.now()
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port

  const svc = Object.create(LocalLlmService.prototype)
  svc.CFG = {
    port: upstreamPort,
    apiKey: '',
    slots: {},
    logging: normalizeLogging({ enabled: true, proxy: true, proxyPort: 0, timeoutMs: 300000 }, ''),
  }
  svc.run = null
  svc.requestSeq = 0
  svc.apiKey = ''
  const records = []
  svc._writeRequest = (rec) => { records.push(rec) }
  svc._writeServerPerf = (requestId, usage) => { records.push({ kind: 'server-perf', requestId, available: true }) }
  const proxyPort = await svc._startProxy()
  assert.ok(proxyPort, '代理已绑定端口')
  let abortedAt = null
  try {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
      (res) => {
        res.setEncoding('utf8')
        res.once('data', () => { abortedAt = Date.now(); req.destroy() }) // 模拟 DSH「停止生成」
      },
    )
    req.on('error', () => { /* 预期：自己销毁的请求 */ })
    req.end(JSON.stringify({ model: 'm', stream: true, messages: [] }))
    const deadline = Date.now() + 5000
    while (upstreamClosedAt == null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    assert.ok(upstreamClosedAt != null, '客户端中止后上游连接被切断')
    assert.ok(abortedAt != null, '客户端中止前收到了首个数据块')
    assert.ok(upstreamClosedAt - abortedAt < 1500,
      '上游应在中止后 1.5s 内断开（旧的排空行为会陪跑整条流）')
    const rec = records.find((r) => r.kind === 'request')
    assert.ok(rec, 'request 记录已写入')
    assert.equal(rec.status, 'cancel')
    assert.equal(rec.error, 'client_cancelled')
    const perf = records.find((r) => r.kind === 'server-perf')
    assert.ok(perf, 'server-perf 记录即时写入（不再等流结束）')
    assert.equal(perf.available, false)
    assert.equal(perf.reason, 'client_cancelled')
  } finally {
    svc._stopProxy()
    upstream.close()
  }
})
