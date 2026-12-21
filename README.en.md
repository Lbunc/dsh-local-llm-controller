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

> **Compatibility note**: DSH 0.1.7-rc.1 introduced massive internal changes. Plugin v2.1.0 and later target this architecture (RC branch only; other branches are not guaranteed to work).

## Features

- **One-click local server control**: launch or stop llama-server from the Settings → Local LLM page; status, error reason and recent logs show on the same page. DSH reaps plugin child processes on restart.
- **Stop propagates to generation**: pressing "Stop generation" in a DSH session makes the telemetry proxy drop the upstream connection at once; llama-server aborts the in-flight generation on the socket drop (within ~1 s) and frees the slot, so the GPU no longer keeps decoding after a stop. The cancelled request's server-side timings are recorded as unavailable (see "Logs and report").
- **Dual-slot model management**: slots A / B each bind a model folder; all GGUFs inside are auto-scanned into a pickable list. The vision projector (mmproj) is auto-detected and auto-attached in vision mode.
- **Eight launch-parameter groups**: organized by slot × text/vision × fast/long, with freely editable rows and prefilled basics, Each row can be marked as a switch or a value.
- **One-click session hookup**: writes the picked model into the DSH model page (see the entry table in the usage flow), ready to pick at the bottom of any session.
- **Local compaction engine** (v2.1.2): shipped as a subpath export, a local replacement for the DSH built-in compaction engine targeting 32k~256k windows. See "Local compaction engine".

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
   | maxTokens | One quarter of that -c value (reduced from one half in v2.1.2; the compaction threshold's pressure term caps the reservation used in the derivation at 10% of the window, so an oversized reservation no longer crushes the threshold — see "Local compaction engine") |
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

## Local compaction engine (v2.1.2)

The plugin ships a compaction engine, LocalCompactionEngine, as a subpath export. It extends the official CompactionEngine base class and replaces the DSH built-in compaction engine. Targeting 32k~256k local context windows, it fixes two failure modes of the built-in engine: the trigger threshold being crushed (or silently disabled) by a fixed reservation, and a feedback loop in which the post-compaction usage re-triggers compaction on the next turn.

### Package name and form

| Item | Notes |
| :- | :- |
| Engine entry | Subpath export dsh-local-llm-controller/compaction |
| Exported class | LocalCompactionEngine, extending CompactionEngine from @deepseek-ai/dsh-compaction |
| Replaces | @deepseek-ai/dsh-compaction-basic (the DSH built-in compaction engine) |
| Runtime registration | The engine registers as ctx.compaction; the manual /compact command stays compatible |
| Host dependencies | @deepseek-ai/dsh-* declared as >=0.1.7-rc.1, provided by the DSH host — future DSH upgrades require no version edits |

### Differences from the DSH default

| Aspect | DSH default (dsh-compaction-basic) | This engine |
| :- | :- | :- |
| Trigger threshold | min(0.8W, W − maxTokens − 65536) — a fixed-constant reservation | min(0.7W, W − the maxTokens registered on the model entry − margin, W − summary-cap − margin) — proportional to the window |
| Small-window behavior | Formula goes negative at 32768 (auto-compaction silently disabled); at 131072 the threshold drops to 37.5%, firing far too early | Threshold 70% at every window size (the plugin registers maxTokens as one quarter of -c, so subtracting it in full lands the threshold at 0.75W − margin; the default thresholdRatio 0.7 is only an extra cap); summary output scales with the window (8k~10k on small windows; ≥10% of the window on large ones — 26k at 256k) |
| Re-triggering | Summary plus retained tail can exceed the threshold again next turn | The capped-tail construction keeps the post-compaction usage well below the threshold, eliminating the feedback loop |
| Summarization call | Fixed 65,536-token budget | Three-tier fallback (below), output budget derived from remaining space |
| Tool-result pruning | Optional | Decided by `compactionMode`: `legacy` prunes before compaction, `merge`/`merge-full-tail-request` prune after the summary is committed |
| Intended window | Million-token cloud models | 32k~256k local windows |

### Core mechanisms

| Mechanism | Notes |
| :- | :- |
| Proportional threshold | threshold = min(0.7W, W − the registered maxTokens − margin, W − summary-cap − margin), margin = clamp(0.05W, 1024, 8192); the output reservation is subtracted in full from the maxTokens actually registered on the model entry (the plugin registers one quarter of -c, so the threshold lands at 0.75W − margin = 70%). Below the threshold even one full-maxTokens step cannot overflow the window, and the threshold follows any maxTokens change; the ratio only acts as an extra cap and a one-off warning is logged when the pressure or summary term clamps it |
| Summary cap | summaryCap = max(floor(0.1×W), min(summaryReserveTokens (default 10240), 0.25W)): large windows are floored at 10% of the window (the summary budget keeps growing with the window), small windows (<102400) keep the legacy line; summary maxTokens = min(summaryCap, remaining space), else fall back |
| Capped tail | tail ≤ min(0.16 × (W − reserved), threshold − summaryUpper − margin), summaryUpper = summary cap |
| Summary fallback | Local summarization on the routed model (reuses the KV prefix cache, auto-retry — 2 attempts total by default) → configured cloud summarization target (optional) → truncation-style checkpoint fallback (deterministic, model-free, the session never stalls) |
| Pre-pruning | `legacy` prunes old tool results before compaction (skipping LLM summarization when that alone drops usage below the threshold); `merge`/`merge-full-tail-request` prune the retained tail after the summary is committed |
| Summary replay span | `legacy`/`merge` replay only the shadowed region (no retained tail); `merge-full-tail-request` replays the full conversation (including the tail) so the replayed prefix matches the whole context and hits the KV cache. When the replayed span leaves less than max(2048, half the summary cap) of output budget, the replay degrades to the shadowed region only (trading the KV hit for a summary that fits), and returns to full-tail once the budget recovers |
| Overflow recovery | Automatic recovery on request-window overflow; the manual compaction path stays compatible |
| Runtime logs | All lines carry the [local-compaction] prefix, covering pressure checks, compaction commits, summary fallback, and overflow recovery |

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

> **Where the config goes**: keys such as `compactionMode` belong in the preset **plugin item's `config`** (the `local-compaction` object in the preset's `index.js`), not on a `cordis.patch.yml` plugin row — the patch mechanism only loads bundles and cannot address a plugin list inside a preset:

```js
{ "id": "local-compaction", "name": "dsh-local-llm-controller/compaction",
  "config": { "compactionMode": "merge" } }
```

> Restart DSH after switching modes. Verify by triggering an automatic compaction: the log shows `模式=<mode>` (`legacy` prints `先修剪工具结果`, the other two print `不裁剪`), and `merge`/`merge-full-tail-request` additionally log `<mode>: 摘要已提交，随后裁剪保留尾部` after the commit.

Optional engine-row configuration:

| Key | Notes |
| :- | :- |
| compactionMode | Compaction/pruning ordering: `legacy` (historical, prune then compact) / `merge` (summary built from the pre-prune surface, retained tail pruned after the commit) / `merge-full-tail-request` (default — same as merge, but the summary request replays the full conversation including the tail to hit the KV cache) |
| thresholdRatio / retainRatio / summaryReserveTokens | Threshold and reservation parameters. `thresholdRatio` defaults to 0.7 and is only a cap: the threshold is further bound by the registered maxTokens and the summary cap — 70% for plugin-registered models; `summaryReserveTokens` defaults to 10240 (summary output cap, scales with 0.25W so small windows auto-drop to 0.25W; large windows are floored at 10% of the window — reserve can only raise the cap, never push it below the floor); `retainRatio` defaults to 0.16 and must stay below thresholdRatio — **smaller is faster but drops more detail**, 0.10~0.16 recommended |
| summarizationProvider / summarizationModel | Cloud summarization target, configured as a pair |
| compactionRetries / maxOverflowRetries | Retry counts for compaction and overflow recovery |
| auto | Auto-compaction switch |

### Field results

| Preset | Window | Behavior |
| :- | :- | :- |
| fast | 32768 | Controlled test: compacted 13116 → 7103 tokens, then stable — no re-trigger |
| long | 131072 | Real session: three threshold crossings (93313 / 91924 / 93973) were each resolved by tool-result pruning alone (down to 69189 at the lowest), with no LLM summarization; at the next crossing (93290) compaction ran, producing a ~1817-token local summary and dropping the usage to 44479 tokens, stable afterwards |


> Note: the measurements above predate the pressure-term cap fix (the 131072 threshold was then ~70%); with the cap removed and the registered maxTokens subtracted in full, the 131072 threshold is 91750 (~70%), the same order as those measurements.

## License

<div align="center">

[MIT](LICENSE)

</div>
