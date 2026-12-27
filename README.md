<div align="center">

# dsh-local-llm-controller

<img src="images/wallpaper.jpg" alt="dsh-local-llm-controller" width="100%">

**DSH 插件：在设置页一键启停本地 llama.cpp 服务，使本地大模型成为 DSH 会话模型**

配置页面位于 设置 → 本地模型（左侧导航「Agent 预设」下方）

[English](README.en.md) | **简体中文**

[![npm version](https://img.shields.io/npm/v/dsh-local-llm-controller?color=blue)](https://www.npmjs.com/package/dsh-local-llm-controller)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/Lbunc/dsh-local-llm-controller/blob/main/LICENSE)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-upstream-8B5CF6)](https://github.com/ggml-org/llama.cpp)
[![DSH Version](https://raw.githubusercontent.com/Lbunc/dsh-local-llm-controller/main/images/badge-dsh.svg)](https://www.npmjs.com/package/@deepseek-ai/dsh)
[![Type: DSH Plugin](https://img.shields.io/badge/Type-DSH%20Plugin-8A2BE2.svg)](https://github.com/topics/dsh-plugin)

</div>

***

> **兼容性说明**：本插件适配 DSH 0.4.0-rc.1（要求 `>=0.4.0-rc.1`，Host 使用 `std:timer` 服务）。本地压缩引擎尚未迁移到 DSH 0.4 的 `agent/request-finish` 事件；不挂载该引擎时不影响控制器和设置页，但在 0.4 上启用本地压缩后，上下文溢出的自动恢复不会生效。

## 特性

- **一键启停本地服务**：在 设置 → 本地模型 页启动或停止 llama-server，状态、错误原因与最近日志同页显示；DSH 重启时插件自动清理子进程。
- **停止同步停生成**：DSH 会话按「停止生成」后，遥测代理立即切断上游连接，llama-server 随 socket 断开中止本次生成（约 1 秒内）并释放槽位，GPU 不再在停止后空转；被取消请求的服务端计时记为不可用（见「日志与报告」）。
- **双槽位模型管理**：槽位 A / B 各绑定一个模型文件夹，自动扫描其中全部 GGUF 生成候选列表；视觉投影器（mmproj）自动识别，视觉模式自动挂载。
- **八组启动参数**：按槽位 × 文本/视觉 × 快速/长上下文划分，参数行自由增删，基础参数预填，每行可标记为开关或取值。
- **一键接入会话**：将选中模型写入 DSH 模型页，会话底部即可选用本地模型对话。
- **本地压缩引擎**（v2.1.4）：以子路径导出形式提供 DSH 内置压缩引擎的本地替代实现，面向 32k\~256k 本地窗口，详见「本地压缩引擎」。

> 本插件仅承担 DSH 与 llama.cpp 之间的连接与控制：不包含 llama-server 本体，也不负责模型下载。二者分别来自上游 [llama.cpp](https://github.com/ggml-org/llama.cpp) 与社区量化发布（如 Hugging Face）。

## 快速开始

### 安装

推荐通过 DSH 内置插件管理器安装：侧边栏 设置 → 插件 → 添加插件，输入下表任意一种地址，选择安装源后安装并启用。安装完成后无需重启 DSH Web。

也可使用命令行安装（重复执行同一命令即为升级；已是最新版本时提示 Already up to date）：

```text
dsh plugin --profile web add <地址>
```

| 地址形式                     | 说明                            |
| :----------------------- | :---------------------------- |
| dsh-local-llm-controller | 包名，从 npm registry 安装最新发布版     |
| 本地文件夹路径                  | link 活链，开发调试首选，拉取更新后重启 DSH 生效 |
| releases tgz 包路径         | 离线安装发布包                       |
| GitHub 仓库地址              | 安装远程最新推送，可能不稳定                |

<p align="center"><img src="images/plugin-manager-add.png" width="420" alt="DSH 插件管理器：添加插件对话框，输入 dsh-local-llm-controller"></p>

常用命令：

```text
dsh plugin --profile web outdated                                       # 检查更新，无输出即已是最新
dsh plugin --profile web add dsh-local-llm-controller@2.1.4             # 安装指定版本
npx @deepseek-ai/dsh plugin --profile web add dsh-local-llm-controller  # 未全局安装 dsh CLI 时的等价调用
```

> \[!NOTE]
> 安装或升级时出现 peer 依赖警告属正常现象：本插件的 peer 依赖由 DSH 宿主提供，不随包安装，不影响使用。

### 使用流程

1. **配置槽位**：槽位 A / B 各填写一个模型文件夹路径（含模型 GGUF；视觉场景还需包含 mmproj 文件），点击保存配置。
2. **写入模型列表**：保存后文件夹内全部模型 GGUF 显示为候选气泡（mmproj 不出现在列表中，视觉模式自动挂载）。选择一个模型，保存配置，点击「添加到模型列表」。模型名由文件名自动派生，如需修改名称请前往 设置 → 模型 页操作。写入条目每次启动就绪后按当前预设组自动同步（切换槽位/模式、快速/长上下文并重新启动即更新），取值如下：
   | 写入条目          | 取值                                                  |
   | :------------ | :-------------------------------------------------- |
   | contextWindow | 槽位快速参数组的 -c 值                                       |
   | maxTokens     | 上述 -c 值的四分之一（v2.1.2 起由二分之一下调；默认模式压力项按模型条目注册的 maxTokens 全量扣除参与阈值推导，另可选利用率模式 `thresholdMode: 'utilization'`，见「本地压缩引擎」） |
   | input         | 槽位当前模式的输入类型：文本档只有 `text`，视觉档为 `text` + `image`（切换槽位/模式并启动后更新） |

   > **思考档位映射**：写入模型条目时会附带四档 `reasoningEfforts`，默认档为 `high`，即向模型传 `xhigh`。完整映射为 `off → none`、`low → low`、`medium → high`、`high → xhigh`。这套取值面向 Qwen 系 chat 模板（Qwen4 只认 `xhigh/high/low/off`）；其他模型模板可接受的值可能不同，可在 设置 → 模型 页直接修改该模型条目的实际传入值；就绪时的自动同步只更新上下文大小、最大输出与输入类型，不会覆盖这类手工修改，但再次点击「添加到模型列表」会按插件配置整体重写条目，手工修改将被重置。

### 注意事项

- API 密钥只有 `local-llm.config.json` 的 `apiKey` 一个来源：添加到模型列表时写入 DSH 凭据服务的同一个引用（`apiKeyEnv: DSH_LOCAL_LLM_API_KEY`），provider 不再自带 `headers.authorization`，Authorization 头由 DSH 生成。
- 启动超时默认 90 秒，可在 `local-llm.config.json` 用 `startupTimeoutMs` 调整；超时后若服务端仍在持续输出，会最多自动延长两次，不会无条件杀进程。
- 同一槽位更换模型文件后，模型条目 ID 随所选文件名变化：重新点击「添加到模型列表」即可——插件会整体重写 dsh-local 提供方，设置 → 模型 页的旧条目随之自动替换，无需手动删除；仍指向旧条目的会话需重新选择模型。
- 旧版 llama-server 的图片解码器（STB）不支持 WebP，而 DSH 0.3 起会先把上传图片规范化，带 Alpha 通道的源图会被重编码成 WebP 后再发给 provider，导致原样转发时 llama-server 返回 `400 Failed to load image or audio file`。插件的遥测代理会在最后一跳把这类不可解码的图片（WebP/AVIF 等）自动转码为 PNG（保留透明）或 JPEG 后再转发，聊天里直接贴图即可；同时在 provider 上把 DSH 的图片请求预算提升到 16 MiB / 4096²，常规 PNG/JPEG 截图与大图原样直达。
- 视觉投影器文件须在文件名中包含 mmproj 方可被自动识别，默认卸载到GPU，需要卸载到CPU添加 -mmdev none 。
- 设置 → 模型 页的改名仅修改显示名，不改变模型条目 ID（ID 由所选文件名派生）；模型页的修改不回写插件配置，下次点击「添加到模型列表」时条目按插件配置整体重写，手工修改会被覆盖。

### 卸载

1. 模型运行中先在卡片点击「停止」（可选，DSH 重启时插件自动清理子进程）；若默认模型或某预设已设为本地模型，先改回云端模型再卸载，避免默认模型悬空。
2. 通过插件管理器的卸载按钮，或执行以下命令（bundle 注册与 link 依赖自动移除）：
   ```text
   dsh plugin --profile web remove dsh-local-llm-controller
   ```
3. 刷新页面，卡片消失，无需重启 DSH。

卸载命令会自动清理 profile 的 bundle 注册与依赖声明，以下内容不会被自动删除（v2.1.0 / DSH 0.1.7-rc.1 实测）：

| 残留项（可选清理）                                  | 说明                                   |
| :----------------------------------------- | :----------------------------------- |
| \~/.dsh/local-llm.config.json              | 卡片配置（llama.cpp 目录、端口与八组启动参数）。计划重装则保留 |
| profile 补丁中的 llm-pi-ai.providers.dsh-local | 「添加到模型列表」写入的模型页条目；手动运行同端口服务时仍可用，不用则删 |
| pnpm-workspace.yaml 的版本豁免行                 | 卸载不回收的安装元数据，无害                       |

> \[!NOTE]
> 从 v2.0.x 升级：旧版 settings.yaml 中的 local-llm 配置段已随 DSH 0.1.7 的一次性导入更名为 settings.yaml.imported，无程序读取，无需处理。

## 推荐启动参数

> 12G VRAM + 32G RAM

**35B（Occamy-1.0，MoE，IQ4_NL）**

**文本**

```text
35B · 文本 · 快速    : -ngl 99 -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 8608 --load-mode none --reasoning-budget 8192 --cache-ram 2048 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
35B · 文本 · 长上下文 : -ngl 99 -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 7600 --load-mode none --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 131072 --metrics --slots
```

**视觉**

```text
35B · 视觉 · 快速    : -ngl 99 -mmdev none -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 8608 --load-mode none --reasoning-budget 8192 --cache-ram 2048 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
35B · 视觉 · 长上下文 : -ngl 99 -mmdev none -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 7600 --load-mode none --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 131072 --metrics --slots
```

**9B（Qwen3.5-9B，Dense，Q4_K_M）**

**文本**

```text
9B · 文本 · 快速    : -ngl 99 -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
9B · 文本 · 长上下文 : -ngl 99 -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 65536 --metrics --slots
```

**视觉**

```text
9B · 视觉 · 快速    : -ngl 99 -mmdev none -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
9B · 视觉 · 长上下文 : -ngl 99 -mmdev none -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 65536 --metrics --slots
```

更完整的实测数据、选型结论与实验方法见「推荐阅读」。

### 上下文复用参数（--ctx-checkpoints / --cache-ram）

`--ctx-checkpoints` 决定「改写过前缀的请求还能命中多少」，`--cache-ram` 决定「换任务后旧 prompt 状态还能不能复用」；两者都不影响纯追加请求的命中。

| 参数 | 实测事实 | 建议 |
| :--- | :--- | :--- |
| `--ctx-checkpoints N` | checkpoint 只在 user 消息起点或接近 prompt 末尾创建（间距下限 8192）；每份固定约 **71.5 MiB**，且**占主机内存、不占显存**（随 prompt 状态一起计入 `--cache-ram` 额度） | **8**。N=4 在 214K prompt 上只覆盖最后 17.6K token，尾部改写直接 0 命中；N=8 覆盖约 74K |
| `--cache-ram N` | 214K prompt 的完整状态实测约 3,149 MiB（含投机解码草稿 288 MiB），加 4 份 checkpoint 的条目为 3,435 MiB；装不下时该状态**直接不保存**（不截断、不降级） | 170K 规模 ≥ **3584**；215K 规模 **4096** |

> 显存吃紧时该降的是 `-c`（256K 的 q8_0 KV 约 3.4 GiB），不是 checkpoint 数量。

## 日志与报告

- **日志位置**：`~/.dsh/logs/local-llm/`，按 run 命名 `llama-server-<runId>.log` / `requests-<runId>.jsonl` / `requests-<runId>.txt`（人读单行明细）；单文件超过 **128 MiB** 自动分片为 `.part2`、`.part3`…
- **保留策略**：启动清理按 run 计数保留，`serverLogKeep` 默认 **5**、`requestLogKeep` 默认 **10**；非整数、0、负数一律回退到默认值。`serverLogMaxBytes` / `requestLogMaxBytes` 已废弃，不再参与轮转（分片固定 128 MiB）。
- **日志级别**：插件不注入任何 verbose 参数。`-v` 是**纯开关**（不跟数值），要指定级别请写 `-lv N`（`-lv 4` 已含 checkpoint 行，`do_checkpoint` 这类 DBG 行需 `-lv 5`）。
- **ctx 检查点遥测**：仅 `-lv 4` 才输出的 checkpoint 行会实时解析为 `requests-<runId>.jsonl` 中的 `ctx-config` / `ctx-event` / `ctx-check` / `ctx-state` 四种记录（不另开文件，随现有轮转与保留清理；未开启 `-lv 4` 时遥测产物与旧版一致）。报告新增「ctx 检查点与压缩距离」区块与「压缩离最近 ctx 平均距离」卡片；压缩请求按时间窗关联 ctx-check（优先 token 数一致，其次取最接近请求开始），`-np > 1` 多任务交错时 join 退化为近似匹配，报告中会注明。旧 run 可用 `--server-log` 由服务器日志补解析。报告另增「上下文与检查点随时间增长」区块，带「检查点位置 / 检查点个数」切换开关：位置视图（默认）把每个 KV 缓存检查点画成散点，与上下文 prompt tokens 用同一 token 刻度，便于直接对比覆盖范围，悬停可看位置 / nTokens / 占上下文% / 内存；个数视图为双纵轴曲线（左轴上下文 prompt tokens、右轴检查点数量）。检查点为服务器级状态，按会话时间窗截取、起点为会话前存量；原「ctx 检查点与压缩距离」区块顺延为第 9 节。
- **人读明细（txt）检查点**：`requests-<runId>.txt` 每条请求行末尾附该时刻 KV 缓存的检查点数量与全部位置（`检查点=N [位置…]`）；压缩请求额外标出它读取的检查点及与 prompt 的距离（`读取检查点=X（距 prompt Y tokens）`，按请求开始前的检查点集合计算，避免把本次新建的检查点算进去）。未开启 `-lv 4` 或无检查点时显示 `检查点=—`。请求与 ctx 记录的关联是时间 + token 数的近似匹配，`-np > 1` 并发时不可靠。
- **取消请求的计时**：请求被取消（DSH「停止生成」、provider 空闲超时或客户端断开——三者在网络上无法区分，行为一致）时，代理立即切断上游连接，llama-server 随断开中止该请求的生成；该请求的 `server-perf` 记为 `available: false`（reason 为 `client_cancelled` 或 `idle_timeout`），不再为收集计时陪跑整条流。
- **生成报告（单会话）**：报告只展示**一个会话**的数据，所有卡片/图表/表格均由该会话的请求计算。设置卡片的「生成报告」按钮固定生成**最近活跃会话**的报告；CLI 用 `--session-id <id>` 指定会话（省略时同样默认最近会话），`--list-sessions` 列出日志中的会话 ID、请求数与时间范围。未标记会话的请求一律忽略；日志中没有任何带会话标记的请求时明确报错（旧版日志）。`--requests` 可跟多个文件（`--requests a.jsonl b.jsonl`）以合并跨 run 的同一会话；报告文件名带会话短 ID 后缀。其余参数：`npm run report -- --requests <requests-*.jsonl> [--session <session.v4.jsonl.zstd>] [--server-log <llama-server-*.log>] [--out <report.html>]`；`--server-log` 会自动把同一 run 的 `.part2/.part3` 按序拼接；`n_ctx_slot` 取**首次出现**，verbose 重复打印不会覆盖。
- **单会话口径**：ctx-event / ctx-state 清单是服务器级记录（不区分客户端会话），报告中列出的是本批日志全量；「ctx 检查点与压缩距离」的 join 表与距离卡片只统计所选会话的压缩请求。逐请求明细表不再有「会话」筛选（报告本身就是单会话），用途/状态/原因/时间范围/只看 0 命中筛选保留。
- **缓存验证脚本**：`scripts/verify-cache-reuse.ps1`（PowerShell 5.1+），参数 `-BaseUrl`、`-ApiKey`、`-LogPath`、`-PromptTokens`（默认 30000）、`-Messages`（默认 0 = 单条大消息；`-Messages 20` 验证多消息边界下的 checkpoint 命中，偶数自动 +1 保证末条为 user）。

## 推荐阅读

- [本地模型调优实测存档（分模型报告）](docs/measurements/README.md)：跨模型共同经验 + 35B / 9B / 27B / Occamy 每模型一份实测报告（编号 00-08），含结论速览、横向能力对比与原始日志留存说明。
- [Occamy-1.0 调优与部署存档（`-ncmoe` 方案）](docs/measurements/07-occamy-ncmoe.md)：含视觉预设实测；`-cmoe` 方案与 `-ncmoe` 方案的同显存三档对照见 [08-occamy-cmoe.md](docs/measurements/08-occamy-cmoe.md)。
- [llm-experiment-design · DSH 调优 Skill](docs/llm-experiment-design/SKILL.md)：面向新 GGUF 深度调优的 Skill，按「运行时探查 → 必要性驱动扫描 → 四件套测量 → 能力验证」流程输出可复现的最优启动参数（MoE 与 Dense 通用）。

## 本地压缩引擎（v2.1.4）

本插件以子路径导出形式提供压缩引擎 LocalCompactionEngine，继承官方 CompactionEngine 基类，用于替换 DSH 内置压缩引擎。面向 32k\~256k 本地上下文窗口，解决内置引擎的两类问题：触发阈值被固定预留量压低乃至静默停用；压缩后占用仍然偏高，下一轮再次触发压缩形成正反馈。

### 包名与存在形式

| 项     | 说明                                                                      |
| :---- | :---------------------------------------------------------------------- |
| 引擎入口  | 子路径导出 dsh-local-llm-controller/compaction                               |
| 导出类   | LocalCompactionEngine，继承 @deepseek-ai/dsh-compaction 的 CompactionEngine |
| 替换对象  | @deepseek-ai/dsh-compaction-basic（DSH 内置压缩引擎）                           |
| 运行时注册 | 引擎注册为 ctx.compaction，手动 /compact 命令自动兼容                                 |
| 宿主依赖  | @deepseek-ai/dsh-\* 以 >=0.4.0-rc.1 声明，由 DSH 宿主提供，DSH 升级无需修改版本号          |

### 与 DSH 默认压缩的区别

| 维度     | DSH 默认（dsh-compaction-basic）                     | 本引擎                                       |
| :----- | :----------------------------------------------- | :---------------------------------------- |
| 触发阈值   | min(0.8W, W − maxTokens − 65536)，预留量为固定常数        | 由 `thresholdMode` 选择（与 `compactionMode` 正交）：默认 `default` 为原三线取最小 `min(0.7W, W − maxTokens − margin, W − 摘要上限 − margin)`；可选 `utilization` 利用率模式（见下） |
| 小窗口表现  | 32768 窗口公式为负，自动压缩静默停用；131072 窗口阈值降至 37.5%，频繁提前压缩 | 默认 `default` 模式下 32768/131072/262144 窗口阈值均为 70%，且保留「一步满输出不越 W−margin」保证；`utilization` 模式把触发点提高到 76.25% 起并放弃该保证（数值见下方分模式表格） |
| 二次触发   | 摘要与保留尾部之和可能高于阈值，下一轮再次压缩                          | 尾部封顶构造保证压缩后占用远低于阈值，从构造上消除正反馈              |
| 摘要调用   | 固定 65536 token 预算                                | 三级降级（见下），输出预算按剩余空间动态推导                    |
| 工具结果修剪 | 可选 | 由 `compactionMode` 决定：`legacy` 压缩前修剪、`merge`/`merge-full-tail-request` 摘要提交后修剪 |
| 适用场景   | 百万级云端窗口                                          | 32k\~256k 本地窗口                            |

### 核心机制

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
> **兼容性注意**：下面描述的是旧版 DSH 的 `agent/request-error` 路径；DSH 0.4 已移除该事件，本地压缩引擎尚未迁移，因此在 0.4 上启用本地压缩后，本节所述的溢出恢复不会触发。

- **溢出恢复**：请求报 `CONTEXT_WINDOW_EXCEEDED` 时进入 `agent/request-error` 恢复，压缩并重发模型请求。溢出分支排在冷却判断之前（**冷却不会拦截溢出恢复**），返回 `{ kind: 'retry' }` 后在宿主 `step()` 内直接重发，**不会重跑 `agent/pre-step` 压力检查**。但它不是无条件兜底：存在未闭合 `compaction/start` 锁、无开启回合、并发导致 surface 变化、`range === null`（纯检查点/区间收缩为空）或「检查点不小于阴影区」校验失败时会放弃本次恢复；若重发再次报窗口溢出，达到 `maxOverflowRetries` 后交回原错误并结束当前 turn（会话不锁死，但当轮失败）。若 provider 静默截断 `max_tokens`（`max-tokens` 结束）而非报溢出错误，也不会进入该恢复路径。
- **运行日志**：全程携带 `[local-compaction]` 前缀；`压力检查` 与 `pre-step 压力触发` 均打印 `阈值模式=<mode> 绑定=<线名>`（同值并列最小用 `+` 连接，如 `比例线`、`压力线`、`摘要线`；利用率模式为 `摘要预算目标线`、`92%比例帽线`），可直接核对当前是哪条线绑定。

#### 阈值模式公式与保证边界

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

#### 两模式阈值与触发点对照表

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

### 接入方式：创建自定义 agent 模式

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

## 许可

<div align="center">

[MIT](LICENSE)

</div>
