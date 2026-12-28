# 09 — Inkling-2-Mini（IQ3_S）本地推理特性速览

> **环境**：RTX 4070 SUPER 12GB（12,281 MiB）· i5-13600KF（14 物理核，上游 auto `-t 14`）· llama.cpp **b12858** · 32 GB RAM
> **测量口径**：`llama-server` 实测（L2）+ 四件套；KL 为 L3。decode 随草稿接受率波动（同配置 ±10% 量级），**选型看区间，不看单点**
> 完整数据见全文存档 `inkling2/inkling2-mini-总结.md` 与源报告 `inkling2/reports/`；本文只保留结论与定稿配置。

---

## 1. 模型速览

| 项 | 值 |
|---|---|
| 参数 / 量化 | 26.07 B / IQ3_S（3.5 bpw，带 imatrix），文件 10.63 GiB |
| 架构 | `block_count 24`、`loop 6/18/3` → **48 个有效层**；128 专家 top-8（FFN 1152）；24Q/8KV GQA；**8 层全注意力 + 40 层滑窗（1024）** |
| 原生上下文 | 1,048,576（本机实测可用至 256K） |
| KV 边际成本 | 由 8 层全注意力决定：f16 32 KiB/token、q8_0 17 KiB/token、**q4_0 8.5 KiB/token**；40 层滑窗只占固定约 130 MiB |
| 草稿头 | dspark（368 M，arch `dflash`），`--spec-type draft-dspark`，**n-max 2 最优** |
| 视觉投影器 | inkling2v（318 M），`-mmdev none` 置于 CPU，0 专用显存 |
| 思考模式 | **effort 刻度（0.0–0.99）**，默认 0.9；`--reasoning-effort` 同时接受名字与数字（none→0、low→0.2、medium→0.7、high→0.9、xhigh→0.99） |
| 硬依赖 | 关闭 `-fa` 时直接加载失败（已实测） |

---

## 2. 定稿推荐配置

> 三条前提：**`-cmoe` 已弃用，使用 `-ncmoe`**（根因见 §3.2）；**`-ncmoe` 下不加 `--moe-cache-mib`**（负收益）；KV 用 **q4_0**（KL 7.0e-4、题库无差异，见 §4）。

### 2.1 上下文档位（全部实测，dspark n-max 2 常开）

| 上下文 | `-ncmoe` | ub | prefill | decode | 灌满耗时 | VRAM |
|---|---|---|---|---|---|---|
| 32 K | **2** | 512 | 1641–1682 | **86–97** | 20 s | 11.9 GB |
| 64 K | 2 | 512 | 1611–1666 | 53–64 | 40 s | 11.9 GB |
| 96 K | 6 | 512 | 1383–1434 | 73–89 | 70 s | 11.9 GB |
| 128 K | **8** | 512 | 1190–1201 | **60.7** | 1.8 min | 11.9 GB |
| 192 K | 10 | 512 | 1061–1070 | 26–32 | 3.1 min | 11.9 GB |
| 256 K | **12** | **256** | 632–640 | 27–29 | **6.9 min** | 11.9 GB |

`-ncmoe` 随上下文增加（KV 容纳代价：370 → 2374 MiB）；ub 在 192K 后降至 256（compute buffer 随 ncmoe 增大：405 → 4018 MiB）。

### 2.2 32K 日常命令（首选）

```
F:\llama-b12858-bin-win-cuda-13.5-x64\llama-server.exe -m "F:\llama-b12858-bin-win-cuda-13.5-x64\Inkling-2-Mini\Inkling-2-Mini-GSQ-RCO-IQ3_S.gguf" -a inkling2 --host 127.0.0.1 --port 55555 -ngl 99 -ncmoe 2 -c 32768 -fa on -b 2048 -ub 512 -lm none -ctk q4_0 -ctv q4_0 -np 1 --metrics --slots --jinja --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 --reasoning-budget 16384 -md "F:\llama-b12858-bin-win-cuda-13.5-x64\Inkling-2-Mini\dspark-Inkling-2-Mini-BF16.gguf" --spec-type draft-dspark --spec-draft-n-max 2 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 -mm "F:\llama-b12858-bin-win-cuda-13.5-x64\Inkling-2-Mini\mmproj-Inkling-2-Mini-BF16.gguf" -mmdev none
```

实测：prefill **1641–1682 t/s**、decode **86–97 t/s**、接受率 0.74–0.87、VRAM 11,892 MiB、灌满 32K 约 **20 s**。

**256K 极限**：只改 4 个数 —— `-c 262144`、`-ncmoe 12`、`-ub 256`、`--reasoning-budget 131072`。实测 decode 27–29、灌满 6.9 min（`-cmoe` 同档为 33 min）。

### 2.3 关键参数依据

| 参数 | 取值 | 依据 |
|---|---|---|
| `-ncmoe` | 2–12（随 ctx 增） | 全 GPU 在 32K 只有 76 t/s 且无 KV 余量；2 是 32K 实测峰值；256K 至少 12 才可容纳 |
| `-lm none` | 固定 | 存在 CPU 张量覆盖时 mmap 不被上游推荐；ncmoe 同样受益 |
| `-ctk/-ctv q4_0` | 4 bit | 256K 的 KV 仅 q4_0 可容纳；质量侧 KL 7.0e-4、题库无差异 |
| `--spec-draft-n-max` | **2** | 1 偏少；4 以上开始降速（n-max 6 时 26.8） |
| `--moe-cache-mib` | **不加** | ncmoe 下加缓存为负收益（见 §3.4） |
| `-fa on` | 固定 | 关闭时加载失败 |
| `-t` | auto（14） | `-t 20` 差异在噪声内 |
| effort | 0.9（默认） | 见 §3.6 |

### 2.4 启动后 30 秒自检

1. `/props` 中 `n_ctx` 等于 `-c`；
2. 日志中 `n_cpu_moe = N` 符合预期；
3. 短请求的 `predicted_per_second` 落在档位区间（32K ≥85、256K 27 上下）；
4. 若低于 30：检查是否误加了 `--moe-cache-mib` 或 `-cmoe`。

---

## 3. 本地推理特性

### 3.1 总体画像

- 各档 VRAM 均约 **11.9 GB**（近满载属正常）；prefill 极快（32K 1641–1682 t/s、256K 632–640 t/s），瓶颈在 decode；
- decode 与草稿接受率强相关：同一配置接受率 0.65→0.94 可使 t/s 相差 30% → 同一档两次读数存在波动；
- dspark 投机收益只在 `-ncmoe` 下显现：32K **+45%**（关 60.8 → 开 88.3）、128K **+20%**（50.5 → 60.7）；`-cmoe` 路径下 decode 受 CPU 专家 bound，投机只能摊薄 GPU 侧验证（256K 才有 +22%）。

### 3.2 `-cmoe` 已弃用：根因

本模型每 token 活跃专家字节 **1,338 MB**，为 occamy（566 MB）的 **2.35×**（单专家 7.96 M 参数，循环结构使 24 块执行成 48 次）——文件小 46%，每 token 读取量反而大 2.35 倍。且 `-cmoe` 在本模型上实为「逐层搬入 GPU」而非 CPU 计算：compute buffer 恒占 **5,372 MiB**（`--no-op-offload` 使其降至 395 MiB，但 decode 仅 19.8 t/s），scratch 同时挤占缓存预算。同上下文实测：32K **33.6（-cmoe）vs 86–97（-ncmoe）**。完整修正过程见全文存档 §3。

### 3.3 投机解码（dspark）要点

- **n-max 2 最优**（32K：n1 34.5 / n2 36.1 / n3 33.6 / n6 26.8，`-cmoe` 口径测得，定稿沿用 n-max 2）；
- 草稿 KV 保持 **q8_0**（q4_0 降至 27.7，prefill 也降）；
- 草稿置于 CPU 可省 1.2 GB、慢约 5%（可选取舍）。

### 3.4 负杠杆（无效或有害）

| 操作 | 后果 |
|---|---|
| `-cmoe`（任何缓存档） | decode 20–35 t/s，比 `-ncmoe` 慢 2.6–4 倍 |
| ncmoe 下加 `--moe-cache-mib` | 32K 70–83 → 56–68；128K 60.7 → 34–37（挤占已饱和的显存余量） |
| `-lm mmap` | prefill 419 vs 645（`-lm none`） |
| `-fa` 关闭 | 直接加载失败 |

### 3.5 视觉（投影器置于 CPU）

- 编码约 **10 ms/image-token**（CPU）：512² ≈ 200 token / 3.8 s；1024² ≈ 707 token / 7.7 s；1600² ≈ 1,631 token / 18.3 s；
- `--image-max-tokens 1024`：1600² 编码 16.5 → 9.4 s（−43%），答对率不变；
- 4.3 MB 照片约 4,042 token / 约 60 s（CPU 编码器主导，已确认为可接受取舍）；
- `-mmdev none` 不占用专用显存。

### 3.6 思考档（effort）不是线性参数

- 刻度 0.0–0.99；思考长度**不随 effort 单调**（0.7 最长，0.9/0.99 反而收敛）；6 档全部答对；
- **0.9 是稳妥默认**；不要按「越大越慢/越好」理解。

### 3.7 本机测量口径（避坑）

- **prefill 必须 `cache_prompt=false` + 每轮不同前缀**，否则第 2 次起 `prompt_n` 仅计增量，会读到 28 t/s 一类假值；
- Windows GPU Shared 计数器本机不可信（ded 8.9 GB 时报 10+ GB）→ 用 breakdown 算术 + `nvidia-smi` ded；
- breakdown 不含 draft，需另加约 840 MiB（703 权重 + 134 KV@32K）；
- 能力题 `max_tokens 5,120` 截断的记「未产出」，不进分母、不判 0。

---

## 4. 边界与未验证项

- **上下文边界**：原生 1M；本机实测可用至 **256K**（decode 27–29、灌满 6.9 min）。q4_0 KV（8.5 KiB/token）是 256K 容纳前提，质量已验证安全：Mean KL 7.0e-4（控制组 2.7e-5）、PPL +0.14%、Δp RMS 0.083%；
- **能力评测**：10q 基础题库 q4_0 **8/8**、q8_0 **9/9** 有效题全对（Q8/Q9 截断）；区分度门 n=1 测不出差异，结论只能写「q4_0 在本题库上无可见损伤」，不能据此对 KV 档排名；
- **未验证**：128K 以上分段 prefill 拐点（仅测至约 10K 深度，无衰减）；Q8/Q9 用 12,288 预算重跑；256K 全量灌入实测墙钟；`-t 20` 干净复核。

---

## 5. 存档指引

- **全文存档**：`inkling2/inkling2-mini-总结.md`（完整数据、`-cmoe` 修正过程、17 点原始矩阵、复现脚本索引）
- **源报告**：`inkling2/reports/2026-11-30-inkling2-phase1-model-and-plan.md`、`2026-11-30-inkling2-final-tuning.md`；原始数据 `inkling2/data/`、日志 `inkling2/logs/`、脚本 `inkling2/scripts/`
- **共同经验**：[00-测试项目共同经验.md](00-测试项目共同经验.md)
- **相关模型**：[07-occamy-1.0.md](07-occamy-1.0.md)、[08-occamy-cmoe.md](08-occamy-cmoe.md)、[10-qwen4-35B-A3B-engram.md](10-qwen4-35B-A3B-engram.md)