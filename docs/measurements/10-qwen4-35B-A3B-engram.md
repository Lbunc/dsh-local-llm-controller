# 10 — Qwen4-35B-A3B（engram · IQ4_NL）本地推理特性速览

> **环境**：RTX 4070 SUPER 12GB（12,282 MiB）· i5-13600KF（14 物理核）· llama.cpp **b13417**（定稿构建，da7482f88；评估报告见 `../b13417-eval/`）· 32 GB DDR5
> **测量口径**：`llama-server` 实测 + 启动账本；decode 默认 greedy 同 token 流；生产采样（temp 1.0 + top-k 20 截断）仅比 greedy 低 2–3%。**跨会话绝对值不可比**（漂移可达 30%），只有同会话配对差值可信
> **速度值口径**：§2 速度值为 b13417 深填口径（/v1/chat/completions + `reasoning_effort=off` + greedy，deepfill_256k.txt 234,218 token 预填 + 3×200 token 回复均值；G1/G2 为 16,756 token）；P 由 `max_tokens=1` 预填单独得出
> 完整数据见全文存档 `qwen4/qwen4-35B-A3B-engram-总结.md`、源报告 `qwen4/` 与 `../b13417-eval/`；本文只保留结论与定稿配置。

---

## 1. 模型速览

| 项 | 值 |
|---|---|
| 参数 / 量化 | 35B-A3B MoE / IQ4_NL；主模型 20.01 GiB（911 张量）+ **engram 10.73 GiB**（PLE，20.48 B 参数单张量，SSD 按需读，实测查表 780 µs/token；lazy read + prefetch，不受 `-lm` 模式影响） |
| 架构 | 41 层 = 40 主层（10 组 × 3 Gated DeltaNet + 1 QSA 稀疏注意力）+ blk.40 **MTP**（内置草稿，无需外部 draft 文件）；**KV 只在 11 层**；架构标识 `qwen4exp`，自定义 attention 无 FP8 KV 路径 |
| MTP 头 | blk.40 官方 MTP 头（已原地重灌，逐张量哈希核验仅 30 个草稿块张量变化，主模型 / 词表 / engram 未动）；**草稿深度必须 `--spec-draft-n-max 4`**（n_max 2→4 零显存代价） |
| MoE | 256 专家，8 routed + 1 shared，expert ffn 512；每 token 活跃专家流量 **560.5 MiB**；host 专家池 **17,936 MiB**（`-lm auto` 原地 pin 上限 12,144 MiB ≈ RAM/2 − 4 GiB） |
| 原生上下文 | 1,048,576（本机 1M 不可行：仅 KV 就需 13.6 GiB，见 §4.1） |
| 思考模式 | 模板仅认 **xhigh / high / low / off** 四档（`medium` 直接 400）；server 将 `none` 归一化为 `off` |
| 视觉 | mmproj-BF16（447 M），`-mmdev none` 置于 CPU，显存 +0 |
| 权重包 | 官方重打包 `-00001-of-00002` + `-00002-of-00002`：`-m` 指向 part1 即自动加载 part2，**不需要 `--ple`**；MTP 头替换仅涉及 part1（567 MiB 连续段），part2（engram）硬链接复用，零额外空间 |

---

## 2. 定稿推荐配置（六档，b13417）

> 选档口诀：**32K 一律 G2**；**256K 首选 G5**（auto，D 62.42 两轮合并、P 986.1；G4 单轮 64.39 名义更高但波动大）；必须 q4_0 KV 时 → G3 或 G4；**G6 无 D 优势**（57.87 < G5 62.42），仅作 `-ub 512` 备选。
> 余量纪律：**余量 < 约 400 MiB 必掉速**（实测 300–400 区间）；选档先看余量，再看 P/D。本表六档余量 574–674 MiB，均达标。

### 2.1 六档总览（b13417 深填）

| 档 | `-c` | KV | `-ub` | `--moe-cache-mib` | `--moe-cache-cpu-share` | `-lm` | P（pps） | D（t/s） | 峰值 used（余量） |
|---|---|---|---|---|---|---|---|---|---|
| G1 | 32,768 | q4_0 | 1024 | 7,800 | 0 | auto | 923.4 | 77.69 | 11608（674） |
| **G2（32K 默认）** | 32,768 | q8_0 | 1024 | 7,700 | 0 | auto | 923.3 | 75.18 | 11708（574） |
| G3（256K q4_0） | 262,144 | q4_0 | 1024 | **5,400** | 0.8 | auto | **987.3** | 59.46 | 11664（618） |
| G4 | 262,144 | q4_0 | 512 | **5,600** | 0.8 | auto | 620.4 | 64.39\* | 11672（610） |
| **G5（256K 首选）** | 262,144 | q8_0 | 1024 | **3,800** | 0.8 | auto | 986.1 | **62.42** | 11662（620） |
| G6 | 262,144 | q8_0 | 512 | **4,000** | 0.8 | auto | 619.6 | 57.87 | 11674（608） |

> 口径：b13417、MTP 头（`--spec-draft-n-max 4`）、/v1/chat/completions、`reasoning_effort=off`、greedy（temp 0 / top_k 1 / seed 1234）、`max_tokens=200`。深填：G1/G2 用 `deepfill.txt`（16,756 token），G3–G6 用 `deepfill_256k.txt`（234,218 token）；先 `max_tokens=1` 预填取 P，同次启动 3 次回复取 D。G1/G2 官方配置 `--ctx-checkpoints 0`：fill 后第 1 次回复再次全量 prefill，第 2/3 次命中；G3–G6 三次全部命中。
> \* G4 为单轮深填，第 3 次回复 92.46 t/s（accept 78.1%）明显偏高、抬升均值，注意波动。G5/G6 为两轮合并。
> 32K 两档速度差：G1 D（77.69）略高于 G2（75.18），但单轮且波动大 → 默认仍 **G2（q8_0 KV，质量更保险）**；q4_0 KV 的价值只在 256K（省约 1.9 GiB 显存换更大的专家缓存，G3/G4 缓存 5,400/5,600 大于 q8_0 档的 3,800/4,000）。

### 2.2 固定段（各档共用）

```
-ngl 99 -fa on -b 2048 -np 1 -t 14 -tb 14 -fit off
-lzm on -ot per_layer_token_embd=CPU
-ctkd q8_0 -ctvd q8_0
--spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0
--metrics
```

32K 档追加 `-cram 2048 --ctx-checkpoints 0`；256K 档追加 `--cache-ram 4096 --ctx-checkpoints 8`。

> - 默认已开 `--jinja` 与 `--slots`（实测未显式添加这两参数亦生效；冗余，切勿写 `--no-jinja` / `--no-slots`——Qwen4 的工具调用与推理标签依赖 jinja 模板）；warmup 默认开启，**`--no-warmup` 有害**（首个请求 P −30% / D −20%；基准脚本用它只为对齐测量起点）。
> - `--cache-reuse` / `--context-shift` 被 `qwen4exp` 架构禁用（不可 shift），**不要写**：任何客户端改写前缀的压缩都必然触发全量 prefill。
> - **`--ctx-checkpoints` 是缓存复用的必要参数**（同时占用宿主内存）：server 在用户消息边界创建 context checkpoint（只快照不可回退的 recurrent 状态，每条为常数大小）；当新请求的 prompt 命中已有 kvcache 但不延伸当前上下文（系统提示来回切、标题变更、切回更短 prompt）时，server 回退到 checkpoint 复用 KV——**设为 0 就没有回退点，此类命中无法复用缓存、退化为全量 prefill**。对非增量增长的上下文管理系统（DSH）必不可少，须 > 0。
> - **`-cram` 是 prompt 缓存的宿主内存预算**（缓存存的是序列化 KV 副本，让回到旧上下文时换入而非全量重算）：单槽单会话、上下文只增长（不用自动审阅 / 改标题 / 系统提示切换）时不必开高；单槽有系统提示来回切时，应设为比到达压缩阈值的 kvcache 大小略大——否则单条超出预算被跳过。默认 8192 在 32 GB 机器上是 OOM 坑。
> - `-fit` 在 `-ngl 99` 已设时直接中止拟合。现行各档取值：32K `-cram 2048 --ctx-checkpoints 0`、256K `--cache-ram 4096 --ctx-checkpoints 8`；32K 档定位短会话 / 纯增量场景，ctx-checkpoints 0 即放弃上下文变化时的缓存复用。
> - 推理开关与思考档由客户端（DSH 插件）按请求管理，不写入启动参数；现行预设不含 `--reasoning-budget`，思考长度由客户端 max_tokens 保证。采样参数按预设覆盖，固定段不写死（§2.3 示例为生产采样）。

### 2.3 32K 日常命令（G2）

```powershell
$D='F:\llama-b13417-bin-win-cuda-13.5-x64'
$M='F:\llama.cpp-mod\Qwen4-35B-A3B\Qwen4-35B-A3B-UD-IQ4_NL-00001-of-00002.gguf'   # part2 自动加载；官方 MTP 头在位

& "$D\llama-server.exe" -m $M -a qwen4 --host 127.0.0.1 --port 55555 `
  -ngl 99 -fa on -c 32768 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 `
  -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 7700 -lm auto `
  -lzm on -ot per_layer_token_embd=CPU -cram 2048 --ctx-checkpoints 0 -fit off `
  --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 `
  --metrics `
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
```

实测（b13417、greedy、`reasoning_effort=off`、16,756 token 深填）：P **923.3** / D **75.18** / 峰值 used 11,708 MiB（余量 574）。

256K 档（G6）：只改 `-c 262144`、`-ub 512`、`--moe-cache-mib 4000`，加 `--moe-cache-cpu-share 0.8`，`--cache-ram 2048` → `4096`，`--ctx-checkpoints 0` → `8`；**`-lm` 保持 auto（不再改 dio）**。实测（b13417 深填，两轮合并）P **619.6** / D **57.87** / 峰值 used 11,674 MiB（余量 608）。G5（256K 首选）：`-ub 1024`、`--moe-cache-mib 3800`，其余同 G6；实测 P **986.1** / D **62.42**（两轮合并）/ 峰值 used 11,662 MiB（余量 620）。G3（256K q4_0）：主 KV 改 `-ctk/-ctv q4_0`、`--moe-cache-mib 5400`，`-ub` 保持 1024；G4：同 G3 但 `-ub 512`、`--moe-cache-mib 5600`；256K 公共改动同 G6。

### 2.4 插件行为与溢出判据

DSH 插件（local-llm）自动补 `-m`、`-a`、`--port`；vision 组自动加 `--mmproj` 与 `--image-min-tokens 1024` → 预设里只需写 `-mmdev none`。slot a 预设即定稿族（官方 MTP 头目录 + cmoe/专家缓存 + `--spec-draft-n-max 4`）；部署预设（`local-llm.config.json`）与定稿尚有出入（其 `text:long` 为 `--spec-draft-n-max 3`、`text:fast` 为 `-ub 512`），见 `../b13417-eval/round1-report.md` 备注。

**一条规则：显存峰值必须始终留约 380 MiB 余量**（nvidia-smi `used` 峰值 ≤ 约 11.9 GiB / 12,282）。溢出不会报错，只会静默降级到共享内存、速度降至 1/6。

**溢出判据（定稿族，`-cmoe` + 专家缓存模式）**：

- 此模式下 **`shared` 计数器失效**：pin 住的 host 专家被 WDDM 记成共享显存（读到约 12.3 GiB），那不是溢出；
- 判据一：**Q9 = sharedMax − 12,144**。Q9 ≤ 520 正常；Q9 ≥ 680 速度骤降；两者之间是边界（528 属边界，实测仍正常）；
- 判据二：nvidia-smi `used` 峰值 ≤ 约 11.9 GiB（余量 ≥ 约 380 MiB）。

---

## 3. 本地推理特性

### 3.1 速度画像与测量口径

- 定稿速度（b13417 深填）：decode 32K **77.69**（G1）/ **75.18**（G2）/ 256K **62.42**（G5）/ **59.46**（G3）/ **64.39**（G4，单轮波动大）/ **57.87**（G6）；prefill 32K **923** / 256K ub1024 档 **986~987**（q4_0/q8_0 几乎相同）/ 256K ub512 档 **620**（单位 pps）；
- **深度惩罚**：decode 随上下文线性退化（40K→234K 量级明显）；b13417 下 40K 与 234K 读数波动大，未单独复测深度惩罚；
- 三个造成「报告值」与「日常体感」差距的因素：① **溢出**（最大项：溢出 325 MiB 降 25%、溢至 1.3 GB 降 45%，且不报错）；② **采样**：生产采样（temp 1.0 + top-k 20 截断）只比 greedy 低 2–3%；③ **整机漂移**：同一配置两次跑能差 3–5 t/s（±8%），跨会话绝对值能差 30%，**只有同会话配对差值可信**；
- 瓶颈：专家缓存 + `-lm auto` pin 后 GPU 利用率 72–80%，瓶颈在 GPU 计算侧；
- `-ub 1024` 只带来 prefill 收益（decode 不变）——机制是每块专家的权重载入 / 反量化开销被翻倍 token 摊薄（每块本已覆盖几乎全部 256 个专家）；256K 实测 ub1024 档 P 986~987 vs ub512 档 620（+59%）；`-ub 256` 是陷阱（P 腰斩，上传次数翻倍）。

### 3.2 显存与专家缓存：本机最重要的特性

- host 专家池 17,936 MiB；`-lm auto` 将其**原地 pin** 12,144 MiB（上限 ≈ RAM/2 − 4 GiB，与缓存大小无关）；`-lm dio` 全量私有常驻（不受该闸门约束，代价是加载慢 4 倍、host 常驻 14.6 GB）——**定稿族统一 auto、不用 dio**：扩大缓存后（G5 3,800 / G6 4,000）auto 深填 D 更高（G5 62.42 vs dio 57.65、G6 57.87 vs dio 55.59，两轮合并；40K 交替对比同向：G5 +12% / G6 +6%），且峰值低 14 MiB、P 略低 4~4.5%；
- 缓存覆盖率决定 `--moe-cache-cpu-share`：256K 档（覆盖率 10~23%）用 **0.8**；32K 档（覆盖率 >40%）用 **0**；share 0.9 / 0.95 无收益（−3.6% / −5.6%，与上游文档「专家被 pin 时 CPU share 往往无用」一致）；大缓存 + 低 share 反而倒亏（32K 7600 + share 0.3：−4.4% D）；share 0（图内查表路径，配 dio）在 G3–G6 均慢于 0.8（−4.4~−30.4%），已否决（见 §3.4）；
- **D 随缓存单调上升**（覆盖率饱和前），在 extra_shared 陡升之前见顶，涨到 750–1,000 出现骤降；**P 不随缓存变化**（prefill 批已覆盖全部专家）；
- **缓存最优值必须按目标深度复验**：30% 填充只能判可否容纳，不能选缓存值——最优点随填充深度移动（深填下会出现假最优）；G3 实测 c3200→c5400 D 55.50→59.46（+7.1%），峰值余量 2820→618 MiB 与其他档对齐；
- 256K 档账本固定部分约 9.8 GiB（非专家权重 2,362.7 + KV 3,740 + compute 2,216 + RS 68 + h_nextn 64 + 固定开销约 680），**能留给缓存的只有 2.4–3.0 GiB**（32K 档约 7.5 GiB）——这是 256K 的硬约束；draft/target 共享 compute buffer 省下 1.4~2.4 GiB 峰值显存，缓存可相应加大（本表 G3–G6 缓存上调的来源）；
- 定稿族用 `-cmoe` + 缓存 + KV 档把显存换成缓存容量（q4_0 在 256K 省约 1.9 GiB）；
- KV 档地位：32K 的 KV 类型速度差在噪声内（≤2%）→ 保持 q8_0；256K ub1024 对比 q8_0（G5 62.42，两轮）比 q4_0（G3 59.46，单轮）快约 5%，ub512 对比中 q4_0（G4 64.39）名义更高但为单轮波动 → 优先 q8_0。

### 3.3 决定性收益

| 收益 | 幅度 |
|---|---|
| **MTP 投机解码（blk.40 内置草稿，官方头）** | 官方头重灌带来 32K **+33.2%** / 256K **+27.4%**（同会话配对）；草稿深度必须为 4，**n_max 2→4 零显存代价**（草稿复用目标模型 KV，验证批落在现有 ubatch 缓冲内）；无损（输出哈希逐字节相同）、显存不变 |
| **专家缓存 + `-lm auto`** | 32K **+17.8~24.2%**（vs 无缓存基准，同会话配对）；prefill +10%；代价：12.1 GiB 锁页内存（可用内存约 24 → 12 GiB） |
| **draft/target 共享 compute buffer** | 省 1.4~2.4 GiB 峰值显存 → 专家缓存可加大（G3–G6 缓存上调的来源） |
| **engram SSD 按需读**（`-lm` 任意模式 + `-lzm on -ot per_layer_token_embd=CPU`） | 查表 780 µs/token，无可感知瓶颈；冷启动 engram 读仅约 0.9 s |

### 3.4 负杠杆（无效或有害）

| 操作 | 后果 |
|---|---|
| `--spec-draft-n-max 0` | **服务进程终止** |
| `--spec-draft-p-min 1.0`（「加载但不启用」） | 慢 15%（draft 前向仍每步执行） |
| 显式 `-lm mmap` | 关闭 host 专家 pin（PR #33612；两种模式日志都写 `load_mode = mmap`，无法区分）：cmoe 模式 P −23~30% / D −12% |
| `-lm mlock` | 256K D −2.9%、加载 5.4 倍、shared +2 GB；且无锁定权限（SeLockMemoryPrivilege / SeIncreaseQuotaPrivilege）时静默失败 |
| `-lm none` | engram 失去 mmap 前提（lazy read 要求 mmap），20.1 + 10.7 GB 常驻直接超出 32 GB，不可行 |
| FP8 KV（`f8_e4m3`） | `qwen4exp` 在 context 创建时拒绝（rc=2），不可测 |
| `--no-warmup` | 有害：首个请求 P −30% / D −20% |
| `--cache-reuse` / `--context-shift` | `qwen4exp` 禁用（不可 shift）：写了无效，且客户端改写前缀的压缩必然触发全量 prefill |
| `-ub 256` 腾显存 | prefill 腰斩（上传次数翻倍，只省约 840 MiB）；`-ub 1024` 是收益（P +49~66%） |
| `--moe-cache-cpu-share` > 0.8 | 无收益（0.9 −3.6% / 0.95 −5.6%）；大缓存 + share 0.3 倒亏 |
| 30% 填充选出的缓存值直接用于深填 | 一半不成立（最优点随深度移动，见 §3.2） |
| 图内 MoE cache 查表（`--moe-cache-cpu-share 0` + `-lm dio`，#33963/#34173/#34267） | b13417 实测否决：G3–G6 四档均慢于 share 0.8（−4.4~−30.4%）；叠在加大缓存上也更慢（−7.1~−12.4%）；失去 CPU share 的收益大于图内收益 |
| MTP 头专家层挪 GPU（`-ot` 把 3 个 `blk.40.ffn_{up,down,gate}_exps` 张量 override 到 CUDA0，+528 MiB） | b13417 实测否决：D 两轮合并 −0.4%，噪声内等效，且须把 MoE 缓存 3,800 → 3,272 才拉齐峰值；保持 `-cmoe` 默认（CPU），528 MiB 给 MoE 缓存更划算 |

### 3.5 思考档（effort）与采样

- 模板仅认 `xhigh / high / low / off`；server 将 `none` 归一化为 `off`，`medium` 直接 400；
- 档位有效性（实测思考字符数）：off **0** / low **≈150** / high **≈384** / xhigh **≈429**；high 与 xhigh 差别在噪声内，真正拉开差距的是 low ↔ high；
- DSH 插件的档位映射：`medium→high`、`high→xhigh`（否则 medium 每请求 400、xhigh 不可达）；需重载 DSH 客户端生效；
- 生产采样 `--temp 1.0 --top-k 20 --top-p 0.95 --min-p 0.0`：仅比 greedy 低 2–3%；
- MTP 接受率（n-max 4）：深填 234K 实测 G5 约 **42%** / G6 约 **38%**（两轮均值）、G4 单回复最高 **78.1%**；接受率随内容与口径变化，是 D 水平差异的成因之一。

### 3.6 视觉（投影器置于 CPU）

- `-mmdev none`：显存 +0（11,780 MiB 不变），内存 +2.3 GB 常驻；
- 多模态 prefill 仅约 **50 pps**（远低于文本 prefill）：256² 小图 64 token / 编码 0.8 s；4.3 MP 照片 4,056 token / 编码 7.4 s、预填约 82 s；编码约 1.8 ms/image-token；
- **`max_tokens` < 512 → 思考耗尽预算，返回空 content**（视觉请求至少给 512–1024，或关思考）；
- `--image-min-tokens 1024`（插件自动加）：OCR / 定位 / 密集文本需要，代价是小图也放大到 1024 token（prefill 约 12.8 s/图）；256K 档最多容纳约 200 张此类图。
- b13417 复核（40K + 5 轮会话，`../b13417-eval/supp-tests-report.md`）：视觉头确在 CPU（CPU compute buffer 248.10 MiB、CUDA0 model buffer 2362.70 MiB 不变）；当前消息带图的那轮 P 大降（176.1 → 75.7 pps，图像 token +2,042/图，wall 4.7 → 约 32 s）但 D 不降（+4.3%）；**历史里有图的后续轮 D 降 9.0~19.5%**（MTP 接受率同步下降），5 轮均值 71.20 → 64.94（−8.8%）；多图 / 视频仍未测。

### 3.7 TTFT 构成

- engram 冷读仅约 **0.9 s**（lazy read + prefetch，不受 `-lm` 模式影响）——量级只够解释 1 s，解释不了更长的 TTFT；
- TTFT 主体 = 全量 prefill：DSH 每轮把系统提示 + 工具 schema + 历史整段发来；定稿族 32K prefill 923 pps（b13417 深填）直接决定 TTFT；
- 前缀命中缓存时只处理新增 token（约 230 ms）；但 `--cache-reuse` 被架构禁用 → **非前缀匹配的片段无法捡回，任何改写前缀的压缩都必然触发全量 prefill**；
- 溢出会大幅压缩 prefill（实测约 5×）→ 最糟 TTFT 与溢出同时出现；
- 改善三件事：① 不溢出（最大项）；② `--cache-ram` 给足（32K 档 2048 / 256K 档 4096）；③ 减少每轮固定 prompt。

---

## 4. 边界与未验证项

### 4.1 上下文边界

- 32K / 256K 已定稿（六档）；**256K 是批量完成档，不是日常档**（灌满 234,218 token）；
- 128K 档不在六档定稿内（定稿口径未测）；
- 溢出边界：账本一旦超出容量，速度降至 1/6 且不报错（@234K 实测仅 6.8 t/s）——**溢出边界是整机最脆弱、最易被忽略的一条**；定稿族以 Q9 / used 峰值为判据（§2.4）；
- **1M 不可行**（仅 KV 13.6 GiB）。

### 4.2 能力评测

- **KV q4_0 vs q8_0**（10 题能力库 + 117K 针测）：9/9 有效题全对、逐题答案相同；117K 针测输出逐字节相同（q4_0 快 14.4%）；区分度门 1.00 / 1.00 → **判「不可排名」**，只能写「该题库上无可见损伤」（功效低：9 题有效，仅能排除明显损伤）；q8_0 留作回退档；
- **无损验证**：MTP 头、n_max 2→4、cmoe/缓存族等配置变更的输出哈希均与对应基准逐字节相同（同构建内对比）；
- **采样档质量对照：仍未做**；q4_0 KV 建议对长文回忆类任务（256K 检索场景）单独验证。

### 4.3 未验证项

`--moe-cache-cpu-share` 高于 0.8 的取值是否仍成立（0.8 vs 0 已验证：share 0 更慢，候选 B 否决；0.9 / 0.95 未逐项重扫）；`-lm none` 小上下文探针；32K 档缓存是否还能再挤（b13417 G2 余量 574 MiB）；长跑稳定性（pin 12 GiB 锁页内存数小时后的系统内存压力）；128K 档定稿（现口径未测）；G5/G6 排序与 auto/dio 深填优势幅度（方向一致、幅度不确定，需更多轮交错复核）；线程（`-t 20`）；engram 换档（Q5_1 / Q8_0）；视觉批量多图与视频；`ngram-*` 运行时草稿；256K 深度代价的机制分离（QSA indexer 单独成本未完全分离）。

---

## 5. 存档指引

- **最新定稿（b13417）**：`../b13417-eval/00-qwen4-b13417-final-result.md`（六档终值：cache G1 7800 / G2 7700 / G3 5400 / G4 5600 / G5 3800 / G6 4000，统一 `-lm auto`）；详细报告同目录：`round1-report.md`（40K 快筛）、`candA-cache-scan-report.md`、`candA-confirm-report.md`、`candB-report.md`（图内查表否决）、`borrow-addendum.md`、`deepfill-report.md`、`deepfill-v2-report.md`、`deepfill-auto-report.md`（G5/G6 改 auto）、`supp-tests-report.md`、`supp-lm-compare-report.md`
- **全文存档**：`qwen4/qwen4-35B-A3B-engram-总结.md`（调优阶段完整数据、实验矩阵、修正记录、复现脚本与备份索引）
- **源报告**：`qwen4/`（调优阶段源报告，`00-params-plan.md` – `15-config-candidates.md` 共 16 份，`qwen4/README.md` 为文档与脚本索引）；b13417 评估报告在 `../b13417-eval/`
- **原始数据**：`qwen4/data/`（含 `build_ab_13132.jsonl` 等）；日志 `qwen4/logs/`（含 `bab_*.log*`）；脚本 `qwen4/scripts/`；b13417 原始数据 `../b13417-eval/results.jsonl`、日志 `../b13417-eval/logs/`、脚本 `../b13417-eval/*.ps1`
- **共同经验**：[00-测试项目共同经验.md](00-测试项目共同经验.md)
- **相关模型**：[07-occamy-1.0.md](07-occamy-1.0.md)、[08-occamy-cmoe.md](08-occamy-cmoe.md)、[09-inkling2-mini.md](09-inkling2-mini.md)
