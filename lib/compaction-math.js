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

/**
 * 摘要输出上限："窗口 10%" 地板与现状线取大者：
 *
 *   cap = max(floor(0.1×W), min(max(1024, summaryReserve), max(1024, floor(0.25×W))))
 *
 * 现状线 = 0.25W 随窗自适应、以 summaryReserveTokens（默认 10240）封顶、1024 保底。
 * 大窗里现状线停在 10240 不再增长，地板让摘要预算随窗口继续放大（1M→104857）。
 * 小窗（<102400）0.1W 线低于现状线，取大者即现状线；summaryReserve 只能把上限抬到
 * 地板之上，不能再压到地板之下。
 */
export function summaryCapTokens(windowSize, summaryReserveTokens = 10240) {
  // 现状线：0.25W 随窗自适应，以 summaryReserveTokens 封顶、1024 保底
  const legacyCap = Math.min(Math.max(1024, summaryReserveTokens), Math.max(1024, Math.floor(windowSize * 0.25)))
  // 与"窗口 10%"地板取大者，理由见上方 JSDoc
  return Math.max(Math.floor(windowSize * SUMMARY_WINDOW_FLOOR_RATIO), legacyCap)
}

/**
 * 派生一次压缩的完整预算规格。
 *
 *   margin      = clamp(floor(0.05×W), 1024, 8192)
 *   summaryCap  = max(floor(0.1×W), min(max(1024, summaryReserve), max(1024, floor(0.25×W))))  // 摘要输出上限：窗口 10% 地板与现状线取大者
 *   threshold   = floor(min(ratio×W, W − reserved − margin, W − summaryCap − margin))
 *   summaryUpper= summaryCap
 *   retain（尾巴）= min(floor((W − reserved)×retainRatio), threshold − summaryUpper − margin)
 *
 * threshold 取比例值、输出预算与摘要预算三者的较小者。输出预算按模型条目实际注册的
 * maxTokens（reserved）全量扣除：只要占用低于阈值，即使本步输出打满 maxTokens，
 * 总占用也不会越过 W − margin —— 任何一步满输出都不越界。这取消了过去"压力项只扣
 * 一成窗口"的封顶：插件把 maxTokens 注册为 -c 的四分之一（0.25W），阈值因此落在
 * ≈ 0.75W − margin = 70%（32k/128k 都与比例值 0.7 基本重合）；maxTokens 改动后阈值
 * 自动跟随，配置比例只作为额外上限。
 * 窗口小到装不下摘要时阈值自动下调而不是把压缩彻底禁用；仅当预留输出 + 边距（或摘要
 * 上限 + 边距）吃满整个窗口才返回 0（thresholdTokens=0，压缩不可用，上层转为配置警告）。
 * 其 tailCap 封顶保证"压缩后总占用 ≈ retain + 摘要 ≤ threshold − margin"，下一轮不会
 * 再触发（根治正反馈）。
 *
 * @param windowSize         适配器报告的上下文窗口 W（正整数）
 * @param reserved           模型条目实际注册的单次输出 maxTokens（非负；0 表示未知）
 * @param thresholdRatio     触发比例（默认 0.7）
 * @param retainRatio        原文尾巴比例（默认 0.16，按消息预算计）
 * @param summaryReserveTokens 摘要输出上限的封顶值（默认 10240）
 * @returns thresholdTokens ≤ 0 表示预留输出 + 边距（或摘要上限 + 边距）吃满窗口，无法触发。
 */
export function resolveSpec({ windowSize, reserved = 0, thresholdRatio = 0.7, retainRatio = 0.16, summaryReserveTokens = 10240 }) {
  // 保留尾巴必须严格小于触发阈值：否则"压缩后仍高于阈值"，正反馈无解。
  // merge 模式的默认 retainRatio 是 0.3，仍须通过这条校验。
  if (!(retainRatio > 0) || retainRatio >= thresholdRatio) {
    throw new Error(`retainRatio (${retainRatio}) 必须在 (0, thresholdRatio=${thresholdRatio}) 内`)
  }
  const margin = marginTokens(windowSize)
  const proportional = Math.floor(windowSize * thresholdRatio)
  // 输出预算：阈值以下再打满一次 maxTokens 也不会越界（W − margin 为上界）
  const pressureBudget = windowSize - reserved - margin
  // 摘要安全项：触发时还要留得下一次摘要调用（cap + 余量），否则摘要必然越界
  const summaryCap = summaryCapTokens(windowSize, summaryReserveTokens)
  const summaryBudget = windowSize - summaryCap - margin
  const thresholdTokens = Math.min(proportional, pressureBudget, summaryBudget)
  if (thresholdTokens <= 0) {
    return { margin, proportional, thresholdTokens: 0, summaryCap, summaryUpper: summaryCap, tailCap: 0, retainTokens: 0 }
  }
  // 尾巴封顶用的摘要预留与摘要输出上限取同一值，保证"压完不再触发"
  const summaryUpper = summaryCap
  const tailCap = Math.max(0, thresholdTokens - summaryUpper - margin)
  // 比例项同样用全量 reserved：尾巴要为最坏情况输出留空间（条目 maxTokens 不变）
  const proportionalRetain = Math.floor((windowSize - reserved) * retainRatio)
  const retainTokens = Math.min(proportionalRetain, tailCap)
  return { margin, proportional, thresholdTokens, summaryCap, summaryUpper, tailCap, retainTokens }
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
