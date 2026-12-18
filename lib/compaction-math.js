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
 * 参与压力项推导的预留量封顶比例（占窗口比例）。
 *
 * 插件将模型条目的 maxTokens 注册为 -c 的四分之一（= 0.25W）；若压力项按全量从窗口中
 * 扣除，阈值会被钉死在 ≈ 0.75W − margin，触发比例（默认 0.9）永远无法生效。封顶后
 * 压力项保留部分最坏情况输出守卫，超出封顶预算的近窗口请求由上下文溢出触发器
 * （retainTokens=0 强制压缩）兜底。
 */
export const PRESSURE_RESERVED_RATIO = 0.1

/**
 * 派生一次压缩的完整预算规格。
 *
 *   margin           = clamp(floor(0.05×W), 1024, 8192)
 *   summaryCap       = max(floor(0.1×W), min(max(1024, summaryReserve), max(1024, floor(0.25×W))))  // 摘要输出上限：窗口 10% 地板与现状线取大者
 *   pressureReserved = min(reserved, floor(0.1×W))                    // 压力项预留封顶，见 PRESSURE_RESERVED_RATIO
 *   threshold        = floor(min(ratio×W, W − pressureReserved − margin, W − summaryCap − margin))
 *   summaryUpper     = summaryCap
 *   retain（尾巴）   = min(floor((W − reserved)×retainRatio), threshold − summaryUpper − margin)
 *
 * threshold 取比例值、压力预算与摘要预算三者的较小者。压力项以封顶后的预留量
 * （min(reserved, 0.1W)）推导：插件把 maxTokens 注册为 -c 的四分之一（0.25W），按全量
 * 扣除会把阈值钉死在 ≈ 0.75W − margin，触发比例（默认 0.9）永远无法生效；封顶后阈值
 * 逼近比例值（256k@0.9 → ≈ 86.9%），超出封顶输出预算的近窗口请求由溢出触发器兜底。
 * 窗口小到装不下摘要时阈值自动下调而不是把压缩彻底禁用；仅当摘要上限 + 边距吃满整个
 * 窗口才返回 0（thresholdTokens=0，压缩不可用，上层转为配置警告）。retain 的比例项仍
 * 用全量 reserved（尾巴要为最坏情况输出留空间），其 tailCap 封顶保证"压缩后总占用
 * ≈ retain + 摘要 ≤ threshold − margin"，下一轮不会再触发（根治正反馈）。
 *
 * @param windowSize         适配器报告的上下文窗口 W（正整数）
 * @param reserved           单次请求预留的输出 maxTokens（非负；0 表示未知；按
 *                           PRESSURE_RESERVED_RATIO 封顶后参与压力项推导
 * @param thresholdRatio     触发比例（默认 0.7）
 * @param retainRatio        原文尾巴比例（默认 0.16，按消息预算计）
 * @param summaryReserveTokens 摘要输出上限的封顶值（默认 10240）
 * @returns thresholdTokens ≤ 0 表示摘要上限 + 边距（或极小窗口）吃满窗口，无法触发。
 */
/**
 * 摘要输出上限："窗口 10%" 地板与现状线取大者：
 *
 *   cap = max(floor(0.1×W), min(max(1024, summaryReserve), max(1024, floor(0.25×W))))
 *
 * 现状线 = 0.25W 随窗自适应、以 summaryReserveTokens（默认 10240）封顶、1024 保底。
 * 大窗里现状线停在 10240 不再增长，地板让摘要预算随窗口继续放大（1M→104857）。
 *
 * 地板 0.1 复用 PRESSURE_RESERVED_RATIO —— 同值同义：窗口里最多给输出留一成（压力项
 * 推导对 reserved 的扣除同样按 0.1W 封顶）。两者对齐后，大窗里（reserved ≥ 0.1W，含引擎
 * 实际注册的 0.25W）摘要线 W − cap − margin 与压力线 W − min(reserved, 0.1W) − margin 在
 * 0.9W − margin 处重合，触发阈值在所有窗口尺寸保持不变（32k/256k/1M → 22938/227738/935527）。
 * 小窗（<102400）0.1W 线低于现状线，取大者即现状线，行为完全不变；summaryReserve 只能
 * 把上限抬到地板之上，不能再压到地板之下。
 */
export function summaryCapTokens(windowSize, summaryReserveTokens = 10240) {
  // 现状线：0.25W 随窗自适应，以 summaryReserveTokens 封顶、1024 保底
  const legacyCap = Math.min(Math.max(1024, summaryReserveTokens), Math.max(1024, Math.floor(windowSize * 0.25)))
  // 与"窗口 10%"地板取大者；地板复用 PRESSURE_RESERVED_RATIO（同值同义：最多给输出一成），对齐理由见上方 JSDoc
  return Math.max(Math.floor(windowSize * PRESSURE_RESERVED_RATIO), legacyCap)
}

export function resolveSpec({ windowSize, reserved = 0, thresholdRatio = 0.7, retainRatio = 0.16, summaryReserveTokens = 10240 }) {
  // 保留尾巴必须严格小于触发阈值：否则"压缩后仍高于阈值"，正反馈无解。
  // merge 模式的默认 retainRatio 是 0.3，仍须通过这条校验。
  if (!(retainRatio > 0) || retainRatio >= thresholdRatio) {
    throw new Error(`retainRatio (${retainRatio}) 必须在 (0, thresholdRatio=${thresholdRatio}) 内`)
  }
  const margin = marginTokens(windowSize)
  const proportional = Math.floor(windowSize * thresholdRatio)
  // 压力项封顶：只扣 min(reserved, 0.1W)，避免全量 maxTokens（c/4）把阈值钉死；见 PRESSURE_RESERVED_RATIO
  const pressureReserved = Math.min(reserved, Math.floor(windowSize * PRESSURE_RESERVED_RATIO))
  const pressureBudget = windowSize - pressureReserved - margin
  // 摘要安全项：触发时还要留得下一次摘要调用（cap + 余量），否则摘要必然越界
  const summaryCap = summaryCapTokens(windowSize, summaryReserveTokens)
  const summaryBudget = windowSize - summaryCap - margin
  const thresholdTokens = Math.min(proportional, pressureBudget, summaryBudget)
  if (thresholdTokens <= 0) {
    return { margin, proportional, pressureReserved, thresholdTokens: 0, summaryCap, summaryUpper: summaryCap, tailCap: 0, retainTokens: 0 }
  }
  // 尾巴封顶用的摘要预留与摘要输出上限取同一值，保证"压完不再触发"
  const summaryUpper = summaryCap
  const tailCap = Math.max(0, thresholdTokens - summaryUpper - margin)
  // 比例项仍用全量 reserved：尾巴要为最坏情况输出留空间（条目 maxTokens 不变）
  const proportionalRetain = Math.floor((windowSize - reserved) * retainRatio)
  const retainTokens = Math.min(proportionalRetain, tailCap)
  return { margin, proportional, pressureReserved, thresholdTokens, summaryCap, summaryUpper, tailCap, retainTokens }
}

/**
 * 摘要调用的输出预算：W − 回放输入估算 − margin。不足 1024 返回 null，
 * 调用方跳过注定溢出的摘要请求，直接走降级阶梯（云端 → 截断兜底）。
 * 修复原版写死 65536 输出上限在 32k 窗口上必然越界的问题。
 */
export function summaryCallBudget(windowSize, replayTokens, margin) {
  const budget = Math.floor(windowSize - replayTokens - margin)
  return budget >= 1024 ? budget : null
}
