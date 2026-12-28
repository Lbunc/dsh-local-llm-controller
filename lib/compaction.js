/**
 * Local Compaction — 比例阈值压缩引擎（替代内置 dsh-compaction-basic）。
 *
 * 通过预设行 `name: 'dsh-local-llm-controller/compaction'` 加载：loader 对预设
 * 节点行只取模块的 default export（cordis-plugin-loader 规则），基类
 * CompactionEngine 在构造时注册为 ctx.compaction，/compact 命令自动兼容。
 *
 * 相对官方实现的三个行为差异（数学公式见 compaction-math.js）：
 *   1. 阈值按窗口成比例：min(ratio×W, W − 模型条目注册的 maxTokens − 自动边距)，
 *      适配 32k~150k 本地小窗；官方写死 headroom 65536，在 32k 窗口上直接把阈值
 *      压成 0。预留量按实际注册的 maxTokens 全量扣除，任何一步满输出都不越界。
 *   2. 摘要调用输出预算按剩余空间动态推导，不再写死 65536 —— 避免摘要请求
 *      自身溢出窗口；full-tail 回放挤掉预算时自动降级为只回放阴影区。
 *   3. 保留尾巴由"压缩后总占用 < 阈值"反推封顶，从构造上消除"下一轮立刻
 *      再压缩"的正反馈。
 *
 * 摘要降级阶梯（本地小模型的现实兜底）：
 *   路由模型本地摘要（复用 KV 前缀缓存；空摘要/失败重试一次）
 *   → 配置的云端 summarization 目标（可选）
 *   → 截断式检查点（确定性构造，不依赖任何模型，保证会话不卡死）。
 *
* 触发与恢复机械（压缩锁、工具配对边界、稳定性复查、溢出恢复、手动 /compact）
 * 逐行改编自 @deepseek-ai/dsh-compaction-basic 0.2.0-rc.1（MIT）；溢出恢复已
 * 迁移到 DSH 0.4 的 agent/request-finish 事件（旧版 agent/request-error 事件
 * 已被移除），并把 max-tokens 静默截断也纳入恢复（与 basic 0.4 对齐）。
*/

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import z from '@deepseek-ai/schemastery'
import {
  CompactionEngine,
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import {
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  contentHasImage,
  createUserMessage,
  errorChain,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'

import {
  MIN_SUMMARY_CALL_BUDGET_TOKENS,
  THRESHOLD_MODES,
  UTILIZATION_CAP_RATIO,
  clamp,
  marginTokens,
  resolveSpec,
  summaryCallBudget,
  summaryCapTokens,
  utilizationSummaryTarget,
} from './compaction-math.js'

const LOG = '[local-compaction]'

/** 控制台日志用的简短错误消息（截断到 ~120 字符，不整只打印错误对象）。 */
function shortError(error) {
  const message = (error && error.message) || String(error)
  return message.length > 120 ? `${message.slice(0, 120)}…` : message
}

// ---------------------------------------------------------------------------
// 检查点文本：摘要指令 + 落盘前导
// ---------------------------------------------------------------------------

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * 摘要指令，作为回放对话之后的最后一条 user 消息发送（而非独立 system 提示）。
 * 让摘要调用成为最后一次路由请求的真前缀，从而复用 provider 的 KV 缓存。
 */
const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  '- [the user\'s original and evolving goals; quote verbatim where the exact wording matters]',
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

/** 让替换后的 user 消息成为"既定背景"的前导语。 */
const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

// ---------------------------------------------------------------------------
// 配置解析（键收敛为本地场景所需的最小集合，无 modelPolicies）
// ---------------------------------------------------------------------------

const CONFIG_KEYS = new Set([
  'compactionMode',
  'thresholdMode',
  'thresholdRatio',
  'retainRatio',
  'summaryReserveTokens',
  'summarizationProvider',
  'summarizationModel',
  'compactionRetries',
  'maxOverflowRetries',
  'auto',
])

/**
 * 三档引擎模式（前缀缓存 × 裁剪顺序）：
 *   legacy                 —— 压力检查里先 pruneSession 再压缩（历史行为）；
 *   merge                  —— 摘要输入取自裁剪前的 surface，摘要提交后再裁剪保留尾部，
 *                             同一次请求边界内只发生一次 surface 改写（方案 3）；
 *   merge-full-tail-request—— 默认档：同 merge，但摘要请求回放"全部"对话（旧对话 + 保留尾巴，
 *                             原始不剪），让回放前缀对齐完整上下文以命中 KV 缓存；
 *                             压缩数学不变（仍只替换旧区间、留尾巴），提交后同样剪尾巴。
 * 三档都不改变工具配对边界校验、表面指纹复查与 compaction 事件序列。
 */
const COMPACTION_MODES = new Set(['legacy', 'merge', 'merge-full-tail-request'])

/**
 * 每档的 retainRatio 默认值：三档统一 0.16（显式配置优先）。
 * retain 越大 → 压完剩得越多、释放越少 → 压缩更频繁，且压缩后首次全量
 * prefill 更贵；因此不做按模式放大，建议区间 0.10~0.16。
 */
const MODE_RETAIN_RATIO = { legacy: 0.16, merge: 0.16, 'merge-full-tail-request': 0.16 }

/** 解析模式 → 裁剪时机与默认保留比例（纯函数，单测直接断言）。 */
export function resolveCompactionPlan(mode = 'merge-full-tail-request') {
  if (!COMPACTION_MODES.has(mode)) {
    throw new Error(`${LOG} 未知 compactionMode "${String(mode)}"（可选 legacy / merge / merge-full-tail-request）`)
  }
  return {
    mode,
    pruneBefore: mode === 'legacy',
    pruneAfter: mode === 'merge' || mode === 'merge-full-tail-request',
    fullTailRequest: mode === 'merge-full-tail-request',
    retainRatio: MODE_RETAIN_RATIO[mode],
  }
}

/**
 * 压缩前预处理：按模式决定是否先裁剪。返回是否真的裁剪过（调用方据此重新计量）。
 * merge 恒返回 false —— 摘要输入必须来自裁剪前的 surface，这是方案 3 的红线。
 */
export function pruneBeforeCompaction(mode, pruner, session) {
  const plan = resolveCompactionPlan(mode)
  if (!plan.pruneBefore || pruner === undefined || pruner === null) return false
  pruner.pruneSession(session)
  return true
}

/**
 * 压缩后冷却状态机：压缩提交置位，下一次 turn/start 清除 —— 等价于
 * “同一 turn 内不再裁剪也不再压缩”，且不需要回溯扫描会话事件（O(1)）。
 */
export function nextCooldownState(current, eventType) {
  if (eventType === 'turn/start') return false
  if (eventType === 'compaction/commit') return true
  return current === true
}


/** 配置错误（携带 targetKey 供"每次目标只警告一次"去重）。 */
class TargetPressureConfigError extends Error {
  constructor(targetKey, message) {
    super(message)
    this.targetKey = targetKey
  }
}

function summaryFloorForCap(summaryCap, thresholdMode) {
  return thresholdMode === 'utilization' ? MIN_SUMMARY_CALL_BUDGET_TOKENS : Math.max(2048, Math.floor(summaryCap / 2))
}

/** 内部一次算出预算与回放门槛；summaryReserveTokens 已弃用忽略（参数位仅为兼容旧调用保留）。 */
function summaryBudgetParts(windowSize, replayTokens, _summaryReserveTokens, thresholdMode = 'default') {
  const summaryCap = summaryCapTokens(windowSize)
  const dynamic = summaryCallBudget(windowSize, replayTokens, marginTokens(windowSize))
  const budget = dynamic === null ? null : (thresholdMode === 'utilization' ? dynamic : Math.min(summaryCap, dynamic))
  return { budget, floor: summaryFloorForCap(summaryCap, thresholdMode) }
}

/** budget / floor / shrink 一次算出，调用方（判定与日志）复用同一结果，不重复推导。 */
function replayBudgetPlan(windowSize, replayTokens, summaryReserveTokens, thresholdMode = 'default') {
  const { budget, floor } = summaryBudgetParts(windowSize, replayTokens, summaryReserveTokens, thresholdMode)
  return { budget, floor, shrink: budget === null || budget < floor }
}

/**
 * 摘要调用输出预算：低于跳过阈值（MIN_SUMMARY_CALL_BUDGET_TOKENS = 4096）返回 null（走降级）。
 * default 模式取 min(summaryCap, 动态剩余空间)；utilization 模式不截断 summaryCap，直接给满动态剩余空间。
 * summaryReserveTokens 已弃用忽略。
 */
export function cappedSummaryBudget(windowSize, replayTokens, summaryReserveTokens, thresholdMode = 'default') {
  return summaryBudgetParts(windowSize, replayTokens, summaryReserveTokens, thresholdMode).budget
}

/** 回放降级门槛：default 为 max(2048, 摘要上限的一半)；utilization 统一为硬底线 4096。 */
export function summaryReplayFloor(windowSize, summaryReserveTokens = 10240, thresholdMode = 'default') {
  return summaryFloorForCap(summaryCapTokens(windowSize), thresholdMode)
}

/** full-tail 回放是否已挤不出足够摘要预算（与 replayBudgetPlan 同一判定）。 */
export function shouldShrinkReplay(windowSize, replayTokens, summaryReserveTokens = 10240, thresholdMode = 'default') {
  return replayBudgetPlan(windowSize, replayTokens, summaryReserveTokens, thresholdMode).shrink
}

/** 摘要回放的输入估算：消息（含摘要指令）+ 工具 schema。 */
function estimateReplayTokens(meter, input) {
  const instructionTokens = meter.estimateMessage(createUserMessage({ content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] }))
  return input.messages.reduce((total, message) => total + meter.estimateMessage(message), instructionTokens) + estimateToolsTokens(input.tools)
}

/**
 * 摘要回放输入：full-tail 档默认回放全部对话（含尾巴）；窗口装不下时降级为只回放
 * 被替换的阴影区。窗口未知（适配器未声明 contextWindow）时保持 full-tail。
 */
export function pickReplayInput(session, selection, { meter, fullTail, windowSize, summaryReserveTokens = 10240, thresholdMode = 'default' }) {
  if (fullTail !== true) return { input: buildSummarizationInput(session, selection.shadowedSeqs), degraded: false }
  const fullTailInput = buildSummarizationInput(session, allRegionSeqs(session))
  if (!Number.isInteger(windowSize) || windowSize <= 0) return { input: fullTailInput, degraded: false }
  const replayTokens = estimateReplayTokens(meter, fullTailInput)
  const plan = replayBudgetPlan(windowSize, replayTokens, summaryReserveTokens, thresholdMode)
  if (!plan.shrink) {
    return { input: fullTailInput, degraded: false }
  }
  return {
    input: buildSummarizationInput(session, selection.shadowedSeqs),
    degraded: true,
    windowSize,
    replayTokens,
    budget: plan.budget,
    floor: plan.floor,
  }
}

export function resolveConfig(config = {}) {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`${LOG} 未知配置键 "${key}"`)
  }
  if (config.auto !== undefined && typeof config.auto !== 'boolean') throw new Error(`${LOG} auto 必须为布尔值`)
  const plan = resolveCompactionPlan(config.compactionMode ?? 'merge-full-tail-request')
  const thresholdMode = config.thresholdMode ?? 'default'
  if (typeof thresholdMode !== 'string' || !THRESHOLD_MODES.has(thresholdMode)) {
    throw new Error(`${LOG} 未知 thresholdMode "${String(thresholdMode)}"（可选 default / utilization）`)
  }
  const thresholdRatio = config.thresholdRatio ?? 0.7
  assertRatio('thresholdRatio', thresholdRatio)
  const retainRatio = config.retainRatio ?? plan.retainRatio
  assertRatio('retainRatio', retainRatio)
  // summaryReserveTokens 已弃用：保留键名与格式校验以兼容旧配置启动，但其数值不再参与计算。
  const summaryReserveTokens = config.summaryReserveTokens ?? 10240
  assertNonNegativeInteger('summaryReserveTokens', summaryReserveTokens)
  const summarizationProvider = config.summarizationProvider ?? ''
  const summarizationModel = config.summarizationModel ?? ''
  if (summarizationProvider.length === 0 !== (summarizationModel.length === 0)) {
    throw new Error(`${LOG} summarizationProvider 与 summarizationModel 必须成对配置（同时为空或同时非空）`)
  }
  const compactionRetries = config.compactionRetries ?? 1
  // 利用率模式放弃一步满输出不越界保证，溢出兜底会更常用，默认恢复重试提高到 3；default 仍为 1。
  const maxOverflowRetries = config.maxOverflowRetries ?? (thresholdMode === 'utilization' ? 3 : 1)
  assertNonNegativeInteger('compactionRetries', compactionRetries)
  assertNonNegativeInteger('maxOverflowRetries', maxOverflowRetries)
  return deepFreeze({
    compactionMode: plan.mode,
    thresholdMode,
    thresholdRatio,
    retainRatio,
    summaryReserveTokens,
    summarizationProvider,
    summarizationModel,
    compactionRetries,
    maxOverflowRetries,
    auto: config.auto ?? true,
  })
}

/** 触发日志用的绑定线名称：并列最小（同值）时全部列出。 */
export function thresholdBindingLabel(spec, windowSize, reserved, thresholdMode = 'default') {
  const candidates = thresholdMode === 'utilization'
    ? [['摘要预算目标线', windowSize - utilizationSummaryTarget(windowSize) - spec.margin], ['92%比例帽线', Math.floor(windowSize * UTILIZATION_CAP_RATIO)]]
    : [['比例线', spec.proportional], ['压力线', windowSize - reserved - spec.margin], ['摘要线', windowSize - spec.summaryCap - spec.margin]]
  const labels = candidates.filter(([, value]) => value === spec.thresholdTokens).map(([label]) => label)
  return labels.length > 0 ? labels.join('+') : '未知'
}

function assertRatio(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${LOG} ${name} (${String(value)}) 必须是 (0, 1] 内的数值`)
  }
}

function assertNonNegativeInteger(name, value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${LOG} ${name} (${String(value)}) 必须是非负整数`)
  }
}

/** 与 @deepseek-ai/dsh-util-values 的 deepFreeze 等价的本地实现（少一条 peer 链）。 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

// ---------------------------------------------------------------------------
// 摘要生成：LLM 调用（动态输出预算）+ 截断式兜底
// ---------------------------------------------------------------------------

/**
 * 会话最近一次路由请求的推理等级。摘要调用必须与它一致：Qwen4 系聊天模板把
 * "Reasoning effort is set to {value}." 渲染为 prompt 的第一个块，effort 值就烙
 * 在前十几个 token 里——与对话不一致时公共前缀死在第 9 个 token，整个 KV 前缀
 * 缓存作废（实测 lcp=9、全量 re-prefill）。仅当摘要目标是会话自身路由时才传：
 * 跨模型摘要目标不共享 KV 缓存，且该等级在目标模型上可能不受支持。
 */
export function conversationReasoningEffort(session, target) {
  const routed = routedTarget(session)
  if (routed === undefined || routed.provider !== target.provider || routed.model !== target.model) return undefined
  return session.requestHeader()?.config?.reasoningEffort
}

/** 一次摘要调用的统一结果形状（provider/model 用于落盘的 compaction/summary 事件）。 */
async function summarizeWithLlm(ctx, target, input, agent, maxTokens, signal) {
  const assembler = new BlockAssembler()
  const messages = [
    ...input.messages,
    deepFreeze({ role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] }),
  ]
  const reasoningEffort = conversationReasoningEffort(agent.session, target)
  const options = {
    provider: target.provider,
    model: target.model,
    messages,
    toolHistory: agent.session.toolHistory(),
    ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...(signal === undefined ? {} : { signal }),
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error
  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some((block) => block.text.trim().length > 0)) throw new Error('summarization produced no text summary content')
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/** 把终态 finish 映射为失败错误（max-tokens 视为截断失败）。 */
function finishError(finish) {
  switch (finish.kind) {
    case 'error':
    case 'aborted':
      return new LlmError(finish.failure.message, finish.failure.code, finish.failure)
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/** 拒绝视觉输出，只保留文本块。 */
function summaryText(blocks) {
  if (contentHasImage(blocks)) throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  return blocks.filter((block) => block.type === 'text')
}

/** 用检查点前导 + 开闭标签包装摘要文本。 */
function frameSummary(summary) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** 工具 schema 的启发式 token 估算（4 字符/token）。 */
function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0
  return Math.ceil(JSON.stringify(tools).length / 4)
}

/**
 * 确定性截断兜底：不依赖任何模型，按预算保留回放内容的头部（40%）与尾部
 * （60%），中间以省略标记衔接。预算取阴影区估算的 1/4（上限 4096 token），
 * 从构造上保证比被替换内容小，会话永远不会因摘要失败而卡死。
 */
function truncationFallback(meter, input, signal) {
  signal?.throwIfAborted?.()
  const shadowedEstimate = input.messages.reduce((total, message) => total + meter.estimateMessage(message), 0)
  const budgetTokens = Math.max(64, Math.min(4096, Math.floor(shadowedEstimate / 4)))
  const budgetChars = budgetTokens * 4
  const lines = []
  for (const message of input.messages) {
    const role = typeof message?.role === 'string' ? message.role : 'user'
    const content = Array.isArray(message?.content)
      ? message.content
      : typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : []
    const parts = []
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block?.type === 'tool-call') parts.push(`[tool-call ${String(block.name ?? '')}] ${JSON.stringify(block.arguments ?? block.input ?? '').slice(0, 200)}`)
      else if (block?.type === 'tool-result') parts.push(`[tool-result] ${JSON.stringify(block.output ?? block.content ?? '').slice(0, 400)}`)
    }
    const joined = parts.join('\n').trim()
    if (joined.length > 0) lines.push(`--- ${role} ---\n${joined}`)
  }
  const body = lines.join('\n\n')
  let text
  if (body.length <= budgetChars) {
    text = body
  } else {
    const headChars = Math.floor(budgetChars * 0.4)
    const tailChars = budgetChars - headChars
    const omitted = body.length - headChars - tailChars
    text = `${body.slice(0, headChars)}\n\n[… 中间约 ${omitted} 字符已截断 …]\n\n${body.slice(body.length - tailChars)}`
  }
  if (text.trim().length === 0) text = '(空区域，无可摘要内容)'
  return {
    summary: [{ type: 'text', text: `## 截断式检查点（降级生成）\n\n${text}` }],
    provider: 'local-fallback',
    model: 'truncation',
    maxTokens: budgetTokens,
  }
}

// ---------------------------------------------------------------------------
// 区域机械（移植自 compaction-basic，语义不变）
// ---------------------------------------------------------------------------

/** 摘要构造期间表面被并发改写的判别错误（手动路径单独上报）。 */
class SurfaceChangedError extends Error {}

/** 表面节点 0 上的 system/message 事件（无则 undefined）。 */
function systemHead(session, headSeq) {
  const head = session.eventAt(headSeq)
  return head.type === 'system/message' ? head : undefined
}

/**
 * 选择下一个可压缩区间：从第一个非 system 表面节点开始，按 token 从尾部
 * 累积保留 retainTokens 的尾巴，并向回收缩到不切开工具调用/结果配对的边界。
 * 区间内必须至少有一个非检查点消息节点 —— 纯检查点区间（摘要的摘要）没有
 * 可合并的新内容，且几乎必然触发“摘要不小于被替换内容”不变量。
 *
 * 注意：区间两端是表面逻辑顺序下的 seq，不是单调递增的 —— 检查点消息的
 * seq 总是大于其逻辑后继的 seq（提交时才追加到事件日志）。日志需同时打印
 * 表面下标以免误读为“倒挂”。
 */
function selectCompactableRange(session, measurement, retainTokens) {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null
  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) {
    throw new Error(`${LOG} token 计量表表面与当前会话表面不一致`)
  }
  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1
  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index].tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx])) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null
  for (let index = firstIdx; index < keepFromIdx; index += 1) {
    const message = session.deriveEventMessage(session.eventAt(surfaceNodes[index]))
    if (message !== null && !isCompactCheckpointSource(message.source ?? {})) {
      return { start: surfaceNodes[firstIdx], end: surfaceNodes[keepFromIdx - 1] }
    }
  }
  console.log(LOG + ` 区间 [表面${firstIdx}..${keepFromIdx - 1}] 仅含压缩检查点，无内容可合并，跳过选取`)
  return null
}

/** 异步工作开始前校验请求的表面位置区间。 */
function validateSurfaceRegion(session, start, end) {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`${LOG} start seq ${start} 不在当前表面`)
  if (endIdx === -1) throw new Error(`${LOG} end seq ${end} 不在当前表面`)
  if (startIdx > endIdx) throw new Error(`${LOG} start seq ${start} 位于 end seq ${end} 之后`)
  if (!toolPairingBalancedBefore(session, nodes[startIdx])) throw new Error(`${LOG} start seq ${start} 不是平衡边界（会切开工具调用/结果对）`)
  if (!toolPairingBalancedAfter(session, nodes[endIdx])) throw new Error(`${LOG} end seq ${end} 不是平衡边界（步骤未闭合）`)
  return { start, end, startIdx, endIdx, shadowedSeqs: nodes.slice(startIdx, endIdx + 1) }
}

/** 全部非系统表面节点（merge-full-tail-request 的摘要回放用，含保留尾巴）。 */
function allRegionSeqs(session) {
  const nodes = session.surface.nodes
  const firstIdx = systemHead(session, nodes[0]) === undefined ? 0 : 1
  return nodes.slice(firstIdx)
}

/**
 * 快照定价与回放输入。fullTail 档回放全部节点（含尾巴），窗口装不下时降级为
 * 只回放阴影区（见 pickReplayInput）。
 */
async function prepareCompaction(dependencies, session, selection, signal) {
  const measurement = dependencies.meter.measure(session)
  const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
  if (selectedNodes.length !== selection.shadowedSeqs.length || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) {
    throw new SurfaceChangedError(`${LOG} 摘要开始前所选表面已变化`)
  }
  const replay = pickReplayInput(session, selection, {
    meter: dependencies.meter,
    fullTail: dependencies.fullTail === true,
    windowSize: dependencies.summaryWindow === undefined ? undefined : await dependencies.summaryWindow(signal),
    summaryReserveTokens: dependencies.summaryReserveTokens,
    thresholdMode: dependencies.thresholdMode ?? 'default',
  })
  if (replay.degraded) {
    const reason = replay.budget === null
      ? `动态剩余空间低于 ${MIN_SUMMARY_CALL_BUDGET_TOKENS} 硬底线（预算为 null）`
      : `可用预算 ${replay.budget} 低于回放降级门槛 ${replay.floor}`
    console.log(LOG + ` 摘要回放降级: full-tail 回放≈${replay.replayTokens} token，${reason}（窗口 ${replay.windowSize}），改为只回放阴影区`)
  }
  return {
    ...selection,
    measurement,
    selectedNodes,
    shadowedTokenCount: selectedNodes.reduce((total, node) => total + node.heuristicTokens, 0),
    shadowedRouteTokenCount: selectedNodes.reduce((total, node) => total + node.tokens, 0),
    input: replay.input,
  }
}

/** 运行摘要器并装配替换检查点（失败时经 recover 钩子重试）。 */
async function summarizeCompaction(dependencies, prepared, agent, compactionId, sourceCommandId, assertStable, signal) {
  let summaryResult
  let attempts = 0
  for (;;) {
    signal?.throwIfAborted()
    try {
      summaryResult = await dependencies.summarize(prepared.input, agent, signal)
      break
    } catch (error) {
      if (signal?.aborted === true) throw error
      assertStable(dependencies, agent.session, prepared)
      attempts += 1
      if (!dependencies.recover(error, agent, prepared.shadowedSeqs, signal)) throw error
      console.log(LOG + ` 摘要失败(第${attempts}次)，经 recover 重试: ${shortError(error)}`)
      prepared = await prepareCompaction(dependencies, agent.session, validateSurfaceRegion(agent.session, prepared.start, prepared.end), signal)
    }
  }
  const checkpointMessage = createUserMessage({
    content: frameSummary(summaryResult.summary),
    source: compactCheckpointSource(compactionId, sourceCommandId),
  })
  const framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage)
  if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) {
    throw new Error(`${LOG} 摘要不小于被替换内容（${framedSummaryTokenCount} 估算 framed token >= ${prepared.shadowedRouteTokenCount}）`)
  }
  return { ...prepared, ...summaryResult, checkpointMessage }
}

/** 要求整个表面在摘要期间保持原样（自动路径）。 */
function assertWholeSurfaceUnchanged(dependencies, session, prepared) {
  if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes, prepared.measurement.nodes)) {
    throw new SurfaceChangedError(`${LOG} 摘要期间会话表面发生变化`)
  }
}

/** 只要求所选区间保持同一有效替换目标（手动路径，区间外新增节点不影响）。 */
function assertSelectedSpanStable(dependencies, session, prepared) {
  let current
  try {
    current = validateSurfaceRegion(session, prepared.start, prepared.end)
  } catch (error) {
    throw new SurfaceChangedError(`${LOG} 所选区间不再是有效替换目标`, { cause: error })
  }
  if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) {
    throw new SurfaceChangedError(`${LOG} 摘要期间所选区间发生变化`)
  }
  if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1), prepared.selectedNodes)) {
    throw new SurfaceChangedError(`${LOG} 摘要期间所选区间被改写`)
  }
}

/** 同步追加摘要记录与替换消息体（不 yield）。 */
function commitCompactionBody(session, startEvent, summarized) {
  const { start, end, shadowedSeqs, shadowedTokenCount, summary, provider, model, maxTokens, usage, checkpointMessage } = summarized
  const callRecord = summarized.llmStreamCall === true
    ? { rawOutput: summarized.rawOutput, llmStreamCall: true }
    : summarized.rawOutput === undefined ? {} : { rawOutput: summarized.rawOutput }
  const summaryEvent = session.append('compaction/summary', {
    compactionId: startEvent.data.compactionId,
    ...(startEvent.data.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId }),
    summary,
    ...callRecord,
    shadowedRange: { start, end },
    shadowedSeqs: [...shadowedSeqs],
    shadowedTokenCount,
    provider,
    model,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(usage === undefined ? {} : { usage }),
  })
  session.append('user/message', checkpointMessage, {
    surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
  })
  return {
    compactionId: startEvent.data.compactionId,
    ...(startEvent.data.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId }),
    startSeq: startEvent.seq,
    summarySeq: summaryEvent.seq,
    summary,
    shadowedRange: { start, end },
    shadowedSeqs: [...shadowedSeqs],
    shadowedTokenCount,
  }
}

/** 闭合事件附加到待完成结果上。 */
function completeCompaction(pending, endEvent) {
  return { ...pending, endSeq: endEvent.seq }
}

/**
 * 重建阴影区最后一次路由请求的可缓存前缀：system 提示 + 请求头工具 schema +
 * 区间自身的消息（表面顺序）。摘要器只在其后追加指令，调用因此成为对话的
 * 真前缀，复用 provider 的 KV 缓存。
 */
export function buildSummarizationInput(session, shadowedSeqs) {
  const header = session.requestHeader()
  const head = systemHead(session, session.surface.nodes[0])
  const system = head === undefined ? null : session.deriveEventMessage(head)
  const regionMessages = shadowedSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter((message) => message !== null)
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: system === null ? regionMessages : [system, ...regionMessages],
  }
}

/** 独立检查开回合、未闭合压缩标记与最新种子边界状态。 */
function inspectCompactionEntryState(session) {
  let openTurn = null
  let openTurnStateKnown = false
  let unmatchedCompactionStart
  let compactionEntryStateKnown = false
  let latestEndSeedSeq
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') latestEndSeedSeq = event.seq
    if (!compactionEntryStateKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event
        compactionEntryStateKnown = true
      } else if (event.type === 'compaction/end') compactionEntryStateKnown = true
    }
    if (!openTurnStateKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openTurnStateKnown = true
      } else if (event.type === 'turn/end') openTurnStateKnown = true
    }
    if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== undefined) break
  }
  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq }
}

/** 拒绝存活的未闭合压缩标记（除非更晚的构造种子边界证明它属于上一轮生命周期）。 */
function assertCompactionInactive(unmatchedCompactionStart, latestEndSeedSeq, stage) {
  if (unmatchedCompactionStart === undefined || (latestEndSeedSeq !== undefined && latestEndSeedSeq > unmatchedCompactionStart.seq)) return
  throw new ManualCompactionError('busy', `${LOG} ${stage}: 压缩已在进行中（压缩锁已激活）`)
}

/** 异步策略决策后复查持久压缩锁。 */
function assertNoActiveCompaction(session, stage) {
  const entryState = inspectCompactionEntryState(session)
  assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, stage)
}

/** 手动路径失败分类（不削弱取消优先级）。 */
function throwManualFailure(failure) {
  if (failure.stage === 'commit') throw new ManualCompactionError('commit', `${LOG} 手动压缩未能干净提交`, { cause: failure.error })
  if (failure.error instanceof SurfaceChangedError) throw new ManualCompactionError('changed', `${LOG} 手动压缩期间历史发生变化`, { cause: failure.error })
  throw new ManualCompactionError('summary', `${LOG} 手动压缩无法产出更小的摘要`, { cause: failure.error })
}

/**
 * 对一个选定位置区间执行单次压缩事务。选择与校验只读；空闲/日志校验与
 * compaction/start 同步相邻，因此持久开启标记就是摘要 yield 前的压缩锁。
 * 每个后续失败恰好做一次 compaction/end 尝试；闭合失败会留下可检测的
 * 未匹配 start。
 */
async function compactSurfaceRegion(dependencies, session, start, end, agent, options, signal) {
  if (options.owner === null) signal?.throwIfAborted()
  const selection = validateSurfaceRegion(session, start, end)
  const entryState = inspectCompactionEntryState(session)
  assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, 'compaction')
  let owner
  if (options.owner === null) {
    if (entryState.openTurn !== null) throw new ManualCompactionError('busy', `${LOG} 手动压缩：会话已有未闭合回合`)
    owner = null
  } else {
    if (entryState.openTurn === null) throw new Error(`${LOG} compactRegion: 无开启回合 —— 自动压缩事件必须被回合包住`)
    owner = entryState.openTurn
  }
  const compactionId = CompactionId(randomUUID())
  const lifecycle = {
    compactionId,
    ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
    turn: owner,
  }
  const startEvent = session.append('compaction/start', lifecycle)
  const assertStable = options.stability === 'whole-surface' ? assertWholeSurfaceUnchanged : assertSelectedSpanStable
  let failure
  let flushFailure
  let result
  let closed = false
  let closing = false
  let stage = 'summary'
  try {
    const summarized = await summarizeCompaction(dependencies, await prepareCompaction(dependencies, session, selection, signal), agent, compactionId, options.sourceCommandId, assertStable, signal)
    if (options.owner === null) signal?.throwIfAborted()
    assertStable(dependencies, session, summarized)
    stage = 'commit'
    const pending = commitCompactionBody(session, startEvent, summarized)
    closing = true
    const endEvent = session.append('compaction/end', lifecycle)
    closed = true
    result = completeCompaction(pending, endEvent)
  } catch (error) {
    failure = { error, stage: closing ? 'commit' : stage }
    if (!closing) {
      closing = true
      try {
        session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
        closed = true
      } catch (closeError) {
        failure = { error: closeError, stage: 'commit' }
      }
    }
  }
  if (closed && options.flush !== undefined) {
    try {
      await options.flush()
    } catch (error) {
      flushFailure = error
    }
  }
  if (options.owner === null) signal?.throwIfAborted()
  if (failure !== undefined) {
    if (options.owner === null) throwManualFailure(failure)
    throw failure.error
  }
  if (flushFailure !== undefined) throw new ManualCompactionError('persistence', `${LOG} 手动压缩持久化检查点失败`, { cause: flushFailure })
  if (result === undefined) throw new Error(`${LOG} 压缩已提交但没有结果`)
  const summaryTokens = Math.ceil(result.summary.reduce((total, block) => total + (typeof block.text === 'string' ? block.text.length : 0), 0) / 4)
  console.log(LOG + ` 压缩完成: 表面[${selection.startIdx}..${selection.endIdx}] seq ${result.shadowedRange.start}..${result.shadowedRange.end} shadow=${result.shadowedTokenCount} 摘要≈${summaryTokens} tokens 压缩后 surface=${dependencies.meter.measure(session).totalTokens}`)
  return result
}

// ---------------------------------------------------------------------------
// 引擎本体
// ---------------------------------------------------------------------------

/** 解析最近一次路由请求的准确 provider/model。 */
function routedTarget(session) {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

/** 路由请求预留的输出 token（信封自己的 maxTokens 优先，其次适配器默认值）。 */
function reservedCompletionTokens(agent, defaultMaxTokens) {
  return agent.session.requestHeader()?.config.maxTokens ?? defaultMaxTokens ?? 0
}

/** 会话目标：路由目标优先，其次 AgentOptions（用于解析可选覆盖）。 */
function conversationTarget(agent) {
  const routed = routedTarget(agent.session)
  if (routed !== undefined) return routed
  if (agent.options.provider === undefined || agent.options.provider.length === 0 || agent.options.model === undefined || agent.options.model.length === 0) return undefined
  return { provider: agent.options.provider, model: agent.options.model }
}

const thresholdModeSchema = z.string()
const thresholdRatioSchema = z.number()
const retainRatioSchema = z.number()
const summaryReserveTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)

/**
 * 比例阈值压缩引擎。用 ctx.tokenMeter 计价压力、保留与摘要收敛。
 * `summarize()` 是唯一自定义钩子（本实现内含降级阶梯）；回放与持久化
 * 策略保持与官方一致，所有定价决策都使用单例 token 计量表。
 */
var LocalCompactionEngine = class extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']
  static Config = z.object({
    compactionMode: z.string(),
    thresholdMode: thresholdModeSchema,
    thresholdRatio: thresholdRatioSchema,
    retainRatio: retainRatioSchema,
    summaryReserveTokens: summaryReserveTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    auto: z.boolean(),
  })

  config
  warnedTargets = new Set()
  overflowRetries = new WeakMap()
  overflowAgents = new WeakMap()
  cooledSessions = new WeakMap()

  constructor(ctx, config = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    if (config.summaryReserveTokens !== undefined) {
      const message = `${LOG} summaryReserveTokens 已弃用，配置值将被忽略（摘要上限按 max(8192, floor(0.1W)) 推导）`
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
      else console.warn(message)
    }
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /**
   * 注册步间压力触发与模型请求溢出恢复。compactIfNeeded 保持动态派发，
   * 子类覆盖在事件时刻生效。
   */
  _registerAutomaticCompaction() {
    const { ctx } = this
    const logResult = (result, trigger) => {
      ctx.logger.info(`${LOG} (${trigger}): 替换 ${result.shadowedSeqs.length} 个表面节点（seq ${result.shadowedRange.start}-${result.shadowedRange.end}，约 ${result.shadowedTokenCount} token）`)
    }
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (!signal.aborted) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedTargets.has(error.targetKey)) return next()
            this.warnedTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`${LOG} 步间压缩失败: ${message}；回合继续`)
        }
      }
      return next()
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        this.cooledSessions.set(session, nextCooldownState(this.cooledSessions.get(session), event.type))
        return
      }
     if (event.type !== 'assistant/message') return
     const agent = this.overflowAgents.get(session)
     if (agent !== undefined) this.overflowRetries.delete(agent)
   })
    // DSH 0.4 移除了 agent/request-error：溢出恢复改挂 agent/request-finish，
    // 与 dsh-compaction-basic 0.4 对齐；max-tokens 静默截断也纳入恢复。
    ctx.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
      const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflowed = (reason.kind === 'error' || reason.kind === 'aborted') && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
      if (!cut && !overflowed || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= this.config.maxOverflowRetries) return next()
      console.log(LOG + (cut
        ? ` 溢出恢复触发: max-tokens 静默截断（maxTokens=${reason.maxTokens}）`
        : ` 溢出恢复触发: ${reason.failure.code} ${shortError(reason.failure)}`))
      const recover = async () => {
        const generation = agent.session.surface.replaceGeneration
        let result
        try {
          result = await this.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (recoveryError) {
          const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
          if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
            ctx.logger.warn(`${LOG} 溢出压缩在持久表面推进后失败: ${message}；从替换后的表面重试`)
            return true
          }
          ctx.logger.warn(`${LOG} 溢出压缩失败: ${message}；${signal.aborted ? '取消阻止重试' : cut ? '原样重发请求' : '保留原始请求错误'}`)
          return false
        }
        if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return false
        if (result !== null) logResult(result, 'context overflow recovery')
        return true
      }
      if (cut) {
        if (selectCompactableRange(agent.session, this.ctx.tokenMeter.measure(agent.session), 0) === null) return next()
        this.overflowRetries.set(agent, retries + 1)
        return { kind: 'retry', beforeResend: async () => { await recover() } }
      }
      if (!await recover()) return next()
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
 }

  /**
   * 摘要降级阶梯：
   *   1. 路由模型本地摘要（回放前缀复用 KV 缓存；失败/空摘要重试一次）；
   *   2. 配置的云端 summarization 目标（可选，预算按其自身窗口推导）；
   *   3. 截断式检查点兜底（确定性，保证压缩总能落地）。
   * 本地剩余空间不足以容纳任何摘要调用时跳过对应目标，直接降级。
   */
  async summarize(input, agent, signal) {
    signal?.throwIfAborted?.()
    const meter = this.ctx.tokenMeter
    const replayTokens = estimateReplayTokens(meter, input)
    const routed = conversationTarget(agent)
    console.log(LOG + ` 摘要开始: 回放≈${replayTokens} token 路由=${routed === undefined ? '无' : `${routed.provider}/${routed.model}`}`)
    // 1) 路由模型本地摘要
    if (routed !== undefined) {
      try {
        const info = await this.ctx.llm.resolveModelInfo(routed.provider, routed.model, signal)
        const windowSize = info?.context?.contextWindow
        if (Number.isInteger(windowSize) && windowSize > 0) {
          const budget = cappedSummaryBudget(windowSize, replayTokens, this.config.summaryReserveTokens, this.config.thresholdMode ?? 'default')
          if (budget === null) {
            console.log(LOG + ` 本地摘要预算不足(回放≈${replayTokens} token)，降级云端`)
            this.ctx.logger.warn(`${LOG} ${routed.provider}/${routed.model}: 剩余空间不足以容纳摘要调用（回放约 ${replayTokens} token），跳过本地摘要`)
          } else {
            console.log(LOG + ` 摘要阶梯[本地] ${routed.provider}/${routed.model} 预算=${budget} token`)
            for (let attempt = 1; attempt <= 2; attempt += 1) {
              try {
                return await summarizeWithLlm(this.ctx, routed, input, agent, budget, signal)
              } catch (error) {
                if (signal?.aborted === true) throw error
                this.ctx.logger.warn(`${LOG} 本地摘要第 ${attempt} 次失败（${routed.provider}/${routed.model}）: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            console.log(LOG + ` 本地摘要 ${routed.provider}/${routed.model} 两次尝试均失败，降级下一级`)
          }
        } else {
          console.log(LOG + ` 本地模型 ${routed.provider}/${routed.model} 未声明上下文窗口，跳过本地摘要`)
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        this.ctx.logger.warn(`${LOG} 本地摘要目标解析失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // 2) 云端摘要回退（成对配置时启用）
    const { summarizationProvider, summarizationModel } = this.config
    if (summarizationProvider.length > 0 && summarizationModel.length > 0) {
      try {
        const info = await this.ctx.llm.resolveModelInfo(summarizationProvider, summarizationModel, signal).catch(() => undefined)
        const windowSize = info?.context?.contextWindow
        const budget = Number.isInteger(windowSize) && windowSize > 0
          ? cappedSummaryBudget(windowSize, replayTokens, this.config.summaryReserveTokens, this.config.thresholdMode ?? 'default')
          : 8192
        console.log(LOG + ` 摘要阶梯[云端] ${summarizationProvider}/${summarizationModel} 预算=${budget === null ? '不足' : `${budget} token`}`)
        if (budget !== null) {
          return await summarizeWithLlm(this.ctx, { provider: summarizationProvider, model: summarizationModel }, input, agent, budget, signal)
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        this.ctx.logger.warn(`${LOG} 云端摘要失败（${summarizationProvider}/${summarizationModel}）: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // 3) 截断式检查点兜底
    console.log(LOG + ' 摘要阶梯[截断兜底] 无可用摘要模型，降级截断式检查点')
    this.ctx.logger.warn(`${LOG} 摘要降级为截断式检查点（无可用摘要模型）`)
    return truncationFallback(meter, input, signal)
  }

  /**
   * 步间压力或 provider 确认的上下文溢出触发压缩。两个触发都用最近持久
   * 路由请求信封计价；溢出路径绕过阈值与尾巴策略以强制一次有效缩减。
   */
  async compactIfNeeded(agent, trigger, signal) {
    const target = routedTarget(agent.session)
    if (target === undefined) return null
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session)
    const prune = this.ctx.get('toolResultPruner')
    const mode = this.config.compactionMode
    const thresholdMode = this.config.thresholdMode ?? 'default'
    // 溢出分支必须排在冷却判断之前：本回合已压过一次又再次溢出时，冷却若先生效会
    // 把唯一的兜底一起关掉，请求直接硬失败。溢出是硬错误，绕开冷却强制再压一次。
    if (trigger === 'context-overflow') {
      if (pruneBeforeCompaction(mode, prune, agent.session)) {
        measurement = meter.measure(agent.session)
      }
      const range = selectCompactableRange(agent.session, measurement, 0)
      if (range === null) return null
      const result = await this.compactRegion(range.start, range.end, agent, signal)
      this.afterCompaction(agent, prune)
      return result
    }
    // 压缩后冷却：同一 turn 内不再裁剪也不再压缩（三档都生效）
    if (this.cooledSessions.get(agent.session) === true) {
      console.log(LOG + ' 压缩后冷却中：本回合不再裁剪或压缩')
      return null
    }
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (info.context === undefined) {
      throw new TargetPressureConfigError(targetKey, `${LOG} ${targetKey} 未声明上下文容量；请在该适配器模型上配置 contextWindow`)
    }
    const reserved = reservedCompletionTokens(agent, info.defaultMaxTokens)
    const windowSize = info.context.contextWindow
    const spec = resolveSpec({
      windowSize,
      reserved,
      thresholdRatio: this.config.thresholdRatio,
      retainRatio: this.config.retainRatio,
      summaryReserveTokens: this.config.summaryReserveTokens,
      thresholdMode,
    })
    if (spec.thresholdTokens <= 0) {
      const message = thresholdMode === 'utilization'
        ? `${LOG} ${targetKey}: 窗口 ${windowSize} 被利用率阈值线（Q=${utilizationSummaryTarget(windowSize)}）+ 边距 ${spec.margin} 或 92% 比例帽压至不可用，无法触发压缩；请调大该模型条目的 contextWindow`
        : `${LOG} ${targetKey}: 窗口 ${windowSize} 装不下预留输出 ${reserved} + 边距 ${spec.margin}（或摘要上限 ${spec.summaryCap} + 边距），无法触发压缩；请调大该模型条目的 contextWindow 或调小 maxTokens`
      throw new TargetPressureConfigError(targetKey, message)
    }
    if (thresholdMode === 'default' && spec.thresholdTokens < spec.proportional && !this.warnedTargets.has(targetKey)) {
      this.warnedTargets.add(targetKey)
      this.ctx.logger.warn(`${LOG} ${targetKey}: 预留输出 ${reserved} / 摘要上限 ${spec.summaryCap} / 边距 ${spec.margin} 挤压阈值，从比例值 ${spec.proportional} 下调为 ${spec.thresholdTokens}（窗口 ${info.context.contextWindow}）`)
    }
    const binding = thresholdBindingLabel(spec, windowSize, reserved, thresholdMode)
    console.log(LOG + ` 压力检查: surface=${measurement.totalTokens} 阈值=${spec.thresholdTokens} 窗口=${info.context.contextWindow} 阈值模式=${thresholdMode} 绑定=${binding} → ${measurement.totalTokens >= spec.thresholdTokens ? '触发' : '未触发'}`)
    if (measurement.totalTokens < spec.thresholdTokens) return null
    console.log(LOG + ` pre-step 压力触发: pressure=${measurement.totalTokens} 阈值=${spec.thresholdTokens} 模式=${mode} 阈值模式=${thresholdMode} 绑定=${binding}${mode === 'legacy' ? '，先修剪工具结果' : '，不裁剪'}`)
    if (pruneBeforeCompaction(mode, prune, agent.session)) {
      measurement = meter.measure(agent.session)
    }
    if (measurement.totalTokens < spec.thresholdTokens) {
      console.log(LOG + ` 修剪后未触发: surface=${measurement.totalTokens} < 阈值=${spec.thresholdTokens}`)
      return null
    }
    let result = null
    for (let attempt = 0; attempt <= this.config.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        if (result === null) return null
        // 已压缩过但 surface 仍高于阈值且无可选区间：剩余为保留尾巴/纯检查点，
        // 不再重试也不中止步骤 —— 阈值是压力策略线而非硬溢出，真实溢出由
        // context-overflow 触发器（retainTokens=0 强制压缩）兜底。
        console.log(LOG + ` 已无进一步可压缩区间（剩余为保留尾巴/检查点），surface=${measurement.totalTokens} 仍高于阈值 ${spec.thresholdTokens}；本轮回此为止，溢出由 overflow 兜底`)
        return result
      }
      const surfaceNodes = agent.session.surface.nodes
      console.log(LOG + ` 开始压缩(第${attempt + 1}次): 表面[${surfaceNodes.indexOf(range.start)}..${surfaceNodes.indexOf(range.end)}] seq ${range.start}..${range.end}`)
      result = await this.compactRegion(range.start, range.end, agent, signal)
      this.afterCompaction(agent, prune)
      measurement = meter.measure(agent.session)
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }
    throw new Error(`${LOG} ${this.config.compactionRetries + 1} 次压缩后仍高于阈值（${measurement.totalTokens} 估算 token >= 阈值 ${spec.thresholdTokens}）`)
  }

  /**
   * 压缩提交后的收尾：登记本回合冷却；pruneAfter 模式（merge / merge-full-tail-request）
   * 再裁剪保留尾部。这两档的摘要输入恒取自裁剪前的 surface（pruneBeforeCompaction 为
   * false），因此这次裁剪落在摘要提交之后 —— 从下一次请求看仍是单次 surface 改写。
   */
  afterCompaction(agent, prune) {
    this.cooledSessions.set(agent.session, nextCooldownState(true, 'compaction/commit'))
    const plan = resolveCompactionPlan(this.config.compactionMode)
    if (plan.pruneAfter && prune !== undefined && prune !== null) {
      prune.pruneSession(agent.session)
      console.log(LOG + ` ${plan.mode}: 摘要已提交，随后裁剪保留尾部（单次请求边界内的改写）`)
    }
  }

  /** 用有效 token 计量表对 agent 拥有的表面压缩一个闭区间。 */
  async compactRegion(start, end, agent, signal) {
    return compactSurfaceRegion(this.regionDependencies(agent), agent.session, start, end, agent, {
      owner: 'current-turn',
      stability: 'whole-surface',
    }, signal)
  }

  /** 空闲会话的手动压缩（/compact），独立标记对持久化后才返回。 */
  compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted()
    console.log(LOG + ' 手动压缩 (/compact): 开始')
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(agent.session, this.ctx.tokenMeter.measure(agent.session), 0)
          if (range === null) return null
          return await compactSurfaceRegion(this.regionDependencies(agent), agent.session, range.start, range.end, agent, {
            owner: null,
            stability: 'selected-span',
            ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
            flush: async () => {
              await this.ctx.sessions.flush(agent.session)
            },
          }, operationSignal)
        } catch (error) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) throw new ManualCompactionError('cancelled', `${LOG} 手动压缩已取消`, { cause: error })
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error) {
      throw new ManualCompactionError('busy', `${LOG} 手动压缩需要空闲且无排队唤醒工作的 agent`, { cause: error })
    }
  }

  /** 绑定有效 token 计量表与动态派发的摘要钩子。 */
  regionDependencies(agent) {
    return {
      meter: this.ctx.tokenMeter,
      fullTail: resolveCompactionPlan(this.config.compactionMode).fullTailRequest,
      summaryReserveTokens: this.config.summaryReserveTokens,
      thresholdMode: this.config.thresholdMode ?? 'default',
      summaryWindow: (signal) => this.resolveSummaryWindow(agent, signal),
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...(signal === undefined ? {} : { signal }),
      }, () => false),
    }
  }

  /**
   * 路由模型的上下文窗口，供摘要回放降级判定；解析失败或未声明时返回 undefined
   * （判定跳过，保持 full-tail 回放）。
   */
  async resolveSummaryWindow(agent, signal) {
    const target = conversationTarget(agent)
    if (target === undefined) return undefined
    try {
      const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
      const windowSize = info?.context?.contextWindow
      return Number.isInteger(windowSize) && windowSize > 0 ? windowSize : undefined
    } catch (error) {
      if (signal?.aborted === true) throw error
      return undefined
    }
  }
}

export { LocalCompactionEngine, LocalCompactionEngine as default, selectCompactableRange }
