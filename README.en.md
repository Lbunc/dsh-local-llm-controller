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

> **Compatibility note**: This plugin targets DSH 0.4.0-rc.1 (requires `>=0.4.0-rc.1`; the Host uses the `std:timer` service).

## Features

- **One-click local server control**: launch or stop llama-server from the Settings → Local LLM page; status, error reason and recent logs show on the same page. DSH reaps plugin child processes on restart.
- **Stop propagates to generation**: pressing "Stop generation" in a DSH session makes the telemetry proxy drop the upstream connection at once; llama-server aborts the in-flight generation on the socket drop (within ~1 s) and frees the slot, so the GPU no longer keeps decoding after a stop. The cancelled request's server-side timings are recorded as unavailable (see "Logs and report").
- **Dual-slot model management**: slots A / B each bind a model folder; all GGUFs inside are auto-scanned into a pickable list. The vision projector (mmproj) is auto-detected and auto-attached in vision mode.
- **Eight launch-parameter groups**: organized by slot × text/vision × fast/long, with freely editable rows and prefilled basics, Each row can be marked as a switch or a value.
- **One-click session hookup**: writes the picked model into the DSH model page (see the entry table in the usage flow), ready to pick at the bottom of any session.
- **Local compaction engine** (v2.1.4): shipped as a subpath export, a local replacement for the DSH built-in compaction engine targeting 32k~256k windows. See [the local compaction engine doc](docs/compaction/local-compaction-engine.en.md).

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
   | maxTokens | One quarter of that -c value (reduced from one half in v2.1.2; default mode's pressure term subtracts the full maxTokens registered on the model entry, and an optional utilization mode `thresholdMode: 'utilization'` is also available — see [the local compaction engine doc](docs/compaction/local-compaction-engine.en.md)) |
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

## Recommended launch parameters

> Baseline measured on v1.x. Each line below is one set — paste it into the matching launch-parameter group, or use it to run llama-server manually. Plugin-managed parameters are never added manually (see usage flow step 4).

**35B** (Qwen4-35B-A3B, engram, MoE, IQ4_NL)

> Finalized configurations and measurements: [10-qwen4-35B-A3B-engram.md](docs/measurements/10-qwen4-35B-A3B-engram.md) (G2/G5 tiers).

**text**

```text
35B · text · fast        : -ngl 99 -fa on -c 32768 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 7700 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 2048 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
35B · text · long        : -ngl 99 -fa on -c 262144 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 3800 --moe-cache-cpu-share 0.8 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 4200 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
```

**vision**

```text
35B · vision · fast      : -ngl 99 -mmdev none -fa on -c 32768 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 7700 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 2048 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
35B · vision · long      : -ngl 99 -mmdev none -fa on -c 262144 -ub 1024 -b 2048 -np 1 -t 14 -tb 14 -ctk q8_0 -ctv q8_0 -cmoe --moe-cache-mib 3800 --moe-cache-cpu-share 0.8 -lm auto -lzm on -ot per_layer_token_embd=CPU --cache-ram 4200 --ctx-checkpoints 8 -fit off --spec-type draft-mtp --spec-draft-n-max 4 --spec-draft-n-min 0 -ctkd q8_0 -ctvd q8_0 --metrics --slots --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0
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
| `--ctx-checkpoints N` | Checkpoints are created only at user-message starts or near the prompt end (minimum spacing 8192). Each one is a **fixed** ~71.5 MiB, stored in **host RAM, not VRAM** (the KV-cache checkpoint size budget in the VRAM slot is not charged against `--cache-ram`; the prompt snapshot and its corresponding checkpoint size are what count against the `--cache-ram` budget). | **8**. |
| `--cache-ram N` | A full 214K-prompt state measured ~3,149 MiB (including a 288 MiB speculative draft); that entry plus 4 checkpoints is 3,435 MiB. If it does not fit, the state is simply **not saved** (no truncation, no degradation). | ≥ **3584** at 170K; **4096** at 215K; **4200** at 223K with 8 checkpoints. |

> If you don't enable concurrent-request features such as automatic review, a single slot works fine with `--cache-ram 0`.

## Logs and report

- **Location**: `~/.dsh/logs/local-llm/`, named per run: `llama-server-<runId>.log` (server log), `requests-<runId>.jsonl` (structured request records, the report's data source), `requests-<runId>.txt` (human-readable, one line per request); a single file splits into `.part2`, `.part3`, … at **128 MiB**.
- **Generate a report**: the report covers **one session**. The settings card's **Generate report** button reports the **most recently active** session; on the command line: `npm run report -- --requests <requests-*.jsonl> [--session-id <id>] [--out <report.html>]` — `--list-sessions` lists the sessions in the log, multiple `--requests` files merge one session across runs, and `--server-log` back-parses old runs from the server log. The report's ctx-checkpoint sections rely on server log level `-lv 4`.
- **Cache-reuse verification script**: `scripts/verify-cache-reuse.ps1`.
- **Sample report**: [report-20261225-161609-ssession-c2a7.html](docs/report-20261225-161609-ssession-c2a7.html) — what a full single-session report looks like: cache-hit rate and event timeline, per-request detail, time share by purpose, top-10 zero-hit waste cost, diagnostic fields, prompt size distribution, prefill / decode throughput timeline, context and checkpoint growth over time, ctx checkpoints and compaction distance.

## Further reading

- [Tuning report archive (per-model reports)](docs/measurements/README.md): a cross-model lessons digest plus one report per model — 35B / 9B / 27B / Occamy / Inkling-2-Mini / Qwen4-35B-A3B (numbered 00-10) — with a conclusions digest, cross-model capability comparison, and raw-log locations.
- [Testing project common experience (cross-model measurement lessons)](docs/measurements/00-测试项目共同经验.md): cross-model universal measurement lessons and methodology in 14 sections — sampling-window contamination, measurement methodology, MoE expert cache, KV quantization, speculative decoding, prompt cache and context checkpoints, and more; applies to all subsequent model documents.
- [llm-experiment-design · DSH tuning skill](docs/llm-experiment-design/SKILL.md): a skill for deep-tuning a new GGUF, scheduling scripts and interpreting results through the pipeline of runtime probing → necessity-gated scans → four-signal measurements → capability verification, delivering a reproducible set of optimal launch parameters (MoE and dense both supported).

## Local compaction engine (v2.1.4)

The plugin ships a compaction engine, LocalCompactionEngine, as a subpath export. It extends the official CompactionEngine base class and replaces the DSH built-in compaction engine. Targeting 32k~256k local context windows, it was originally built to fix two failure modes of the older built-in engine: the trigger threshold being crushed (or silently disabled) by a fixed reservation, and a feedback loop in which the post-compaction usage re-triggers compaction on the next turn. DSH 0.4's built-in engine has fixed both; this engine's remaining unique value is: its `default` mode subtracts the routed output reservation into the pressure line, so a full-output step structurally never overflows the window (basic does not subtract it and relies on overflow recovery); a deterministic truncation checkpoint guarantees compaction always lands — never a hard failure — even when the whole summary ladder fails; plus a utilization mode (~92% trigger) and detailed Chinese diagnostics.

The full write-up — package name and form, differences from the older DSH default, core mechanisms (threshold-mode formulas and guarantee boundary, comparison tables), comparison with the DSH built-in engine, adoption guide, and all configuration keys — lives in [docs/compaction/local-compaction-engine.en.md](docs/compaction/local-compaction-engine.en.md).

## License

<div align="center">

[MIT](LICENSE)

</div>
