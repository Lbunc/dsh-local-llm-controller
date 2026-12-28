# Local compaction engine (v2.1.4)

> Plugin overview and quick start: [README.en.md](../../README.en.md).

The plugin ships a compaction engine, LocalCompactionEngine, as a subpath export. It extends the official CompactionEngine base class and replaces the DSH built-in compaction engine. Targeting 32k~256k local context windows, it fixes two failure modes of the built-in engine: the trigger threshold being crushed (or silently disabled) by a fixed reservation, and a feedback loop in which the post-compaction usage re-triggers compaction on the next turn.

## Package name and form

| Item | Notes |
| :- | :- |
| Engine entry | Subpath export dsh-local-llm-controller/compaction |
| Exported class | LocalCompactionEngine, extending CompactionEngine from @deepseek-ai/dsh-compaction |
| Replaces | @deepseek-ai/dsh-compaction-basic (the DSH built-in compaction engine) |
| Runtime registration | The engine registers as ctx.compaction; the manual /compact command stays compatible |
| Host dependencies | @deepseek-ai/dsh-* declared as >=0.4.0-rc.1, provided by the DSH host — future DSH upgrades require no version edits |

## Differences from the older DSH default (0.1.x/0.2.x era)

> This table compares against the older built-in engine from the DSH 0.1.x/0.2.x era. DSH 0.4.0-rc.1 rewrote it; for the latest comparison and how to choose, see "Comparison with the DSH built-in compaction engine (0.4.0-rc.1)" below.

| Aspect | DSH default (dsh-compaction-basic) | This engine |
| :- | :- | :- |
| Trigger threshold | min(0.8W, W − maxTokens − 65536) — a fixed-constant reservation | Chosen by `thresholdMode` (orthogonal to `compactionMode`): default `default` is the original three-way minimum `min(0.7W, W − maxTokens − margin, W − summary-cap − margin)`; optional `utilization` mode (below) |
| Small-window behavior | Formula goes negative at 32768 (auto-compaction silently disabled); at 131072 the threshold drops to 37.5%, firing far too early | In default `default` mode, thresholds are 70% at 32k/128k/256k and preserve the "one full-output step never crosses W−margin" guarantee; `utilization` raises trigger points to 76.25%+ and gives up that guarantee (see per-mode tables below) |
| Re-triggering | Summary plus retained tail can exceed the threshold again next turn | The capped-tail construction keeps the post-compaction usage well below the threshold, eliminating the feedback loop |
| Summarization call | Fixed 65,536-token budget | Three-tier fallback (below), output budget derived from remaining space |
| Tool-result pruning | Optional | Decided by `compactionMode`: `legacy` prunes before compaction, `merge`/`merge-full-tail-request` prune after the summary is committed |
| Intended window | Million-token cloud models | 32k~256k local windows |

## Core mechanisms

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
> **Compatibility note**: Overflow recovery is wired to DSH 0.4's `agent/request-finish` event (the legacy `agent/request-error` event was removed); both `CONTEXT_WINDOW_EXCEEDED` overflow errors and `max-tokens` silent truncation trigger recovery.

- **Overflow recovery**: on `CONTEXT_WINDOW_EXCEEDED`, or when the provider silently truncates `max_tokens` (`max-tokens` finish), recovery runs through `agent/request-finish`, compacts and retries the model request. The overflow branch runs **before** the cooldown check (**cooldown never blocks overflow recovery**): an overflow error returns `{ kind: 'retry' }` and continues inside the host `step()` loop **without re-running `agent/pre-step`** pressure checks; silent truncation returns `{ kind: 'retry', beforeResend }`, with compaction executed in the `beforeResend` hook before the resend. It is not an unconditional guarantee: an unclosed `compaction/start` lock, missing open turn, concurrent surface change, `range === null` (pure checkpoints or fully paired-away range; checked up front for silent truncation) or the "checkpoint must be smaller than shadowed range" check failing can all abort recovery; once a retried request still overflows and `maxOverflowRetries` is exhausted, the original error is rethrown and the current turn ends (the session does not deadlock, but the turn fails).
- **Runtime logs**: all lines carry the `[local-compaction]` prefix; both `压力检查` and `pre-step 压力触发` print `阈值模式=<mode> 绑定=<binding>` (tied minimums joined with `+`: `比例线` / `压力线` / `摘要线` in default mode, `摘要预算目标线` / `92%比例帽线` in utilization mode), so the binding line can be verified directly.

### Threshold mode formulas and guarantee boundary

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

### Threshold and trigger-point comparison tables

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

## Comparison with the DSH built-in compaction engine (0.4.0-rc.1)

DSH 0.4.0-rc.1 rewrote the built-in engine `@deepseek-ai/dsh-compaction-basic`, fixing most of the problems this engine was originally built for: the trigger threshold no longer subtracts the routed output reservation (default trigger ratio raised to 0.9; 32k windows can be enabled with just two config keys — `headroomTokens: 8192` + `minSummaryTokens: 4096` — triggering at 75%), the summary output budget is fitted to the remaining window (`fittedOutputCap`) with degradation retries, the checkpoint length cap structurally prevents the "compress-then-recompress" feedback loop, and overflow recovery is wired to `agent/request-finish` (including `max-tokens` silent truncation). **In default scenarios the two are already highly overlapping**; the choice rests only on the unique capabilities below and one cost.

### Unique here, not fixable by basic configuration

| Capability | This engine | basic 0.4.0-rc.1 |
| :- | :- | :- |
| "One full-output step never overflows the window" guarantee | `default` mode subtracts `reserved` into the pressure line; `T ≤ W − reserved − margin` holds unconditionally, so a full-output step never crosses the window | The formula does not subtract `reserved` and no config key changes that; when `reserved > headroomTokens` (e.g. the 256k preset's `c/4 = 65536 > 32768`), a full output near the trigger can overflow, digested by overflow recovery (one failed/truncated request + compaction + resend) |
| Compaction never hard-fails | The ladder ends in a deterministic truncation checkpoint (head 40% / tail 60%, budget `max(64, min(4096, shadowed/4))`), so compaction always lands | The degradation ladder (shrink tool results → drop oldest nodes → halve the estimate → switch route) can ultimately hard-fail: the turn errors and the pressure breaker pauses (`maxPressureFailures` defaults to 3) |
| Trigger ceiling | Utilization mode ~92% (256k: 237568, 90.63%) | `thresholdRatio` is bound by `headroomTokens`; 256k caps at 229376 (87.5%) |
| Diagnostics | Chinese logs: binding line, each summary-ladder step, replay-degradation reason | English, terse |

### In basic, absent here (fork drift cost)

This engine's trigger/recovery machinery is adapted from basic 0.2.0-rc.1. Later basic additions it has not synced: model-switch pressure (a route switch first compacts below the new route's threshold, else `MODEL_SWITCH_COMPACTION_FAILED` keeps the original model), the pressure breaker (pause after 3 consecutive failures), halved re-quoting when quoted dialogue exceeds its cap, and per-model policies (`modelPolicies`) for per-route configuration. DSH 0.4 removing `agent/request-error` once left this engine's overflow recovery dead (now fixed by migrating to `agent/request-finish`), and the source header still compares against the old basic — **keeping this engine means carrying the fork-drift cost indefinitely**.

### How to choose

- **256k long-context main scenario, accepting that overflow is digested by recovery** → basic's defaults suffice (trigger 87.5%, summary budget ~24k, complete recovery); no need to mount this engine.
- **32k small window** → basic works with `headroomTokens: 8192` + `minSummaryTokens: 4096` (trigger 75%); this engine's `default` mode works out of the box (trigger 70%, `reserved` fully subtracted, structurally never overflows).
- **Valuing zero failed requests or compaction that never hard-fails** (unattended runs, expensive single-slot local prefill) → this engine still has irreplaceable value; its utilization mode's safety net is restored on 0.4 (after the overflow-recovery migration), but basic's newer mechanisms (model-switch pressure, breaker) are still missing.
- The two share a lineage (this engine is adapted from basic 0.2.0-rc.1) and behave identically in commit structure, tool pairing, and checkpoint format, so switching between them is cheap.
## Adoption: create a custom agent mode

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
