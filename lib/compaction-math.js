/**
 * Local Compaction — 纯数学推导层（零依赖，单测可直接导入）。
 *
 * 相对 dsh-compaction-basic 的两处根治（公式详见各函数注释）：
 *   1. 阈值按窗口成比例，且预留输出与安全边距参与推导 —— 修复原版写死
 *      headroom 65536 导致小窗（32k）阈值归零、压缩被整体禁用的问题；
 *   2. 保留尾巴由"压缩后总占用 < 阈值"反推封顶 —— 从构造上消除
 *      "摘要 + 尾巴在下一轮又触发压缩"的正反馈循环。
 */

/** 区间截断。 */
export function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi)
}

/** 压缩安全边距：随窗口 5% 缩放，限制在 [1024, 8192]。 */
export function marginTokens(windowSize) {
  return clamp(Math.floor(windowSize * 0.05), 1024, 8192)
}

/**
 * 摘要输出上限的窗口地板比例（占窗口比例）。
 *
 * 只用于摘要上限：窗口里最多给摘要输出留一成，让大窗的摘要预算随窗口继续放大。
 * 压力项不再复用这个比例 —— 阈值直接按模型条目实际注册的 maxTokens 扣除（见
 * resolveSpec），任何一步满输出都不会越界。
 */
export const SUMMARY_WINDOW_FLOOR_RATIO = 0.1

/** 阈值模式：default = 原三线取最小；utilization = 方案 B 利用率模式。 */
export const THRESHOLD_MODES = new Set(['default', 'utilization'])

/** 利用率模式的触发比例帽与摘要目标预算参数。 */
export const UTILIZATION_CAP_RATIO = 0.92
const UTILIZATION_Q_MIN = 6144
const UTILIZATION_Q_MAX = 16384

/**
 * 利用率模式的摘要净预算目标 Q（只用于摆放触发线，不截断摘要 maxTokens）：
 *   Q = clamp(floor(W/16), 6144, 16384)
 */
export function utilizationSummaryTarget(windowSize) {
  return clamp(Math.floor(windowSize / 16), UTILIZATION_Q_MIN, UTILIZATION_Q_MAX)
}

/**
 * 摘要输出上限：8192 地板与窗口 10% 取大者：
 *
 *   cap = max(8192, floor(0.1 × W))
 *
 * 单一曲线随窗口缩放（32K→8192，128K→13107，256K→26214，1M→104857），不再叠三层
 * min/max 夹心。旧 summaryReserveTokens 参数已废弃忽略；调用方多传第二参数在 JS 中无害。
 */
export function summaryCapTokens(windowSize) {
  return Math.max(8192, Math.floor(windowSize * SUMMARY_WINDOW_FLOOR_RATIO))
}

/**
 * 派生一次压缩的完整预算规格。
 *
 *   margin      = clamp(floor(0.05×W), 1024, 8192)
 *   summaryCap  = max(8192, floor(0.1×W))                    // 摘要输出上限
 *   default 阈值 = min(ratio×W, W − reserved − margin, W − summaryCap − margin)
 *   保留尾巴 K  = min(floor((W − reserved)×retainRatio), floor(0.25×T))  // 两种模式统一
 *
 * summaryUpper 字段仅为兼容旧读取保留（恒等于 summaryCap），内部计算不再使用它。
 *
 * @param windowSize         适配器报告的上下文窗口 W（正整数）
 * @param reserved           模型条目实际注册的单次输出 maxTokens（非负；0 表示未知）
 * @param thresholdRatio     触发比例（default 模式默认 0.7，范围 (0, 1]）
 * @param retainRatio        原文尾巴比例（默认 0.16，范围 (0, 1]，不要求小于 thresholdRatio）
 * @param summaryReserveTokens 已废弃并忽略（仅为兼容旧调用入参保留）
 * @param thresholdMode `default` 走三线取最小；`utilization` 走方案 B（`T = min(W−Q−margin, floor(0.92W))`）
 * @returns thresholdTokens ≤ 0 表示触发线被挤压至不可用，无法触发（summaryUpper 字段保留兼容）。
 */
export function resolveSpec({ windowSize, reserved = 0, thresholdRatio = 0.7, retainRatio = 0.16, summaryReserveTokens: _deprecatedSummaryReserveTokens, thresholdMode = 'default' }) {
  if (!THRESHOLD_MODES.has(thresholdMode)) {
    throw new Error(`未知 thresholdMode "${String(thresholdMode)}"（可选 default / utilization）`)
  }
  if (!(Number.isFinite(retainRatio) && retainRatio > 0 && retainRatio <= 1)) {
    throw new Error(`retainRatio (${String(retainRatio)}) 必须在 (0, 1] 内`)
  }
  if (thresholdMode === 'default' && !(Number.isFinite(thresholdRatio) && thresholdRatio > 0 && thresholdRatio <= 1)) {
    throw new Error(`thresholdRatio (${String(thresholdRatio)}) 必须在 (0, 1] 内`)
  }
  const margin = marginTokens(windowSize)
  const summaryCap = summaryCapTokens(windowSize)
  const tailCapFor = (threshold) => Math.floor(0.25 * threshold)
  if (thresholdMode === 'utilization') {
    // 方案 B：T = min(W − Q − margin, floor(0.92W))，Q = clamp(floor(W/16), 6144, 16384)。
    // 放弃"一步满输出不越 W−margin"保证；尾部风险由 context-overflow 恢复承接。
    const summaryTarget = utilizationSummaryTarget(windowSize)
    const summaryTargetLine = windowSize - summaryTarget - margin
    const capLine = Math.floor(windowSize * UTILIZATION_CAP_RATIO)
    const thresholdTokens = Math.min(summaryTargetLine, capLine)
    if (thresholdTokens <= 0) {
      return { margin, proportional: capLine, summaryTargetLine, thresholdTokens: 0, summaryCap, summaryUpper: summaryCap, tailCap: 0, retainTokens: 0 }
    }
    const tailCap = tailCapFor(thresholdTokens)
    const retainTokens = Math.min(Math.floor((windowSize - reserved) * retainRatio), tailCap)
    return { margin, proportional: capLine, summaryTargetLine, thresholdTokens, summaryCap, summaryUpper: summaryCap, tailCap, retainTokens }
  }
  const proportional = Math.floor(windowSize * thresholdRatio)
  const pressureBudget = windowSize - reserved - margin
  const summaryBudget = windowSize - summaryCap - margin
  const thresholdTokens = Math.min(proportional, pressureBudget, summaryBudget)
  if (thresholdTokens <= 0) {
    return { margin, proportional, thresholdTokens: 0, summaryCap, summaryUpper: summaryCap, tailCap: 0, retainTokens: 0 }
  }
  const tailCap = tailCapFor(thresholdTokens)
  const retainTokens = Math.min(Math.floor((windowSize - reserved) * retainRatio), tailCap)
  return { margin, proportional, thresholdTokens, summaryCap, summaryUpper: summaryCap, tailCap, retainTokens }
}

/**
 * 摘要调用的最低输出预算（跳过阈值）：算出的预算低于该值时返回 null，
 * 调用方跳过本地摘要请求，直接走降级阶梯（云端 → 截断兜底）。
 *
 * 取值依据（2026-12-23/24 实测日志，12 次 compaction 请求，预算 ≈ 26K 全部成功）：
 * 实际输出 3213–10043 token，中位数 ≈ 4852。摘要指令强制 8 段固定 Markdown 结构
 * 且要求逐字保留路径/命令/签名，输出长度存在结构性地板，不随回放内容变小而等比
 * 缩短。预算 < 3213（实测最小输出）必然被 max_tokens 截断；预算落在旧门槛 1024
 * 到中位数附近时，请求大概率截断 → 质量校验失败 → 重试一次 → 仍降级，
 * 等于白付两次全量回放。取 4096：覆盖实测最小输出并留约 27% 余量，同时仍低于
 * 中位数（输出长度过半的场景不受影响）。
 */
export const MIN_SUMMARY_CALL_BUDGET_TOKENS = 4096

/**
 * 摘要调用的输出预算：W − 回放输入估算 − margin。不足 MIN_SUMMARY_CALL_BUDGET_TOKENS
 * 返回 null，调用方跳过注定截断的摘要请求，直接走降级阶梯（云端 → 截断兜底）。
 * 修复原版写死 65536 输出上限在 32k 窗口上必然越界的问题。
 */
export function summaryCallBudget(windowSize, replayTokens, margin) {
  const budget = Math.floor(windowSize - replayTokens - margin)
  return budget >= MIN_SUMMARY_CALL_BUDGET_TOKENS ? budget : null
}
