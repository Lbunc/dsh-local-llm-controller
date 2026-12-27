<div align="center">

# dsh-local-llm-controller

<img src="images/wallpaper.jpg" alt="dsh-local-llm-controller" width="100%">

**A DSH plugin: start/stop a local llama.cpp server from the settings page — make your local model the DSH session model**

The control page lives in Settings → Local LLM (left nav, below Agent Presets)

**English** | [简体中文](README.md)

[![npm version](https://img.shields.io/npm/v/dsh-local-llm-controller?color=blue)](https://www.npmjs.com/package/dsh-local-llm-controller)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/Lbunc/dsh-local-llm-controller/blob/main/LICENSE)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-upstream-8B5CF6)](https://github.com/ggml-org/llama.cpp)
[![DSH Version](https://raw.githubusercontent.com/Lbunc/dsh-local-llm-controller/main/images/badge-dsh.svg)](https://www.npmjs.com/package/@deepseek-ai/dsh)
[![Type: DSH Plugin](https://img.shields.io/badge/Type-DSH%20Plugin-8A2BE2.svg)](https://github.com/topics/dsh-plugin)

</div>

***

> **Compatibility note**: This plugin targets DSH 0.4.0-rc.1 (requires `>=0.4.0-rc.1`; the Host uses the `std:timer` service). The local compaction engine has not yet migrated to DSH 0.4's `agent/request-finish` event. Leaving that engine unmounted does not affect the controller or its settings page, but overflow auto-recovery will not run when local compaction is enabled on 0.4.

## Features

- **One-click local server control**: launch or stop llama-server from the Settings → Local LLM page; status, error reason and recent logs show on the same page. DSH reaps plugin child processes on restart.
- **Stop propagates to generation**: pressing "Stop generation" in a DSH session makes the telemetry proxy drop the upstream connection at once; llama-server aborts the in-flight generation on the socket drop (within ~1 s) and frees the slot, so the GPU no longer keeps decoding after a stop. The cancelled request's server-side timings are recorded as unavailable (see "Logs and report").
- **Dual-slot model management**: slots A / B each bind a model folder; all GGUFs inside are auto-scanned into a pickable list. The vision projector (mmproj) is auto-detected and auto-attached in vision mode.
- **Eight launch-parameter groups**: organized by slot × text/vision × fast/long, with freely editable rows and prefilled basics, Each row can be marked as a switch or a value.
- **One-click session hookup**: writes the picked model into the DSH model page (see the entry table in the usage flow), ready to pick at the bottom of any session.
- **Local compaction engine** (v2.1.4): shipped as a subpath export, a local replacement for the DSH built-in compaction engine targeting 32k~256k windows. See "Local compaction engine".

> This plugin only connects DSH ↔ llama.cpp: it ships neither the llama-server binary nor models. Those come from upstream [llama.cpp](https://github.com/ggml-org/llama.cpp) and community quantizations (e.g. Hugging Face).

## Quick start

### Install

Recommended: the DSH built-in plugin manager. Sidebar **Settings → Plugins → Add plugin**, enter any address from the table below, pick the install source, then install and enable. No DSH Web restart is needed afterwards.

Command line (rerunning the same command upgrades; prints Already up to date when current):

```text
dsh plugin --profile web add <address>
```

| Address form | Notes |
| :- | :- |
| dsh-local-llm-controller | Package name — installs the latest release from the npm registry |
| Local folder path | Live link, first choice for development; takes effect after pulling updates and restarting DSH |
| Release tgz package path | Offline install from a published package |
| GitHub repository URL | Installs the latest push; may be unstable |

<p align="center"><img src="images/plugin-manager-add.png" width="420" alt="DSH plugin manager: Add plugin dialog with dsh-local-llm-controller entered"></p>

Common commands:

```text
dsh plugin --profile web outdated                                       # check updates; no output = up to date
dsh plugin --profile web add dsh-local-llm-controller@2.1.4             # install a pinned version
npx @deepseek-ai/dsh plugin --profile web add dsh-local-llm-controller  # equivalent when the dsh CLI is not installed globally
```

> [!NOTE]
> Seeing peer-dependency warnings during install/upgrade is expected: this plugin's peer dependencies are provided by the DSH host, not installed with the package. It does not affect usage.

### Usage flow

1. **Basic connection**: open the config card, fill in the fields below, then save.

   | Field | Notes |
   | :- | :- |
   | llama.cpp directory | Folder containing the llama-server executable; required |
   | Port | Default 55555; written into the provider baseURL by Add to model list |
   | API key | Single source: `apiKey` in `local-llm.config.json`; it is stored under the credential ref `DSH_LOCAL_LLM_API_KEY` and the provider names it via `apiKeyEnv` (no custom Authorization header). Blank = no auth (loopback only), with a protocol placeholder stripped by the proxy |

   <p align="center"><img src="images/setting-plug.png" width="420" alt="Settings → Local LLM (control page)"></p>

2. **Slots**: enter a model folder path for each of slots A / B (containing the model GGUFs; add an mmproj for vision), then click Save config.
3. **Add to model list**: after saving, all model GGUFs in the folder become candidate bubbles (mmproj never appears — it is wired automatically in vision mode). Pick one, save, then click Add to model list. The model name is derived from the file name; rename on the Settings → Models page if needed. Entries re-sync to the active preset group on every start (switch slot/mode or fast/long and restart to update), with these values:

   | Written entry | Value |
   | :- | :- |
   | contextWindow | The slot's fast-group -c value |
   | maxTokens | One quarter of that -c value (reduced from one half in v2.1.2; default mode's pressure term subtracts the full maxTokens registered on the model entry, and an optional utilization mode `thresholdMode: 'utilization'` is also available — see "Local compaction engine") |
   | input | Input modalities of the slot's current mode: `text` for a text slot, `text` + `image` for a vision slot (updated after switching slot/mode and starting) |

   > **Reasoning-effort mapping**: the written model entry carries four `reasoningEfforts` tiers; the default tier is `high`, which passes `xhigh` to the model. Full mapping: `off → none`, `low → low`, `medium → high`, `high → xhigh`. These values target Qwen-family chat templates (Qwen4 accepts only `xhigh/high/low/off`). Other templates may accept different values — edit the entry's actual passed value on the DSH Models page; the ready-time auto-sync only updates contextWindow/maxTokens/input and leaves such manual edits alone, but another「Add to model list」click rewrites the entries wholesale from the plugin config and resets them.

4. **Launch parameters**: eight groups (slot × text/vision × fast/long); the group being edited is shown in the editor title. Each row is a flag/value pair with add and remove controls; basics are prefilled and recommended sets are in "Recommended launch parameters". The following are managed by the plugin — never add them manually:

   | Plugin-managed parameters | Applies to |
   | :- | :- |
   | -m / -a / --port / --host / --api-key | All modes (auth header enabled when a key is set) |
   | --mmproj / --image-min-tokens | Vision mode |

   <p align="center"><img src="images/params.png" width="420" alt="Launch parameter rows (one of 8 groups)"></p>

5. **Launch**: choose slot (A/B), mode (text/vision), preset (fast/long), then click Start.

   <p align="center"><img src="images/setting-model.png" width="420" alt="Settings → Models (after Add to model list)"></p>

6. **Chat**: once the status turns Running, pick the local model at the bottom of a session; Stop releases the port; errors show the reason and recent logs on the card.

   <p align="center"><img src="images/useing.png" width="420" alt="Pick the local model in a session to chat"></p>

### Notes

- Startup times out after 90 s by default; set `startupTimeoutMs` in `local-llm.config.json` to change it. If the server is still writing output at the deadline, the wait is extended up to twice instead of killing it unconditionally.
- After switching the model file in the same slot, the model entry ID changes with the selected file's name: click「Add to model list」again — the plugin rewrites the whole dsh-local provider, so the old entry on Settings → Models is replaced automatically and no manual deletion is needed; sessions still pointing at the old entry must pick the model again.
- The image decoder (STB) of old llama-server builds does not support WebP, while DSH ≥ 0.3 normalizes uploads first and re-encodes alpha-bearing sources to WebP before they reach the provider — forwarded as-is, llama-server answers `400 Failed to load image or audio file`. The plugin's telemetry proxy re-encodes such undecodable payloads (WebP/AVIF, …) to PNG (alpha kept) or JPEG on the last hop, so pasting an image into chat just works. It also raises DSH's image-request budget to 16 MiB / 4096², so regular PNG/JPEG screenshots and large images pass through untouched.
- The vision projector file must contain mmproj in its file name to be auto-detected.
- Renaming a model on Settings → Models changes only its display name, not the model entry ID (derived from the selected file's name); models-page edits do not write back into the plugin config, and the next「Add to model list」click rewrites the entries wholesale from the plugin config, overwriting manual edits.

### Uninstall

1. If a model is running, click Stop on the card first (optional — DSH reaps plugin children on restart). If the default model or a preset is set to a local model, switch it back to a cloud model before uninstalling, or the default model dangles.
2. Use the Uninstall button on the plugin row, or run (bundle registration and the link dependency are purged automatically):

   ```text
   dsh plugin --profile web remove dsh-local-llm-controller
   ```

3. Refresh the page — the card disappears. No DSH restart needed.

The command automatically cleans the profile's bundle registration and dependency declaration. The following are not auto-removed (verified on v2.1.0 / DSH 0.1.7-rc.1):

| Leftover (optional cleanup) | Notes |
| :- | :- |
| ~/.dsh/local-llm.config.json | The card config (llama.cpp directory, port, all eight launch-parameter groups). Keep it if you plan to reinstall |
| llm-pi-ai.providers.dsh-local in the profile patch | The model-page entry written by Add to model list; still usable when running the same port manually, delete if unused |
| The version-exempt line in pnpm-workspace.yaml | Install metadata that remove does not recycle; harmless |

> [!NOTE]
> Upgrading from v2.0.x: the old local-llm section in settings.yaml was renamed into settings.yaml.imported during the one-time DSH 0.1.7 import; nothing reads it anymore, no action needed.

## Recommended launch parameters

> Baseline measured on v1.x. Each line below is one set — paste it into the matching launch-parameter group, or use it to run llama-server manually. Plugin-managed parameters are never added manually (see usage flow step 4).

**35B** (Occamy-1.0, MoE, IQ4_NL)

**text**

```text
35B · text · fast        : -ngl 99 -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 8608 --load-mode none --reasoning-budget 8192 --cache-ram 2048 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
35B · text · long        : -ngl 99 -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 7600 --load-mode none --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 131072 --metrics --slots
```

**vision**

```text
35B · vision · fast      : -ngl 99 -mmdev none -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 8608 --load-mode none --reasoning-budget 8192 --cache-ram 2048 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
35B · vision · long      : -ngl 99 -mmdev none -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -cmoe --moe-cache-mib 7600 --load-mode none --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.6 --top-k 20 --top-p 0.95 --min-p 0.0 --repeat-penalty 1 --presence-penalty 0 -c 131072 --metrics --slots
```

**9B** (Qwen3.5-9B, Dense, Q4_K_M)

**text**

```text
9B · text · fast         : -ngl 99 -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
9B · text · long         : -ngl 99 -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 65536 --metrics --slots
```

**vision**

```text
9B · vision · fast       : -ngl 99 -mmdev none -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 32768 --metrics --slots
9B · vision · long       : -ngl 99 -mmdev none -fa auto -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning-budget 8192 --cache-ram 4096 --ctx-checkpoints 8 --temp 0.8 --top-k 40 --top-p 0.95 --min-p 0.05 --repeat-penalty 1 --presence-penalty 0 -c 65536 --metrics --slots
```

Full measurements, model-selection conclusions, and the experiment methodology are in "Further reading".

### Context-reuse parameters (--ctx-checkpoints / --cache-ram)

`--ctx-checkpoints` decides how much a request that rewrites the prefix can still reuse; `--cache-ram` decides whether a previous prompt state survives a task switch. Neither affects plain append-only requests.

| Parameter | Measured facts | Recommendation |
| :- | :- | :- |
| `--ctx-checkpoints N` | Checkpoints are created only at user-message starts or near the prompt end (minimum spacing 8192). Each one is a **fixed** ~71.5 MiB, stored in **host RAM, not VRAM** (charged against the same `--cache-ram` budget as the prompt state). | **8**. N=4 covers only the last 17.6K tokens of a 214K prompt, so a tail rewrite hits 0; N=8 covers ~74K. |
| `--cache-ram N` | A full 214K-prompt state measured ~3,149 MiB (including a 288 MiB speculative draft); that entry plus 4 checkpoints is 3,435 MiB. If it does not fit, the state is simply **not saved** (no truncation, no degradation). | ≥ **3584** at 170K; **4096** at 215K. |

> When VRAM is tight, cut `-c` (a 256K q8_0 KV cache is ~3.4 GiB), not the checkpoint count.

## Logs and report

- **Location**: `~/.dsh/logs/local-llm/`, named per run as `llama-server-<runId>.log` / `requests-<runId>.jsonl` / `requests-<runId>.txt` (human-readable, one line per request); a single file is split into `.part2`, `.part3`, … at **128 MiB**.
- **Retention**: startup cleanup keeps a per-family run count — `serverLogKeep` defaults to **5**, `requestLogKeep` to **10**; non-integers, 0 and negative values fall back to the default. `serverLogMaxBytes` / `requestLogMaxBytes` are deprecated and no longer drive rotation (splitting is fixed at 128 MiB).
- **Log level**: the plugin injects no verbose flag. `-v` is a **bare switch** (it takes no value); to pick a level use `-lv N` (`-lv 4` already shows checkpoint lines; DEBUG lines such as `do_checkpoint` need `-lv 5`).
- **Context-checkpoint telemetry**: `-lv 4` checkpoint lines are parsed live into `ctx-config` / `ctx-event` / `ctx-check` / `ctx-state` records inside `requests-<runId>.jsonl` (no extra file; inherits the existing rotation and retention; without `-lv 4` the artifacts are byte-for-byte unchanged). The report adds a "ctx checkpoints and compaction distance" section and a "mean distance from the compaction prompt to the nearest ctx checkpoint" card; compaction requests join ctx-checks by time window (token-count match first, then closest to request start), and with `-np > 1` the join is approximate and the report says so. Old runs can be back-parsed from the server log with `--server-log`. The report also adds a "context and checkpoint growth over time" section with a "checkpoint positions / checkpoint count" toggle: the positions view (default) plots each KV-cache checkpoint as a scatter dot on the same token scale as the context prompt tokens, so coverage is directly comparable (hover for position / nTokens / % of context / memory); the count view is the dual-axis chart (left axis: context prompt tokens; right axis: checkpoint count — a server-level state scoped to the session's time window, starting from what was already in place); the former "ctx checkpoints and compaction distance" section becomes section 9.
- **Human-readable detail (txt) checkpoints**: each request line in `requests-<runId>.txt` ends with the KV-cache checkpoint count and all positions at that moment (`checkpoints=N [positions…]`); compaction requests additionally show the checkpoint they read and its distance to the prompt (`read checkpoint=X, Y tokens from prompt`, computed against the checkpoint set present before the request so a checkpoint the request itself creates is never counted). Without `-lv 4`, or when there are no checkpoints, this shows `checkpoints=—`. Request↔ctx correlation is an approximate time + token-count match and is unreliable under `-np > 1` concurrency.
- **Cancelled-request timings**: when a request is cancelled (DSH stop, provider idle timeout, or a client disconnect — indistinguishable on the wire and handled alike), the proxy drops the upstream connection immediately and llama-server aborts that generation on the drop; the request's `server-perf` is recorded as `available: false` (reason `client_cancelled` or `idle_timeout`) instead of being held open to collect timings.
- **Report (single session)**: the report shows **one session** — every card, chart and table is computed from that session's requests only. The settings-card **Generate report** button always reports the **most recently active** session; the CLI selects with `--session-id <id>` (also defaulting to the most recent when omitted), and `--list-sessions` lists the session ids / request counts / time ranges found in the log. Requests without a session marker are ignored; a log without any tagged request is an error (pre-tagging logs). `--requests` accepts several files (`--requests a.jsonl b.jsonl`) to merge one session across runs; report files carry a short session-id suffix. Other options: `npm run report -- --requests <requests-*.jsonl> [--session <session.v4.jsonl.zstd>] [--server-log <llama-server-*.log>] [--out <report.html>]`; `--server-log` automatically concatenates `.part2/.part3` shards of the same run, and `n_ctx_slot` comes from its **first** occurrence so verbose repeats cannot overwrite it.
- **Single-session scope**: the ctx-event / ctx-state lists are server-level records (not per client session) and show the whole log batch; the ctx join table and the gap card count only the selected session's compaction requests. The per-request table no longer has a session filter (the report itself is single-session); purpose / status / reason / time-range / zero-hit-only filters remain.
- **Cache verification script**: `scripts/verify-cache-reuse.ps1` (PowerShell 5.1+), parameters `-BaseUrl`, `-ApiKey`, `-LogPath`, `-PromptTokens` (default 30000), `-Messages` (default 0 = one large message; `-Messages 20` exercises checkpoint hits across many message boundaries, an even count is bumped to the next odd one so the last message stays `user`).

## Further reading

- [Tuning report archive (per-model reports)](docs/measurements/README.md): a cross-model lessons digest plus one report per model — 35B / 9B / 27B / Occamy (numbered 00-08) — with a conclusions digest, cross-model capability comparison, and raw-log locations.
- [Occamy-1.0 tuning & deployment archive (`-ncmoe`)](docs/measurements/07-occamy-ncmoe.md): includes vision-preset measurements; the same-vram three-tier comparison of the `-cmoe` expert-cache configuration versus the `-ncmoe` static-offload configuration is in [08-occamy-cmoe.md](docs/measurements/08-occamy-cmoe.md).
- [llm-experiment-design · DSH tuning skill](docs/llm-experiment-design/SKILL.md): a skill for deep-tuning a new GGUF, scheduling scripts and interpreting results through the pipeline of runtime probing → necessity-gated scans → four-signal measurements → capability verification, delivering a reproducible set of optimal launch parameters (MoE and dense both supported).

## Local compaction engine (v2.1.4)

The plugin ships a compaction engine, LocalCompactionEngine, as a subpath export. It extends the official CompactionEngine base class and replaces the DSH built-in compaction engine. Targeting 32k~256k local context windows, it fixes two failure modes of the built-in engine: the trigger threshold being crushed (or silently disabled) by a fixed reservation, and a feedback loop in which the post-compaction usage re-triggers compaction on the next turn.

### Package name and form

| Item | Notes |
| :- | :- |
| Engine entry | Subpath export dsh-local-llm-controller/compaction |
| Exported class | LocalCompactionEngine, extending CompactionEngine from @deepseek-ai/dsh-compaction |
| Replaces | @deepseek-ai/dsh-compaction-basic (the DSH built-in compaction engine) |
| Runtime registration | The engine registers as ctx.compaction; the manual /compact command stays compatible |
| Host dependencies | @deepseek-ai/dsh-* declared as >=0.4.0-rc.1, provided by the DSH host — future DSH upgrades require no version edits |

### Differences from the DSH default

| Aspect | DSH default (dsh-compaction-basic) | This engine |
| :- | :- | :- |
| Trigger threshold | min(0.8W, W − maxTokens − 65536) — a fixed-constant reservation | Chosen by `thresholdMode` (orthogonal to `compactionMode`): default `default` is the original three-way minimum `min(0.7W, W − maxTokens − margin, W − summary-cap − margin)`; optional `utilization` mode (below) |
| Small-window behavior | Formula goes negative at 32768 (auto-compaction silently disabled); at 131072 the threshold drops to 37.5%, firing far too early | In default `default` mode, thresholds are 70% at 32k/128k/256k and preserve the "one full-output step never crosses W−margin" guarantee; `utilization` raises trigger points to 76.25%+ and gives up that guarantee (see per-mode tables below) |
| Re-triggering | Summary plus retained tail can exceed the threshold again next turn | The capped-tail construction keeps the post-compaction usage well below the threshold, eliminating the feedback loop |
| Summarization call | Fixed 65,536-token budget | Three-tier fallback (below), output budget derived from remaining space |
| Tool-result pruning | Optional | Decided by `compactionMode`: `legacy` prunes before compaction, `merge`/`merge-full-tail-request` prune after the summary is committed |
| Intended window | Million-token cloud models | 32k~256k local windows |

### Core mechanisms

The two threshold modes (`thresholdMode`) and three pruning modes (`compactionMode`) are orthogonal. Range selection, tool-pairing balance, commit checks, the local/cloud/truncation fallback ladder and truncation fallback are shared by both threshold modes; only the pure threshold and budget items in the table below differ:

| Mechanism | `default` (default) | `utilization` (utilization mode, plan B) |
| :- | :- | :- |
| Trigger threshold T | `min(ratio line, pressure line, summary line)` (formulas below) | `min(W − Q − margin, floor(0.92W))` |
| "One full-output step never overflows" guarantee | **Kept**: below the pressure line a full `reserved` output stays under `W − margin` | **Given up**: neither `reserved` nor `summaryCap` is pre-subtracted; trigger lines can rise above `0.75W` (the hard-window full-output ceiling when `maxTokens = c/4`), leaving overflow risk to overflow recovery |
| Summary maxTokens budget | `min(summaryCap, W − actual replay − margin)`, with `summaryCap = max(8192, floor(0.1W))`; when budget is `null` (remaining space `< 4096`) no model call is made and it falls back | `W − actual replay − margin` (**not capped by summaryCap**); if the budget is below the **4096** hard floor, the model call is skipped and falls back |
| Replay-degradation floor (full-tail replay modes only; checked once when choosing replay, never used alone to skip the model) | Switch full-tail to shadowed-only when either `budget === null` (remaining space `W − R_full − margin < 4096`) or `budget < max(2048, floor(summaryCap/2))`, where `budget = min(summaryCap, W − R_full − margin)` and is non-null only when remaining space ≥4096 | Judge degradation on the full replay first: switch to shadowed-only when `W − R_full − margin < 4096` (i.e. `budget === null` or `budget < 4096`); then apply the 4096 check to the selected replay: recompute budget on the chosen input and skip the local model only if it is still `< 4096` (`budget === null`) |
| Retained tail K (formula now unified across both modes) | `min(floor(retainRatio × (W − reserved)), floor(0.25T))` (`summaryUpper` return field is kept for compatibility only and always equals `summaryCap`; internal math no longer uses it) | `min(floor(retainRatio × (W − reserved)), floor(0.25T))` (`retainRatio` defaults to 0.16) |
| Default `maxOverflowRetries` | **1** (explicit config wins) | **3** (explicit config wins) |
| Parameter scope | `thresholdRatio` and `retainRatio` apply, each only needs `(0, 1]` (**no longer requires `retainRatio < thresholdRatio`**); `summaryReserveTokens` is deprecated and ignored | `thresholdRatio` and `summaryReserveTokens` do **not** participate in threshold, summary budget, tail or replay-floor math; `retainRatio` only needs to lie in `(0, 1]` (also capped by `floor(0.25T)`) |

**The local-model skip floor is identical in both modes**: skipping the local model does not look at the replay-degradation floor above, but at `budget === null` from `W − R_chosen − margin < 4096` recomputed by `summarize` on the **finally selected replay input** — only that (or an undeclared model window) skips the local model and enters the cloud / truncation fallback ladder. If shadowed-only replay lands in `[4096, F)` (`F` is the replay-degradation floor above, possible only in `default` mode), the local model is still called normally.

Mechanisms shared identically by both modes:

- **Summary fallback ladder**: local summarization on the routed model (in default `merge-full-tail-request`, reuses KV prefix cache with auto-retry — 2 attempts total by default) → optional cloud summarization target → deterministic truncation-checkpoint fallback (model-free, so a failing summary model cannot stall compaction).
- **Pre-pruning**: `legacy` prunes old tool results before compaction (skipping LLM summarization if that alone drops usage below threshold); `merge`/`merge-full-tail-request` prune the retained tail after the summary is committed.
- **Summary replay span**: `legacy`/`merge` replay only the shadowed region (no retained tail); `merge-full-tail-request` replays the full conversation (including the tail) to hit the KV cache, falling back to shadowed-only replay when the summary budget drops below the mode's replay floor above, and returns to full-tail once the budget recovers.
> **Compatibility note**: The behavior below describes the legacy `agent/request-error` path. DSH 0.4 removed that event and the local compaction engine has not migrated yet, so overflow recovery described in this section will not trigger when local compaction is enabled on 0.4.

- **Overflow recovery**: on `CONTEXT_WINDOW_EXCEEDED` in `agent/request-error`, compacts and retries the model request. The overflow branch runs **before** the cooldown check (**cooldown never blocks overflow recovery**), and `{ kind: 'retry' }` continues inside the host `step()` loop **without re-running `agent/pre-step`** pressure checks. It is not an unconditional guarantee: an unclosed `compaction/start` lock, missing open turn, concurrent surface change, `range === null` (pure checkpoints or fully paired-away range) or the "checkpoint must be smaller than shadowed range" check failing can all abort recovery; once a retried request still overflows and `maxOverflowRetries` is exhausted, the original error is rethrown and the current turn ends (the session does not deadlock, but the turn fails). Silent `max_tokens` clamping (`max-tokens` finish) by the provider does not trigger this path either.
- **Runtime logs**: all lines carry the `[local-compaction]` prefix; both `压力检查` and `pre-step 压力触发` print `阈值模式=<mode> 绑定=<binding>` (tied minimums joined with `+`: `比例线` / `压力线` / `摘要线` in default mode, `摘要预算目标线` / `92%比例帽线` in utilization mode), so the binding line can be verified directly.

#### Threshold mode formulas and guarantee boundary

**`thresholdMode: 'default'` (default — original three-way minimum and full-output guarantee kept; `summaryCap` curve and `tailCap` unified by simplification rules)**

```text
margin    = clamp(floor(0.05 × W), 1024, 8192)
summaryCap = max(8192, floor(0.1 × W))
ratio     = floor(thresholdRatio × W)                       // default thresholdRatio = 0.7
pressure  = W − reserved − margin                           // reserved = header maxTokens (fallback model defaultMaxTokens), registered by plugin as c/4
summary   = W − summaryCap − margin
T         = min(ratio, pressure, summary)
K (tail)  = min(floor(retainRatio × (W − reserved)), floor(0.25 × T))
```

Constructive guarantee kept: a non-cooled normal step that does not trigger pressure compaction satisfies `S < T ≤ W − reserved − margin`, so even a full `maxTokens` output stays below `W − margin`. When `T` falls below `ratio`, a single squeeze warning is logged; `T ≤ 0` raises a config error and disables automatic pressure compaction. Under default c/4 reserve and default ratio, both T and K at 32K/128K/256K/1M are identical to before simplification (differences occur only for tiny windows `W ≤ 5385` where old `tailCap` clamped to 0, or in the `32K < W < 102400` summary-cap transition band).

**`thresholdMode: 'utilization'` (plan B, manual opt-in)**

```text
Q             = clamp(floor(W / 16), 6144, 16384)           // target net summary budget for placing T only; never caps maxTokens
summaryTarget = W − Q − margin
cap92         = floor(0.92 × W)
T             = min(summaryTarget, cap92)
```

> **Guarantee boundary (read before enabling)**: utilization mode gives up the "one full-output step never overflows" constructive guarantee. With the plugin's `reserved = maxTokens = c/4`, the mathematical boundary where a full `c/4` output still never crosses hard window `W` is `0.75W` (`W − reserved`). The `default` pressure line sits below it with extra `margin`; `utilization` pushes `T` above `0.75W`. Consequently a step let through at `S < T` can overflow the hard window if its output exceeds the remaining `W − S` space — handled by the `context-overflow` recovery above (up to 3 recovery retries by default), and by turn failure if recovery fails.

#### Threshold and trigger-point comparison tables

Inputs below use the real defaults: plugin-registered `reserved = maxTokens = floor(W/4)` (`c/4`), default `margin`, `retainRatio = 0.16`, `thresholdRatio = 0.7`, and the fixed formula `summaryCap = max(8192, floor(0.1W))` (deprecated `summaryReserveTokens` has no effect on values).

**`thresholdMode: 'default'` (default)**

| Window W | margin | summaryCap | Ratio line | Pressure line | Summary line | Actual trigger T (binding, % of W) | Retained tail K |
|---|---:|---:|---:|---:|---:|---|---:|
| 32K (32768) | 1638 | 8192 | 22937 | 22938 | 22938 | **22937 (ratio, 70.00%)** | 3932 |
| 128K (131072) | 6553 | 13107 | 91750 | 91751 | 111412 | **91750 (ratio, 70.00%)** | 15728 |
| 256K (262144) | 8192 | 26214 | 183500 | 188416 | 227738 | **183500 (ratio, 70.00%)** | 31457 |
| 1M (1048576) | 8192 | 104857 | 734003 | 778240 | 935527 | **734003 (ratio, 70.00%)** | 125829 |

In default mode the ratio line binds at all four sizes (at 32K and 128K the pressure and summary lines are only 1 token higher), and a full c/4 normal output below `T` never crosses `W − margin`.

**`thresholdMode: 'utilization'` (plan B)**

| Window W | Q | Summary target L_q | 92% cap line | Actual trigger T (binding, % of W) | Retained tail K | Nominal summary budget at crossing¹ |
|---|---:|---:|---:|---|---:|---:|
| 32K (32768) | 6144 | 24986 | 30146 | **24986 (summary target line, 76.25%)** | 3932 | 5632 |
| 128K (131072) | 8192 | 116327 | 120586 | **116327 (summary target line, 88.75%)** | 15728 | 7680 |
| 256K (262144) | 16384 | 237568 | 241172 | **237568 (summary target line, 90.63%)** | 31457 | 15872 |
| 1M (1048576) | 16384 | 1024000 | 964689 | **964689 (92% cap line, 92.00%)** | 125829 | 75183 |

¹ Nominal budget assumes `B_ref = W − (T + 512) − margin` (replay overhead `H_allow = 512`), and **all four nominal values are above the 4096 hard floor**. It is not a fixed cap: the runtime `maxTokens` is always `W − actual replay estimate − margin`. Overshoot `S − T` at the crossing step consumes summary budget token for token: after the 512-token instruction allowance, 32K tolerates about **1536 tokens** of extra overshoot before dropping below 4096 (128K about **3584**, 256K about **11776**, 1M far more). If full-tail budget falls below 4096, replay switches to shadowed-only (freeing the retained tail K into output budget) and recomputes; only when shadowed-only budget is also `< 4096` does it fall back to cloud / truncation.

### Adoption: create a custom agent mode

The engine cannot automatically replace the compaction group built into the shipped presets: the official patch mechanism cannot address the plugin list inside a preset. To use it, create a custom agent mode (preset) in DSH and declare a compaction group in its plugin list:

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

> The isolate field must be kept: the engine reads the tool-result pruner through ctx.get, so both must share the same isolate realm.

Presets can be declared in a user-level patch file (registered into the profile as a link dependency and listed under dsh.profile.bundles) or created with the web settings editor. Fallback and disable: point the compaction child row's name back to @deepseek-ai/dsh-compaction-basic to restore the official engine; restart DSH to take effect (bundle patch files do not hot-reload).

> **Where the config goes**: keys such as `compactionMode` and `thresholdMode` belong in the preset **plugin item's `config`** (the `local-compaction` object in the preset's `index.js`), not on a `cordis.patch.yml` plugin row — the patch mechanism only loads bundles and cannot address a plugin list inside a preset. Leave `thresholdMode` unset for the unchanged default, or set it manually to opt into plan B utilization mode:

```js
{ "id": "local-compaction", "name": "dsh-local-llm-controller/compaction",
  "config": { "compactionMode": "merge", "thresholdMode": "utilization" } }
```

> Restart DSH after editing. Verify in pressure logs: lines show `模式=<mode> 阈值模式=<thresholdMode> 绑定=<binding>` (`阈值模式` is `default` unless manually set to `utilization`; `legacy` prints `先修剪工具结果`, the other two print `不裁剪`), and `merge`/`merge-full-tail-request` additionally log `<mode>: 摘要已提交，随后裁剪保留尾部` after the commit.

Optional engine-row configuration:

| Key | Notes |
| :- | :- |
| compactionMode | Compaction/pruning ordering (controls pruning timing and replay policy only): `legacy` (historical, prune then compact) / `merge` (summary built from the pre-prune surface, retained tail pruned after the commit) / `merge-full-tail-request` (default — same as merge, but the summary request replays the full conversation including the tail to hit the KV cache) |
| thresholdMode | Threshold mode (orthogonal to `compactionMode`): `default` (default — original three-way minimum, summaryCap cap on summary budget, keeps "one full-output step never crosses W−margin", default overflow retries 1) / `utilization` (plan B — `T = min(W−Q−margin, floor(0.92W))`, uncapped remaining-space summary `maxTokens`, 4096 replay floor, tail capped by `floor(0.25T)`, default overflow retries 3; **gives up the "one full-output step never overflows" guarantee**). Unknown or non-string values fail config validation at startup |
| thresholdRatio | Ratio cap parameter used only in `default` mode; default `0.7`, range `(0, 1]`. Not used by `utilization` (if supplied must still be a number in `(0, 1]`). Actual defaults for 32K/128K/256K/1M under c/4 reserve are in the tables above |
| retainRatio | Retained-tail ratio, default `0.16`. In **both modes only needs `(0, 1]`** — the `< thresholdRatio` cross-check is removed (decoupled from `thresholdRatio`) — and the tail is capped by `floor(0.25T)`. **Smaller is faster but drops more detail**; 0.10~0.16 recommended |
| summaryReserveTokens | **Deprecated**: key name and non-negative integer validation are kept for backward compatibility — existing configs that explicitly set it still start without failing, but the value is **completely ignored** (`summaryCap` is now fixed by `max(8192, floor(0.1W))`) and setting it explicitly logs one deprecation warning at engine construction. Remove the key from your config |
| summarizationProvider / summarizationModel | Cloud summarization target, configured as a pair |
| compactionRetries | Extra compactions when surface remains above threshold after a pass; default `1` in both `thresholdMode` values |
| maxOverflowRetries | Maximum overflow-recovery retries (non-negative integer): when omitted, defaults to **`1`** in `default` mode and **`3`** in `utilization` mode; an explicit value always overrides the mode default |
| auto | Auto-compaction switch |

## License

<div align="center">

[MIT](LICENSE)

</div>
