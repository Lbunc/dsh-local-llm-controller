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

> **兼容性说明**：本插件适配 DSH 0.4.0-rc.1（要求 `>=0.4.0-rc.1`，Host 使用 `std:timer` 服务）。

## 特性

- **一键启停本地服务**：在 设置 → 本地模型 页启动或停止 llama-server，状态、错误原因与最近日志同页显示；DSH 重启时插件自动清理子进程。
- **停止同步停生成**：DSH 会话按「停止生成」后，遥测代理立即切断上游连接，llama-server 随 socket 断开中止本次生成（约 1 秒内）并释放槽位，GPU 不再在停止后空转；被取消请求的服务端计时记为不可用（见「日志与报告」）。
- **双槽位模型管理**：槽位 A / B 各绑定一个模型文件夹，自动扫描其中全部 GGUF 生成候选列表；视觉投影器（mmproj）自动识别，视觉模式自动挂载。
- **八组启动参数**：按槽位 × 文本/视觉 × 快速/长上下文划分，参数行自由增删，基础参数预填，每行可标记为开关或取值。
- **一键接入会话**：将选中模型写入 DSH 模型页，会话底部即可选用本地模型对话。
- **本地压缩引擎**（v2.1.4）：以子路径导出形式提供 DSH 内置压缩引擎的本地替代实现，面向 32k\~256k 本地窗口，详见[本地压缩引擎文档](docs/compaction/local-compaction-engine.md)。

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
   | maxTokens     | 上述 -c 值的四分之一（v2.1.2 起由二分之一下调；默认模式压力项按模型条目注册的 maxTokens 全量扣除参与阈值推导，另可选利用率模式 `thresholdMode: 'utilization'`，见[本地压缩引擎文档](docs/compaction/local-compaction-engine.md)） |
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

## 推荐启动参数

> 12G VRAM + 32G RAM

**35B（Qwen4-35B-A3B，engram，MoE，IQ4_NL）**

> 定稿配置与实测数据见 [10-qwen4-35B-A3B-engram.md](docs/measurements/10-qwen4-35B-A3B-engram.md)（G2/G5 档位）。

**文本**

```text
35B · 文本 · 快速    : -ngl 99 -fa on -c 32768 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 7700 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 2048 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
35B · 文本 · 长上下文 : -ngl 99 -fa on -c 262144 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 3800 --moe-cache-cpu-share 0.8 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 4200 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
```

**视觉**

```text
35B · 视觉 · 快速    : -ngl 99 -mmdev none -fa on -c 32768 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 7700 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 2048 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
35B · 视觉 · 长上下文 : -ngl 99 -mmdev none -fa on -c 262144 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 3800 --moe-cache-cpu-share 0.8 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 4200 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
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
| `--ctx-checkpoints N` | checkpoint 只在 user 消息起点或接近 prompt 末尾创建（间距下限 8192）；每份固定约 **71.5 MiB**，且**占主机内存、不占显存**（显存里插槽的 KV cache 检查点大小额度不计入 `--cache-ram`；提示词快照及其对应的检查点大小才计入 `--cache-ram` 额度） | **8** |
| `--cache-ram N` | 214K prompt 的完整状态实测约 3,149 MiB（含投机解码草稿 288 MiB），加 4 份 checkpoint 的条目为 3,435 MiB；装不下时该状态**直接不保存**（不截断、不降级） | 170K 规模 ≥ **3584**；215K 规模 **4096**；223K 上下文搭配 8 检查点建议 **4200** |

> 如果不开启自动审查等多并发请求功能，单 slot 下 `--cache-ram 0` 也能正常使用。

## 日志与报告

- **日志位置**：`~/.dsh/logs/local-llm/`，按 run 命名：`llama-server-<runId>.log`（服务器日志）、`requests-<runId>.jsonl`（结构化请求记录，报告数据源）、`requests-<runId>.txt`（人读单行明细）；单文件超过 **128 MiB** 自动分片为 `.part2`、`.part3`…。
- **生成报告**：报告只含**一个会话**的数据。DSH 设置卡片的「生成报告」按钮生成**最近活跃会话**的报告；命令行：`npm run report -- --requests <requests-*.jsonl> [--session-id <id>] [--out <report.html>]`——`--list-sessions` 列出日志中的会话，`--requests` 可跟多个文件以合并跨 run 的同一会话，`--server-log` 可从服务器日志补解析旧 run。报告中的 ctx 检查点区块依赖服务器日志级别 `-lv 4`。
- **缓存复用验证脚本**：`scripts/verify-cache-reuse.ps1`。
- **示例报告**：[report-20261225-161609-ssession-c2a7.html](docs/report-20261225-161609-ssession-c2a7.html)——一份完整单会话报告的样子：缓存命中率与事件时间轴、逐请求明细、按用途分组的耗时占比、零命中浪费成本 Top 10、诊断字段、prompt 规模分布、prefill / decode 吞吐时序、上下文与检查点随时间增长、ctx 检查点与压缩距离。

## 推荐阅读

- [本地模型调优实测存档（分模型报告）](docs/measurements/README.md)：跨模型共同经验 + 35B / 9B / 27B / Occamy / Inkling-2-Mini / Qwen4-35B-A3B 每模型一份实测报告（编号 00-10），含结论速览、横向能力对比与原始日志留存说明。
- [测试项目共同经验（跨模型通用测量教训）](docs/measurements/00-测试项目共同经验.md)：跨模型通用的测量教训与方法论，共 14 节——采样窗口污染、测量方法论、MoE 专家缓存、KV 量化、投机解码、prompt 缓存与上下文检查点等；适用于所有后续模型文档。
- [llm-experiment-design · DSH 调优 Skill](docs/llm-experiment-design/SKILL.md)：面向新 GGUF 深度调优的 Skill，按「运行时探查 → 必要性驱动扫描 → 四件套测量 → 能力验证」流程输出可复现的最优启动参数（MoE 与 Dense 通用）。

## 本地压缩引擎（v2.1.4）

本插件以子路径导出形式提供压缩引擎 LocalCompactionEngine，继承官方 CompactionEngine 基类，用于替换 DSH 内置压缩引擎。面向 32k\~256k 本地上下文窗口，最初为了解决旧内置引擎的两类问题：触发阈值被固定预留量压低乃至静默停用；压缩后占用仍然偏高，下一轮再次触发压缩形成正反馈。DSH 0.4 的内置引擎已解决这两类问题；本引擎剩下的独特价值在于：`default` 档把路由输出预留扣进压力线，一步满输出结构上不越窗（basic 不扣预留、靠溢出恢复兜底）；摘要全链路失败时仍有确定性截断式检查点兜底，压缩永不硬失败；另有利用率模式（触发点约 92%）与中文细粒度诊断。

完整说明（包名与存在形式、与旧版 DSH 默认压缩的区别、核心机制、阈值模式公式与保证边界、两模式阈值与触发点对照表、与 DSH 自带压缩引擎的对比与取舍、接入方式与全部配置键）见 [docs/compaction/local-compaction-engine.md](docs/compaction/local-compaction-engine.md)。

## 许可

<div align="center">

[MIT](LICENSE)

</div>
