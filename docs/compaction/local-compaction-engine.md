# 本地压缩引擎（v2.1.4）

> 插件总览与快速上手见 [README.md](../../README.md).

本插件以子路径导出形式提供压缩引擎 LocalCompactionEngine，继承官方 CompactionEngine 基类，用于替换 DSH 内置压缩引擎。面向 32k\~256k 本地上下文窗口，解决内置引擎的两类问题：触发阈值被固定预留量压低乃至静默停用；压缩后占用仍然偏高，下一轮再次触发压缩形成正反馈。

## 包名与存在形式

| 项     | 说明                                                                      |
| :---- | :---------------------------------------------------------------------- |
| 引擎入口  | 子路径导出 dsh-local-llm-controller/compaction                               |
| 导出类   | LocalCompactionEngine，继承 @deepseek-ai/dsh-compaction 的 CompactionEngine |
| 替换对象  | @deepseek-ai/dsh-compaction-basic（DSH 内置压缩引擎）                           |
| 运行时注册 | 引擎注册为 ctx.compaction，手动 /compact 命令自动兼容                                 |
| 宿主依赖  | @deepseek-ai/dsh-\* 以 >=0.4.0-rc.1 声明，由 DSH 宿主提供，DSH 升级无需修改版本号          |

## 与旧版 DSH 默认压缩的区别（0.1.x/0.2.x 时代）

> 本表对照的是 DSH 0.1.x/0.2.x 时代的旧内置引擎。DSH 0.4.0-rc.1 已重写内置引擎，最新对比与取舍见下文「与 DSH 自带压缩引擎（0.4.0-rc.1）的对比与取舍」。

| 维度     | DSH 默认（dsh-compaction-basic）                     | 本引擎                                       |
| :----- | :----------------------------------------------- | :---------------------------------------- |
| 触发阈值   | min(0.8W, W − maxTokens − 65536)，预留量为固定常数        | 由 `thresholdMode` 选择（与 `compactionMode` 正交）：默认 `default` 为原三线取最小 `min(0.7W, W − maxTokens − margin, W − 摘要上限 − margin)`；可选 `utilization` 利用率模式（见下） |
| 小窗口表现  | 32768 窗口公式为负，自动压缩静默停用；131072 窗口阈值降至 37.5%，频繁提前压缩 | 默认 `default` 模式下 32768/131072/262144 窗口阈值均为 70%，且保留「一步满输出不越 W−margin」保证；`utilization` 模式把触发点提高到 76.25% 起并放弃该保证（数值见下方分模式表格） |
| 二次触发   | 摘要与保留尾部之和可能高于阈值，下一轮再次压缩                          | 尾部封顶构造保证压缩后占用远低于阈值，从构造上消除正反馈              |
| 摘要调用   | 固定 65536 token 预算                                | 三级降级（见下），输出预算按剩余空间动态推导                    |
| 工具结果修剪 | 可选 | 由 `compactionMode` 决定：`legacy` 压缩前修剪、`merge`/`merge-full-tail-request` 摘要提交后修剪 |
| 适用场景   | 百万级云端窗口                                          | 32k\~256k 本地窗口                            |

## 核心机制

两种阈值模式（`thresholdMode`）与三种裁剪模式（`compactionMode`）相互独立；选区间、工具配对平衡、提交校验、本地/云端/截断降级阶梯与截断兜底在两种阈值模式下完全共用，只有下表列出的纯阈值与预算项按模式区分：

| 机制   | `default`（默认） | `utilization`（利用率模式，方案 B） |
| :--- | :--- | :--- |
| 触发阈值 T | `min(比例线, 压力线, 摘要线)`（见下方公式） | `min(W − Q − margin, floor(0.92W))` |
| 「一步满输出不越界」保证 | **保留**：压力线保证阈值以下打满一次 `reserved` 也不越 `W − margin` | **放弃**：不扣 `reserved`、不预留 `summaryCap`；触发线可越过 `0.75W`（`maxTokens = c/4` 时的硬窗口满输出上限），超窗风险交给溢出恢复兜底 |
| 摘要 maxTokens 预算 | `min(summaryCap, W − 实际回放 − margin)`，`summaryCap = max(8192, floor(0.1W))`；预算为 null（动态剩余 `< 4096`）时不发模型、走降级 | `W − 实际回放 − margin`（**不与 summaryCap 取小**）；预算 < **4096** 硬底线时不发模型、走降级 |
| 回放降级门槛（仅 `merge-full-tail-request` 等 full-tail 档，在选回放时判一次，不用于跳模型） | 满足任一即把 full-tail 改为只回放阴影区：`budget === null`（动态剩余 `W − R_full − margin < 4096`）或 `budget < max(2048, floor(summaryCap/2))`（其中 `budget = min(summaryCap, W − R_full − margin)`，仅当动态剩余 ≥4096 时才非 null） | 先用完整回放判降级：动态剩余 `W − R_full − margin < 4096`（即 `budget === null` 或 `budget < 4096`）时改为只回放阴影区；再对选定回放判 4096：对最终选定输入重算预算，仍 `< 4096`（`budget === null`）才跳过本地模型 |
| 保留尾巴 K（两模式公式已统一） | `min(floor(retainRatio × (W − reserved)), floor(0.25T))`（`summaryUpper` 返回字段仅作兼容保留，恒等于 `summaryCap`，内部不再使用） | `min(floor(retainRatio × (W − reserved)), floor(0.25T))`（`retainRatio` 默认 0.16） |
| 默认溢出恢复重试 `maxOverflowRetries` | **1**（显式配置优先） | **3**（显式配置优先） |
| 参数作用域 | `thresholdRatio` 与 `retainRatio` 生效，各自只需在 `(0, 1]` 内（**不再要求 `retainRatio < thresholdRatio`**）；`summaryReserveTokens` 已废弃忽略 | `thresholdRatio` 与 `summaryReserveTokens` **均不参与**阈值、摘要预算、尾巴或回放门槛计算；`retainRatio` 只需在 `(0, 1]` 内（另受 `floor(0.25T)` 封顶） |

**跳过本地模型的门槛两模式相同**：跳过本地模型看的不是上面的回放降级门槛，而是 `summarize` 对**最终选定的回放输入**重新计算的 `budget === null`（即 `W − R_选定 − margin < 4096`）——只有它（或模型未声明窗口）才跳过本地模型并进入云端/截断降级阶梯；若降级到阴影区后预算落在 `[4096, F)`（`F` 为上表回放降级门槛，仅 default 可能出现），仍会正常请求本地模型。

其他两模式完全共用的机制：

- **摘要降级阶梯**：本地路由模型摘要（默认档 `merge-full-tail-request` 复用 KV 前缀缓存，自动重试，默认共 2 次尝试）→ 云端摘要目标（可选）→ 截断式检查点兜底（确定性构造，不依赖模型，避免摘要模型失败导致压缩流程卡死）。
- **前置修剪**：`legacy` 在压缩前修剪旧工具结果（修剪后达标则跳过 LLM 摘要）；`merge`/`merge-full-tail-request` 在摘要提交后裁剪保留尾部。
- **摘要回放范围**：`legacy`/`merge` 只回放阴影区（不含保留尾巴）；`merge-full-tail-request` 默认回放全部对话（含尾巴）以命中 KV 缓存，当可用摘要预算低于上表的回放降级门槛时自动改为只回放阴影区，预算恢复后自动回到 full-tail。
> **兼容性说明**：溢出恢复挂在 DSH 0.4 的 `agent/request-finish` 事件上（旧版 DSH 的 `agent/request-error` 事件已被移除）；`CONTEXT_WINDOW_EXCEEDED` 溢出错误与 `max-tokens` 静默截断都会触发恢复。

- **溢出恢复**：请求报 `CONTEXT_WINDOW_EXCEEDED` 或被 provider 静默截断 `max_tokens`（`max-tokens` 结束）时进入 `agent/request-finish` 恢复，压缩并重发模型请求。溢出分支排在冷却判断之前（**冷却不会拦截溢出恢复**）：溢出错误返回 `{ kind: 'retry' }` 后在宿主 `step()` 内直接重发，**不会重跑 `agent/pre-step` 压力检查**；静默截断返回 `{ kind: 'retry', beforeResend }`，压缩在重发前的 `beforeResend` 钩子内执行。但它不是无条件兜底：存在未闭合 `compaction/start` 锁、无开启回合、并发导致 surface 变化、`range === null`（纯检查点/区间收缩为空，静默截断时先做此检查）或「检查点不小于阴影区」校验失败时会放弃本次恢复；若重发再次报窗口溢出，达到 `maxOverflowRetries` 后交回原错误并结束当前 turn（会话不锁死，但当轮失败）。
- **运行日志**：全程携带 `[local-compaction]` 前缀；`压力检查` 与 `pre-step 压力触发` 均打印 `阈值模式=<mode> 绑定=<线名>`（同值并列最小用 `+` 连接，如 `比例线`、`压力线`、`摘要线`；利用率模式为 `摘要预算目标线`、`92%比例帽线`），可直接核对当前是哪条线绑定。

### 阈值模式公式与保证边界

**`thresholdMode: 'default'`（默认：原三线取最小与满输出保证保留；`summaryCap` 曲线与 `tailCap` 已按精简规则统一）**

```text
margin    = clamp(floor(0.05 × W), 1024, 8192)
summaryCap = max(8192, floor(0.1 × W))
比例线    = floor(thresholdRatio × W)                       // 默认 thresholdRatio = 0.7
压力线    = W − reserved − margin                           // reserved = 请求头 maxTokens（回退模型 defaultMaxTokens），插件注册为 c/4
摘要线    = W − summaryCap − margin
T         = min(比例线, 压力线, 摘要线)
K（保留尾巴） = min(floor(retainRatio × (W − reserved)), floor(0.25 × T))
```

保留构造性保证：非冷却且未触发压力压缩的正常步满足 `S < T ≤ W − reserved − margin`，因此打满一次 `maxTokens` 也不会超过 `W − margin`。默认配置下若 `T` 低于 `比例线`，仅打一次挤压警告；`T ≤ 0` 报配置错误并停用自动压力压缩。默认 c/4 预留与默认比例下 32K/128K/256K/1M 的触发点 T 和保留尾巴 K 与精简前完全一致（差异仅出现在 `W ≤ 5385` 极小窗的 `tailCap` 夹紧或 `32K < W < 102400` 的摘要上限过渡段）。

**`thresholdMode: 'utilization'`（方案 B，需手动指定）**

```text
Q             = clamp(floor(W / 16), 6144, 16384)           // 只用于摆放触发线的目标净摘要预算，不截断 maxTokens
摘要预算目标线 = W − Q − margin
92% 比例帽线   = floor(0.92 × W)
T             = min(摘要预算目标线, 92% 比例帽线)
```

> **保证边界（务必知悉）**：利用率模式放弃了「一步满输出不越界」的构造性保证。在插件默认 `reserved = maxTokens = c/4` 下，满 `c/4` 输出仍不越硬窗口 `W` 的数学分界线是 `0.75W`（`W − reserved`）：`default` 模式的压力线还在它之下并额外留出 `margin`，而 `utilization` 模式把触发线推到 `0.75W` 之上。因此在 `S < T` 放行的一步里，若输出超出触发边缘剩余的 `W − S` 空间，就会撞上窗口上限——由上面的 `context-overflow` 恢复路径兜底（默认最多恢复重试 3 次），恢复失败则当轮中断。

### 两模式阈值与触发点对照表

下表代入真实默认参数：插件注册的 `reserved = maxTokens = floor(W/4)`（即 c/4）、默认 `margin`、`retainRatio = 0.16`、`thresholdRatio = 0.7`，以及固定公式 `summaryCap = max(8192, floor(0.1W))`（已废弃的 `summaryReserveTokens` 不影响数值）。

**`thresholdMode: 'default'`（默认）**

| 窗口 W | margin | summaryCap | 比例线 | 压力线 | 摘要线 | 实际触发阈值 T（绑定线，占 W） | 保留尾巴 K |
|---|---:|---:|---:|---:|---:|---|---:|
| 32K (32768) | 1638 | 8192 | 22937 | 22938 | 22938 | **22937（比例线，70.00%）** | 3932 |
| 128K (131072) | 6553 | 13107 | 91750 | 91751 | 111412 | **91750（比例线，70.00%）** | 15728 |
| 256K (262144) | 8192 | 26214 | 183500 | 188416 | 227738 | **183500（比例线，70.00%）** | 31457 |
| 1M (1048576) | 8192 | 104857 | 734003 | 778240 | 935527 | **734003（比例线，70.00%）** | 125829 |

默认模式下四档都是比例线绑定（32K、128K 的压力线与摘要线仅高 1 token），满 c/4 正常输出在 `T` 以下也不越 `W − margin`。

**`thresholdMode: 'utilization'`（方案 B）**

| 窗口 W | Q | 摘要预算目标线 L_q | 92% 比例帽线 | 实际触发阈值 T（绑定线，占 W） | 保留尾巴 K | 名义刚越线摘要预算¹ |
|---|---:|---:|---:|---|---:|---:|
| 32K (32768) | 6144 | 24986 | 30146 | **24986（摘要预算目标线，76.25%）** | 3932 | 5632 |
| 128K (131072) | 8192 | 116327 | 120586 | **116327（摘要预算目标线，88.75%）** | 15728 | 7680 |
| 256K (262144) | 16384 | 237568 | 241172 | **237568（摘要预算目标线，90.63%）** | 31457 | 15872 |
| 1M (1048576) | 16384 | 1024000 | 964689 | **964689（92%比例帽线，92.00%）** | 125829 | 75183 |

¹ 名义刚越线摘要预算按 `B_参考 = W − (T + 512) − margin`（假设触发时回放额外开销恰好为 `H_allow = 512`）计算，**四档名义值都高于 4096 硬底线**；它不是固定预算，运行时的真实 `maxTokens` 严格等于 `W − 实际回放估算 − margin`。触发瞬间若 `S` 已超出 `T`（单步超调），多出的超调会等额吃掉摘要预算：32K 在扣除 512 指令开销后还能承受约 **1536 token** 的额外超调才跌破 4096（128K 约 **3584**，256K 约 **11776**，1M 极大）。一旦 full-tail 预算跌破 4096，会切为只回放阴影区（去掉保留尾巴 K 腾出的空间可转化为摘要输出预算）重算；连阴影区预算也 `< 4096` 时才走云端/截断兜底。

## 与 DSH 自带压缩引擎（0.4.0-rc.1）的对比与取舍

DSH 0.4.0-rc.1 重写了内置引擎 `@deepseek-ai/dsh-compaction-basic`，解决了本引擎当初针对的大部分问题：触发阈值不再扣减路由输出预留（默认触发比例升至 0.9；32k 窗口用 `headroomTokens: 8192` + `minSummaryTokens: 4096` 两个配置键即可启用，触发 75%）、摘要输出预算按剩余窗口拟合（fittedOutputCap）并带降级重试、检查点长度上限构造性防止「压完再压」正反馈、溢出恢复改挂 `agent/request-finish`（含 `max-tokens` 静默截断）。**默认场景下两者能力已高度重叠**，取舍只看下表的本引擎独有能力与一项成本。

### 本引擎独有、basic 配置补不上的

| 能力 | 本引擎 | basic 0.4.0-rc.1 |
| :-- | :-- | :-- |
| 「一步满输出不越窗」结构保证 | `default` 档把 `reserved` 扣进压力线，`T ≤ W − reserved − margin` 无条件成立，一步满输出永不越窗 | 公式不扣 `reserved`，且无配置键可改变；`reserved > headroomTokens` 时（如 256k 预设 `c/4 = 65536 > 32768`）贴触发点满输出会越窗，由溢出恢复消化（一次失败/截断请求 + 压缩 + 重发） |
| 压缩永不硬失败 | 三级阶梯尽头是确定性截断式检查点（头 40%/尾 60%，预算 `max(64, min(4096, 阴影区/4))`），任何情况下压缩落地 | 降级阶梯（缩工具结果 → 丢最老节点 → 估算减半 → 换路由）最终可硬失败：当轮报错 + 压力熔断暂停（`maxPressureFailures` 默认 3） |
| 触发点上限 | 利用率模式约 92%（256k：237568，90.63%） | `thresholdRatio` 受 `headroomTokens` 约束，256k 封顶 229376（87.5%） |
| 诊断 | 中文日志：绑定线名、摘要阶梯每步、回放降级原因 | 英文、克制 |

### basic 有、本引擎没有的（fork 漂移成本）

本引擎的触发/恢复机械改编自 basic 0.2.0-rc.1；basic 后续新增而本引擎未同步的：模型切换压力（换路由先压到新路由阈值之下，否则 `MODEL_SWITCH_COMPACTION_FAILED` 保留原模型）、压力熔断（连续 3 次失败暂停检查）、引用对话超限减半重引、按模型策略（`modelPolicies`）分路由配置。DSH 0.4 移除 `agent/request-error` 曾使本引擎溢出恢复失活（已修复迁移到 `agent/request-finish`），源码头注释的对照对象也仍是旧版 basic——**留着本引擎即长期承担 fork 漂移成本**。

### 取舍建议

- **256k 长上下文主场景，接受溢出时靠恢复兜底** → basic 默认即可（触发 87.5%、摘要预算约 24k、恢复机制完整），无需挂载本引擎。
- **32k 小窗口** → basic 加 `headroomTokens: 8192` + `minSummaryTokens: 4096` 即可启用（触发 75%）；本引擎 `default` 档开箱即用（触发 70%、`reserved` 全扣、结构不越窗）。
- **在意零失败请求或压缩永不硬失败**（无人值守、单 slot 本地 prefill 昂贵）→ 本引擎仍有不可替代价值；其利用率模式在 0.4 上已恢复兜底（溢出恢复迁移后），但模型切换压力/熔断等 basic 新机制仍缺。
- 两者同宗（本引擎改编自 basic 0.2.0-rc.1），提交结构、工具配对、检查点格式等行为细节一致，切换成本低。
## 接入方式：创建自定义 agent 模式

本引擎无法在安装后自动替换官方预设内置的压缩组：官方补丁机制的寻址范围不覆盖预设内部的插件列表。使用方式为在 DSH 中创建自定义 agent 模式（预设），并在其插件列表中声明压缩组：

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: local-compaction
      name: 'dsh-local-llm-controller/compaction'
    - id: command-compact
      name: '@deepseek-ai/dsh-command-compact'
    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config:
        thresholdChars: 4096
        headChars: 2048
        tailChars: 512
```

> isolate 字段必须保留：引擎通过 ctx.get 读取工具结果修剪器，两者需处于同一 isolate realm。

预设可通过用户层补丁文件声明（以 link 依赖注册进 profile 并列入 dsh.profile.bundles），也可通过 Web 设置编辑器创建。回落与停用：将压缩子行的 name 改回 @deepseek-ai/dsh-compaction-basic 即恢复官方引擎；修改后需重启 DSH 生效（bundle 补丁文件不参与热重载）。

> **配置写在哪里**：`compactionMode`、`thresholdMode` 等键必须写在预设**插件项的 `config`** 里（预设 `index.js` 中 `local-compaction` 那个对象），不能写在 profile 的 `cordis.patch.yml` 插件行上——补丁机制只负责装载 bundle，不覆盖预设内部的插件列表。默认行为不改可只写默认或省略 `thresholdMode`；手动开启方案 B 利用率模式的写法：

```js
{ "id": "local-compaction", "name": "dsh-local-llm-controller/compaction",
  "config": { "compactionMode": "merge", "thresholdMode": "utilization" } }
```

> 修改后需重启 DSH 生效。验证方式：自动压力检查日志出现 `模式=<mode> 阈值模式=<thresholdMode> 绑定=<绑定线>`（`阈值模式` 默认 `default`，手动指定后为 `utilization`；`legacy` 显示 `先修剪工具结果`，另两档显示 `不裁剪`），`merge`/`merge-full-tail-request` 提交后另有 `<mode>: 摘要已提交，随后裁剪保留尾部`。

引擎子行的可选配置：

| 配置键                                                 | 说明           |
| :-------------------------------------------------- | :----------- |
| compactionMode                                      | 压缩与裁剪的顺序模式（只管裁剪时机与回放策略）：`legacy`（历史行为，先裁剪再压缩）/ `merge`（摘要取自裁剪前 surface，提交后再裁剪保留尾部）/ `merge-full-tail-request`（默认，同 merge，但摘要请求回放全部对话含尾巴，以命中 KV 缓存） |
| thresholdMode                                       | 阈值模式（与 `compactionMode` 正交）：`default`（默认，原三线取最小、summaryCap 截断摘要预算、保留「一步满输出不越 W−margin」保证、默认溢出重试 1）/ `utilization`（方案 B：`T = min(W−Q−margin, floor(0.92W))`、摘要 `maxTokens` 按剩余空间不截断、回放降级门槛 4096、`K` 用 `floor(0.25T)` 封顶、默认溢出重试 3；**放弃「一步满输出不越界」保证**）。非法值或非字符串在启动时报配置错误 |
| thresholdRatio                                      | 仅 `default` 模式使用的比例上限线参数，默认 `0.7`，取值 `(0, 1]`；`utilization` 模式不使用（若传值仍须为 `(0, 1]` 数值），32K/128K/256K/1M 在默认 c/4 预留下的实际值见上方对照表 |
| retainRatio                                         | 保留尾巴比例，默认 `0.16`。两种模式都**只要求在 `(0, 1]` 内**，不再要求 `< thresholdRatio`（与 `thresholdRatio` 已解耦），尾部统一由 `floor(0.25T)` 封顶。**越小越省时间、越丢细节**，建议 0.10~0.16 |
| summaryReserveTokens                                | **已弃用（Deprecated）**：仅为兼容旧配置保留键名与非负整数格式校验——旧配置显式写了该键不会导致启动失败，但其**数值会被完全忽略**（`summaryCap` 现固定按 `max(8192, floor(0.1W))` 推导），显式配置时引擎启动会打一次弃用警告。建议从配置中删除该键 |
| summarizationProvider / summarizationModel          | 成对配置的云端摘要目标  |
| compactionRetries                                   | 单次压力触发后「压完仍高于阈值」的再压缩次数，默认 `1`，两种 `thresholdMode` 相同 |
| maxOverflowRetries                                  | 溢出恢复最大重试次数（非负整数）：未显式配置时，`default` 模式默认 **`1`**、`utilization` 模式默认 **`3`**；显式传值优先于模式默认值 |
| auto                                                | 自动压缩开关       |
