<#
.SYNOPSIS
    验证 llama-server 在 Qwen4（M-RoPE + hybrid/recurrent）上的前缀缓存复用与 context checkpoint 行为。

.DESCRIPTION
    依次发送 4 个请求（纯追加 / 尾部改写 / 中间删除），用响应里的 timings 与服务端日志判定：
      - 纯追加是否命中前缀缓存；
      - 尾部改写是否退化为全量重算；
      - 中间删除是全量重算，还是从 context checkpoint 恢复。
    脚本不会打印完整 prompt，只给出长度与 sha256 前 12 位。

.PARAMETER BaseUrl
    服务地址。默认优先读 ~/.dsh/local-llm.config.json 的 port，读不到则 http://127.0.0.1:55555。

.PARAMETER ApiKey
    服务端 --api-key。默认读配置文件的 apiKey；为空则不发送 Authorization。

.PARAMETER LogPath
    llama-server 日志。默认取 ~/.dsh/logs/local-llm 下最新 run 的 llama-server-*.log，
    同一 run 的 .part2/.part3 会按序拼接。也可显式指定任意分片。

.PARAMETER PromptTokens
    目标 prompt token 数，默认 30000。按约 4 字符/token 估算，R1 后用实际 usage 校正一次。

.PARAMETER Messages
    0（默认）= 单条大消息模式；>1 = 把合成正文均分成这么多条，按 user/assistant 交替拼成
    messages，最后一条仍是 user。偶数会自动 +1（保证末条为 user）。用于验证真实会话
    （多消息边界）下 context checkpoint 的收益。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify-cache-reuse.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify-cache-reuse.ps1 -Messages 20 -PromptTokens 30000

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify-cache-reuse.ps1 -BaseUrl http://127.0.0.1:55555 -ApiKey sk-local -PromptTokens 12000
#>
[CmdletBinding()]
param(
    [string]$BaseUrl,
    [string]$ApiKey,
    [string]$LogPath,
    [int]$PromptTokens = 30000,
    [int]$Messages = 0
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------- 基础设置 ----
$ConfigPath = Join-Path $env:USERPROFILE '.dsh\local-llm.config.json'
$LogDir     = Join-Path $env:USERPROFILE '.dsh\logs\local-llm'

function Read-Config {
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
    try { return (Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json) } catch { return $null }
}

$cfg = Read-Config
if (-not $BaseUrl) {
    $port = 55555
    if ($cfg -and $cfg.port) { $port = [int]$cfg.port }
    $BaseUrl = "http://127.0.0.1:$port"
}
$BaseUrl = $BaseUrl.TrimEnd('/')
if (-not $ApiKey -and $cfg -and $cfg.apiKey) { $ApiKey = [string]$cfg.apiKey }

function Write-Head([string]$text) {
    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host $text -ForegroundColor Cyan
    Write-Host ('=' * 78) -ForegroundColor DarkGray
}

function Get-Sha12([string]$text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))
        $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        return $hex.Substring(0, 12)
    } finally { $sha.Dispose() }
}

# ---------------------------------------------------------------- HTTP 层 ----
function New-Headers {
    $h = @{}
    if ($ApiKey) { $h['Authorization'] = "Bearer $ApiKey" }
    return $h
}

function Invoke-JsonGet {
    param([string]$Path, [int]$TimeoutSec = 10)
    try {
        $r = Invoke-WebRequest -Uri ($BaseUrl + $Path) -Method Get -Headers (New-Headers) `
             -UseBasicParsing -TimeoutSec $TimeoutSec
        return [pscustomobject]@{ Ok = $true; Status = [int]$r.StatusCode; Text = $r.Content; Error = $null }
    } catch {
        $status = -1
        $text = $null
        if ($_.Exception.Response) {
            try { $status = [int]$_.Exception.Response.StatusCode.value__ } catch { }
            try {
                $rs = $_.Exception.Response.GetResponseStream()
                if ($rs) {
                    $sr = New-Object IO.StreamReader($rs)
                    $text = $sr.ReadToEnd()
                    $sr.Close()
                }
            } catch { }
        }
        return [pscustomobject]@{ Ok = $false; Status = $status; Text = $text; Error = $_.Exception.Message }
    }
}

function Invoke-Chat {
    param([object[]]$Messages, [int]$TimeoutSec = 1800)
    $payload = @{
        messages    = $Messages
        temperature = 0
        max_tokens  = 8
        stream      = $false
    } | ConvertTo-Json -Depth 8 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $status = -1
    $text = $null
    $err = $null
    try {
        $r = Invoke-WebRequest -Uri ($BaseUrl + '/v1/chat/completions') -Method Post `
             -Headers (New-Headers) -ContentType 'application/json; charset=utf-8' `
             -Body $bytes -UseBasicParsing -TimeoutSec $TimeoutSec
        $status = [int]$r.StatusCode
        $text = $r.Content
    } catch {
        $err = $_.Exception.Message
        if ($_.Exception.Response) {
            try { $status = [int]$_.Exception.Response.StatusCode.value__ } catch { }
            try {
                $rs = $_.Exception.Response.GetResponseStream()
                if ($rs) {
                    $sr = New-Object IO.StreamReader($rs)
                    $text = $sr.ReadToEnd()
                    $sr.Close()
                }
            } catch { }
        }
    }
    $sw.Stop()

    $json = $null
    if ($text) { try { $json = $text | ConvertFrom-Json } catch { } }

    $promptTokens = $null; $cacheN = $null; $promptN = $null; $promptMs = $null
    $completionTokens = $null; $content = $null; $reasoning = $null
    if ($json) {
        if ($json.usage -and $json.usage.prompt_tokens -ne $null) { $promptTokens = [int]$json.usage.prompt_tokens }
        if ($json.usage -and $json.usage.completion_tokens -ne $null) { $completionTokens = [int]$json.usage.completion_tokens }
        if ($json.timings) {
            if ($json.timings.cache_n   -ne $null) { $cacheN   = [int]$json.timings.cache_n }
            if ($json.timings.prompt_n  -ne $null) { $promptN  = [int]$json.timings.prompt_n }
            if ($json.timings.prompt_ms -ne $null) { $promptMs = [double]$json.timings.prompt_ms }
        }
        if ($json.choices -and $json.choices.Count -gt 0 -and $json.choices[0].message) {
            $content = $json.choices[0].message.content
            if ($json.choices[0].message.PSObject.Properties.Name -contains 'reasoning_content') {
                $reasoning = $json.choices[0].message.reasoning_content
            }
        }
    }
    return [pscustomobject]@{
        Status = $status; Ok = ($status -eq 200); ElapsedMs = $sw.ElapsedMilliseconds
        PromptTokens = $promptTokens; CacheN = $cacheN; PromptN = $promptN; PromptMs = $promptMs
        CompletionTokens = $completionTokens; Content = $content; Reasoning = $reasoning
        Text = $text; Error = $err
    }
}

function Get-SlotState {
    $r = Invoke-JsonGet -Path '/slots' -TimeoutSec 10
    if (-not $r.Ok -or -not $r.Text) { return $null }
    try {
        $arr = $r.Text | ConvertFrom-Json
        if ($arr -isnot [array]) { $arr = @($arr) }
        $s = $arr | Select-Object -First 1
        $prompt = $null; $cached = $null
        if ($s.PSObject.Properties.Name -contains 'n_prompt_tokens')       { $prompt = $s.n_prompt_tokens }
        if ($s.PSObject.Properties.Name -contains 'n_prompt_tokens_cache') { $cached = $s.n_prompt_tokens_cache }
        if ($prompt -eq $null -and ($s.PSObject.Properties.Name -contains 'n_past')) { $prompt = $s.n_past }
        return [pscustomobject]@{ PromptTokens = $prompt; CachedTokens = $cached }
    } catch { return $null }
}

# ---------------------------------------------------------------- 日志层 ----
function Read-SharedText([string]$Path) {
    $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
        $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
        try { return $sr.ReadToEnd() } finally { $sr.Close() }
    } finally { $fs.Dispose() }
}

function Resolve-LogFiles {
    param([string]$Path)
    if ($Path) {
        $m = [regex]::Match($Path, '\.part\d+$')
        $base = $Path
        if ($m.Success) { $base = $Path.Substring(0, $m.Index) }
        if (-not (Test-Path -LiteralPath $base)) { return @() }
        $list = @($base)
        for ($n = 2; $n -le 999; $n++) {
            $p = "$base.part$n"
            if (-not (Test-Path -LiteralPath $p)) { break }
            $list += $p
        }
        return $list
    }
    if (-not (Test-Path -LiteralPath $LogDir)) { return @() }
    $files = Get-ChildItem -LiteralPath $LogDir -Filter 'llama-server-*.log' -File -ErrorAction SilentlyContinue |
             Where-Object { $_.Name -notmatch '\.part\d+$' } |
             Sort-Object LastWriteTime
    if (-not $files -or $files.Count -eq 0) { return @() }
    $latest = @($files)[-1].FullName
    return (Resolve-LogFiles -Path $latest)
}

function Get-LogLines([string[]]$Files) {
    if (-not $Files -or $Files.Count -eq 0) { return @() }
    $all = ''
    foreach ($f in $Files) {
        try { $all += (Read-SharedText $f) } catch { }
    }
    if (-not $all) { return @() }
    if (-not $all.EndsWith("`n")) {
        $i = $all.LastIndexOf("`n")
        if ($i -lt 0) { return @() }
        $all = $all.Substring(0, $i)
    }
    return @($all -split "`r?`n")
}

$script:LogFiles = @(Resolve-LogFiles -Path $LogPath)
$script:LogLineCount = 0

function Sync-Log {
    $lines = @(Get-LogLines -Files $script:LogFiles)
    if ($lines.Count -lt $script:LogLineCount) { $script:LogLineCount = 0 }  # 轮转/被清理
    $from = $script:LogLineCount
    $script:LogLineCount = $lines.Count
    return [pscustomobject]@{ All = $lines; From = $from }
}

function Show-LogMatches {
    param([object]$Snapshot, [string]$Tag)
    $pattern = 'selected slot by|f_sim_best|f_keep|prompt eval time|n_past|do_checkpoint|context checkpoint|forcing full prompt re-processing|cache_reuse|restored context'
    $all = $Snapshot.All
    $hits = @()
    for ($i = $Snapshot.From; $i -lt $all.Count; $i++) {
        if ($all[$i] -match $pattern) { $hits += $i }
    }
    if ($hits.Count -eq 0) {
        Write-Host ("  [{0}] 新增 {1} 行，无缓存相关日志（info 级别常缺少 TRC/DBG，必要时用 -lv 4 重跑）" -f $Tag, ($all.Count - $Snapshot.From)) -ForegroundColor DarkYellow
        return 0
    }
    foreach ($h in $hits) {
        $s = [Math]::Max($Snapshot.From, $h - 3)
        $e = [Math]::Min($all.Count - 1, $h + 3)
        Write-Host ("  ---- 行 {0} ----" -f ($h + 1)) -ForegroundColor DarkGray
        for ($j = $s; $j -le $e; $j++) {
            if ($j -eq $h) { Write-Host ("  >> {0,6}: {1}" -f ($j + 1), $all[$j]) -ForegroundColor Yellow }
            else           { Write-Host ("     {0,6}: {1}" -f ($j + 1), $all[$j]) -ForegroundColor Gray }
        }
    }
    return $hits.Count
}

# -------------------------------------------------------------- prompt 构造 ----
$script:WordBank = @(
    'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
    'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa',
    'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray'
)

function New-Body {
    param([int]$TargetTokens, [double]$CharsPerToken = 4.0)
    $targetChars = [int]($TargetTokens * $CharsPerToken)
    # StringBuilder, 单遍追加：170K token ≈ 0.7 MB 字符，无平方级拼接
    $sb = New-Object Text.StringBuilder ($targetChars + 4096)
    $i = 0
    while ($sb.Length -lt $targetChars) {
        $i++
        $w1 = $script:WordBank[($i * 7) % $script:WordBank.Count]
        $w2 = $script:WordBank[($i * 13 + 5) % $script:WordBank.Count]
        $line = "Line {0:D5}: {1} {2} keeps the synthetic prefix stable for cache probes, index {3}." -f $i, $w1, $w2, $i
        [void]$sb.Append($line).Append("`n")
    }
    return $sb.ToString()
}

function Split-Body {
    param([string]$Body, [int]$Count)
    if ($Count -le 1 -or $Body.Length -lt 2) { return @($Body) }
    $parts = @()
    $start = 0
    for ($i = 1; $i -lt $Count; $i++) {
        $target = [int]($Body.Length * $i / $Count)
        $nl = $Body.IndexOf("`n", [Math]::Min($target, $Body.Length - 1))
        if ($nl -lt 0) { $nl = $Body.Length - 1 }
        $parts += $Body.Substring($start, $nl - $start + 1)
        $start = $nl + 1
    }
    $parts += $Body.Substring($start)
    return $parts
}

function New-ChatMessages {
    param([string[]]$Parts, [string]$Echo, [string]$Tail)
    $msgs = @($systemMsg)
    for ($i = 0; $i -lt $Parts.Count; $i++) {
        $role = 'user'
        if ($i % 2 -eq 1) { $role = 'assistant' }
        $msgs += [pscustomobject]@{ role = $role; content = [string]$Parts[$i] }
    }
    if ($Echo) { $msgs += [pscustomobject]@{ role = 'assistant'; content = $Echo } }
    if ($Tail) { $msgs += [pscustomobject]@{ role = 'user'; content = $Tail } }
    return $msgs
}

function Get-UserBoundaries {
    # 每条 user 消息起点在 prompt 中的 token 位置（用实测比例换算）
    param([string[]]$Parts, [double]$Cpt, [double]$Header)
    $acc = 0
    $out = @()
    for ($i = 0; $i -lt $Parts.Count; $i++) {
        if ($i % 2 -eq 0) { $out += ($Header + [int]($acc / $Cpt) + 1) }   # +1 对齐 n_tokens = pos_max + 1
        $acc += ([string]$Parts[$i]).Length
    }
    return $out
}

function Get-CheckpointPlan {
    # 复刻 server-context.cpp:4546-4570 的建点规则：
    #   只在 user 消息起点 / 接近 prompt 末尾建点；与上一个点间距需 > 8192，
    #   但"最后一条 user 消息"与"接近末尾"可绕过间距；总数上限 8（保留最新）。
    param([double[]]$UserStarts, [double]$PromptEnd)
    $b = @(@($UserStarts) + @($PromptEnd)) | Sort-Object
    $ck = @()
    for ($i = 0; $i -lt $b.Count; $i++) {
        $pos = [int]$b[$i]
        $isLastUser = ($i -eq ($b.Count - 2))
        $nearEnd = (($PromptEnd - $pos) -lt 2048)
        $ok = ($ck.Count -eq 0) -or $isLastUser -or $nearEnd -or ($pos -gt ($ck[$ck.Count - 1] + 8192))
        if ($ok) {
            $ck += $pos
            if ($ck.Count -gt 8) { $ck = @($ck[1..($ck.Count - 1)]) }
        }
    }
    return $ck
}

function Get-ExpectedCache {
    # 纯追加：LCP 全额命中；改写/删除：只能退到严格小于 LCP 的最近 checkpoint
    param([double]$Lcp, [double[]]$Plan, [bool]$PureAppend)
    if ($Lcp -le 0) { return 0 }
    if ($PureAppend) { return [int]$Lcp }
    $best = 0
    foreach ($p in $Plan) { if ($p -lt $Lcp -and $p -gt $best) { $best = [int]$p } }
    return $best
}

function Get-BoundaryLabel {
    param([int]$Pos, [double[]]$UserStarts, [string[]]$Parts)
    if (-not $UserStarts -or $UserStarts.Count -eq 0) { return '' }
    $best = -1
    for ($i = 0; $i -lt $UserStarts.Count; $i++) {
        if ([int]$UserStarts[$i] -le $Pos) { $best = $i }
    }
    if ($best -lt 0) { return '' }
    $total = [int](($Parts.Count + 1) / 2)
    return ("第 {0}/{1} 条 user 消息边界" -f ($best + 1), $total)
}

# ------------------------------------------------------------------- 主流程 ----
Write-Head "llama-server 前缀缓存复用验证（Qwen4 M-RoPE hybrid）"
Write-Host ("BaseUrl    : {0}" -f $BaseUrl)
Write-Host ("ApiKey     : {0}" -f $(if ($ApiKey) { '已设置（Bearer）' } else { '未设置' }))
Write-Host ("PromptTokens: {0}" -f $PromptTokens)
Write-Host ("Messages   : {0}" -f $(if ($Messages -gt 1) { $Messages } else { '单条大消息模式' }))
Write-Host ("Log        : {0}" -f $(if ($script:LogFiles.Count) { "$($script:LogFiles.Count) 个分片，首个 $($script:LogFiles[0])" } else { '未找到（日志分析将被跳过）' }))

# 连通性预检
$health = Invoke-JsonGet -Path '/health' -TimeoutSec 5
if (-not $health.Ok) {
    Write-Host ''
    Write-Host "无法连接到 $BaseUrl/health" -ForegroundColor Red
    Write-Host ("  错误: {0}" -f $(if ($health.Error) { $health.Error } else { "HTTP $($health.Status)" })) -ForegroundColor Red
    Write-Host '请确认：1) 本地模型已在 DSH 设置页启动；2) 端口与 -BaseUrl 一致；3) 若服务端带 --api-key，传 -ApiKey。' -ForegroundColor Red
    exit 2
}
Write-Host '服务在线（/health ok）' -ForegroundColor Green

if ($script:LogFiles.Count -gt 0) {
    $warm = @(Get-LogLines -Files $script:LogFiles)
    $hit = @($warm | Where-Object { $_ -match 'cache_reuse is not supported|n_pos_per_embd|can_shift' })
    if ($hit.Count -gt 0) {
        Write-Host '启动日志提示：该上下文不支持 KV 移位（cache_reuse / ctx_shift 被禁用）' -ForegroundColor DarkYellow
        foreach ($l in ($hit | Select-Object -First 3)) { Write-Host ("  " + $l) -ForegroundColor DarkGray }
    }
}

$systemMsg = [pscustomobject]@{ role = 'system'; content = 'You are a cache probe. Answer with a single short word.' }

# ---- 预热（极短） ----
Write-Host ''
Write-Host '预热请求…' -ForegroundColor DarkGray
$warmRes = Invoke-Chat -Messages @($systemMsg, [pscustomobject]@{ role = 'user'; content = 'ping' }) -TimeoutSec 600
if (-not $warmRes.Ok) {
    Write-Host ("预热失败：HTTP {0} {1}" -f $warmRes.Status, $warmRes.Error) -ForegroundColor Red
    if ($warmRes.Text) { Write-Host ($warmRes.Text.Substring(0, [Math]::Min(600, $warmRes.Text.Length))) -ForegroundColor DarkGray }
    exit 3
}
Write-Host ("预热完成：prompt_tokens={0}" -f $warmRes.PromptTokens) -ForegroundColor Green

# ---- 构造 body 并发送 R1，必要时按实际 token 校正一次 ----
$charsPerToken = 4.0
$partCount = $Messages
if ($partCount -lt 0) { $partCount = 0 }
if ($partCount -eq 1) { $partCount = 0 }
if ($partCount -gt 1 -and ($partCount % 2 -eq 0)) {
    Write-Host ("-Messages {0} 为偶数，自动改为 {1} 条（末条必须是 user）" -f $partCount, ($partCount + 1)) -ForegroundColor DarkYellow
    $partCount = $partCount + 1
}
$body = New-Body -TargetTokens $PromptTokens -CharsPerToken $charsPerToken
$parts = @(Split-Body -Body $body -Count $partCount)
$rows = @()
$headerTokens = 30.0   # system + 模板头，实测约 30 token（checkpoint pos_min = 30）
$cptEff = $charsPerToken
$script:Plan = @()
$script:UserStarts = @()

function Send-Round {
    param(
        [string]$Name,
        [string]$Text,
        [object[]]$Messages,
        [string]$Marker,
        [int]$ExpectedLcp = -1,
        [bool]$PureAppend = $false,
        [int]$TimeoutSec = 1800
    )
    if (-not $Messages) {
        $Messages = @($systemMsg, [pscustomobject]@{ role = 'user'; content = $Text })
    }
    Write-Host ''
    if ($Text) {
        Write-Host ("[{0}] 发送：body {1:N0} 字符 / 预计 {2:N0} tokens / sha256:{3}" -f $Name, $Text.Length, [int]($Text.Length / $charsPerToken), (Get-Sha12 $Text)) -ForegroundColor Cyan
    } else {
        Write-Host ("[{0}] 发送：{1} 条消息 / sha256:{2}" -f $Name, $Messages.Count, (Get-Sha12 (($Messages | ForEach-Object { [string]$_.content }) -join "`n"))) -ForegroundColor Cyan
    }

    $before = Get-SlotState
    [void](Sync-Log)
    $res = Invoke-Chat -Messages $Messages -TimeoutSec $TimeoutSec
    $after = Get-SlotState
    $snap2 = Sync-Log

    $expected = ''
    if ($ExpectedLcp -ge 0) {
        $ev = Get-ExpectedCache -Lcp $ExpectedLcp -Plan $script:Plan -PureAppend $PureAppend
        $label = Get-BoundaryLabel -Pos $ev -UserStarts $script:UserStarts -Parts $parts
        $expected = [string]$ev
        if ($ev -gt 0) {
            $why = '纯追加全额命中'
            if (-not $PureAppend) {
                $why = '最近 checkpoint'
                if ($label) { $why = "$why / $label" }
            }
            Write-Host ("  预期恢复点 {0:N0}（{1}）" -f $ev, $why) -ForegroundColor DarkGray
        } else {
            Write-Host '  预期恢复点 0（LCP 之前没有可用 checkpoint）' -ForegroundColor DarkGray
        }
    }

    if (-not $res.Ok) {
        Write-Host ("  HTTP {0} 失败：{1}" -f $res.Status, $res.Error) -ForegroundColor Red
        if ($res.Text) { Write-Host ($res.Text.Substring(0, [Math]::Min(600, $res.Text.Length))) -ForegroundColor DarkGray }
        return [pscustomobject]@{ Name = $Name; Ok = $false; PromptTokens = $null; CacheN = $null; PromptMs = $null
                                 CompletionTokens = $null; Content = $null; Verdict = 'HTTP 失败'; Expected = $expected }
    }

    Write-Host ("  HTTP 200 · usage.prompt_tokens={0} · prompt_n={1} · cache_n={2} · prompt_ms={3:N1} · 总耗时 {4} ms" -f `
        $res.PromptTokens, $res.PromptN, $res.CacheN, $res.PromptMs, $res.ElapsedMs)
    if ($before) { Write-Host ("  /slots 前：n_prompt_tokens={0} / cache={1}" -f $before.PromptTokens, $before.CachedTokens) -ForegroundColor DarkGray }
    if ($after)  { Write-Host ("  /slots 后：n_prompt_tokens={0} / cache={1}" -f $after.PromptTokens, $after.CachedTokens) -ForegroundColor DarkGray }
    if (-not $before -and -not $after) { Write-Host '  /slots 不可用（启动参数是否带 --slots？）' -ForegroundColor DarkYellow }

    Show-LogMatches -Snapshot $snap2 -Tag $Name | Out-Null

    $verdict = ''
    if ($Marker -eq 'append') {
        if ($res.CacheN -gt 0) { $verdict = '命中' } else { $verdict = '未命中（全量）' }
    } elseif ($Marker -eq 'tail') {
        if ($res.CacheN -eq 0) { $verdict = '全量重算' } else { $verdict = "部分复用 $($res.CacheN)" }
    } elseif ($Marker -eq 'middle') {
        if ($res.CacheN -eq 0) { $verdict = '全量重算' } else { $verdict = "部分复用 $($res.CacheN)（可能来自 checkpoint）" }
    }

    return [pscustomobject]@{
        Name = $Name; Ok = $true; PromptTokens = $res.PromptTokens; CacheN = $res.CacheN
        PromptMs = $res.PromptMs; CompletionTokens = $res.CompletionTokens
        Content = $res.Content; Reasoning = $res.Reasoning; Verdict = $verdict; Expected = $expected
    }
}

$r1 = Send-Round -Name 'R1 基线' -Text $body -Messages (New-ChatMessages -Parts $parts) -Marker 'base' -ExpectedLcp 0
$rows += $r1

# 按实际 prompt_tokens 校正字符/token 比例，必要时重发基线
if ($r1.Ok -and $r1.PromptTokens -and $r1.PromptTokens -gt 0) {
    $dev = ($r1.PromptTokens - $PromptTokens) / [double]$PromptTokens
    Write-Host ''
    Write-Host ("R1 实际 {0} tokens，目标 {1}，偏差 {2:P1}（估算 {3:N2} 字符/token）" -f $r1.PromptTokens, $PromptTokens, $dev, $charsPerToken) -ForegroundColor DarkYellow
    if ([Math]::Abs($dev) -gt 0.08) {
        $charsPerToken = $charsPerToken * ($PromptTokens / [double]$r1.PromptTokens)
        Write-Host ("偏差超过 8%，按实际比例重建（新估算 {0:N2} 字符/token）并重发基线" -f $charsPerToken) -ForegroundColor DarkYellow
        $body = New-Body -TargetTokens $PromptTokens -CharsPerToken $charsPerToken
        $parts = @(Split-Body -Body $body -Count $partCount)
        $r1 = Send-Round -Name 'R1b 基线(校正)' -Text $body -Messages (New-ChatMessages -Parts $parts) -Marker 'base' -ExpectedLcp $PromptTokens
        $rows += $r1
    }
}

# 用实测 token 数换算字符→token，并推算该 prompt 的 checkpoint 建点
$bodyTokens = $r1.PromptTokens - $headerTokens
if ($bodyTokens -gt 0) { $cptEff = $body.Length / [double]$bodyTokens }
$script:UserStarts = @(Get-UserBoundaries -Parts $parts -Cpt $cptEff -Header $headerTokens)
$promptEnd = $headerTokens + [int]($body.Length / $cptEff)
$script:Plan = @(Get-CheckpointPlan -UserStarts $script:UserStarts -PromptEnd $promptEnd)
Write-Host ''
Write-Host ("消息结构：{0} 条（{1} 条 user），正文 {2:N0} 字符 ≈ {3:N0} tokens，每 token {4:N2} 字符" -f `
    $parts.Count, [int](($parts.Count + 1) / 2), $body.Length, $bodyTokens, $cptEff) -ForegroundColor DarkGray
Write-Host ("checkpoint 推算：user 边界 {0} 处 → 预计建点 {1} 个（{2}）" -f `
    $script:UserStarts.Count, $script:Plan.Count, (($script:Plan | ForEach-Object { $_.ToString('N0') }) -join ', ')) -ForegroundColor DarkGray

# 上一轮实际生成的正文（纯追加必须原样回传，否则 LCP 停在 prompt 末尾）
$echo = $r1.Content
$echoKind = 'content'
if (-not $echo) { $echo = $r1.Reasoning; $echoKind = 'reasoning_content' }
if (-not $echo) {
    $echoKind = 'empty'
    Write-Host ''
    Write-Host '警告：上一轮没有返回任何文本（content 与 reasoning_content 均为空），R2 无法构成真正的纯追加' -ForegroundColor Yellow
}
Write-Host ''
Write-Host ("回传上一轮输出：{0}，{1:N0} 字符，sha256:{2}" -f $echoKind, ([string]$echo).Length, (Get-Sha12 ([string]$echo))) -ForegroundColor DarkGray

# ---- R2：纯追加（原样回传上一轮生成内容，再追加一条 user） ----
$tailLine = "Tail append marker: zulu yankee xray whiskey, probe suffix 001."
$prevLcp = $r1.PromptTokens + $(if ($r1.CompletionTokens) { $r1.CompletionTokens } else { 0 })
$r2 = Send-Round -Name 'R2 纯追加' -Text $body -Marker 'append' -ExpectedLcp $prevLcp -PureAppend $true `
      -Messages (New-ChatMessages -Parts $parts -Echo ([string]$echo) -Tail $tailLine)
$rows += $r2

# ---- R3：替换末尾约 1000 tokens 后再追加尾句（只改最后一条消息的尾部，前面的消息边界保持不变） ----
$tailTokens = 1000
$lastIdx = $parts.Count - 1
$lastBody = [string]$parts[$lastIdx]
$keepChars = $lastBody.Length - [int]($tailTokens * $cptEff)
if ($keepChars -lt 0) { $keepChars = 0 }
$cutIdx = $lastBody.LastIndexOf("`n", [Math]::Max(0, $keepChars))
if ($cutIdx -lt 0) { $cutIdx = 0 }
$newLast = $lastBody.Substring(0, $cutIdx) + "`n" +
           "REWRITTEN-TAIL: this block replaced the last ~1000 tokens of the prefix, probe 001."
if ($lastIdx -gt 0) { $parts3 = @($parts[0..($lastIdx - 1)]) + @($newLast) } else { $parts3 = @($newLast) }
$r3Text = ($parts3 -join "`n")

Write-Host ''
Write-Host ("[R3 尾部改写] 最后一条消息保留前 {0:N0} 字符（约 {1:N0} tokens），替换其末尾约 1000 tokens" -f $cutIdx, ($cutIdx / $cptEff)) -ForegroundColor Cyan
$r3 = Send-Round -Name 'R3 尾部改写' -Text $r3Text -Marker 'tail' -ExpectedLcp ([Math]::Max(0, $prevLcp - $tailTokens)) `
      -Messages (New-ChatMessages -Parts $parts3 -Tail "Tail append marker: zulu yankee xray whiskey, probe suffix 002.")
$rows += $r3

# ---- R4：中间挖掉约 2000 tokens 后再追加尾句（按字符偏移切，落在某条消息内部，避免正好卡在边界上） ----
$cutTokens = 2000
$midChar = [int]($body.Length / 2)
$acc = 0
$k = 0
for ($i = 0; $i -lt $parts.Count; $i++) {
    $len = ([string]$parts[$i]).Length
    if ($midChar -lt ($acc + $len)) { $k = $i; break }
    $acc += $len
}
$partText = [string]$parts[$k]
$inner = $midChar - $acc
if ($inner -lt 200) { $inner = 200 }
if ($inner -ge $partText.Length) { $inner = [int]($partText.Length / 2) }
$startIdx = $partText.IndexOf("`n", [Math]::Min($inner, [Math]::Max(0, $partText.Length - 2)))
if ($startIdx -lt 0) { $startIdx = [Math]::Min($inner, $partText.Length - 1) }
$endTarget = [Math]::Min($partText.Length - 1, $startIdx + [int]($cutTokens * $cptEff))
$endIdx = $partText.IndexOf("`n", $endTarget)
if ($endIdx -lt 0) { $endIdx = $partText.Length - 1 }
$newPart = $partText.Substring(0, $startIdx + 1) + $partText.Substring($endIdx + 1)
$parts4 = @()
for ($i = 0; $i -lt $parts.Count; $i++) {
    if ($i -eq $k) { $parts4 += $newPart } else { $parts4 += [string]$parts[$i] }
}
$r4Text = ($parts4 -join "`n")
$removedChars = $endIdx - $startIdx
$r4CutChars = $acc + $startIdx + 1

Write-Host ''
Write-Host ("[R4 中间删除] 在第 {0} 条消息内挖掉 {1:N0} 字符（约 {2:N0} tokens），再接尾部" -f ($k + 1), $removedChars, ($removedChars / $cptEff)) -ForegroundColor Cyan
$r4 = Send-Round -Name 'R4 中间删除' -Text $r4Text -Marker 'middle' -ExpectedLcp ([int]($headerTokens + ($r4CutChars / $cptEff))) `
      -Messages (New-ChatMessages -Parts $parts4 -Tail "Tail append marker: zulu yankee xray whiskey, probe suffix 003.")
$rows += $r4

# ------------------------------------------------------------------- 汇总 ----
Write-Head '汇总'
Write-Host ('{0,-16} {1,10} {2,9} {3,11} {4,10}  {5}' -f '请求', 'prompt', 'cache_n', 'prompt_ms', '预期', '判定')
Write-Host ('-' * 92) -ForegroundColor DarkGray
foreach ($row in $rows) {
    $p = '-'; $c = '-'; $ms = '-'; $e = '-'
    if ($row.PromptTokens -ne $null) { $p = $row.PromptTokens }
    if ($row.CacheN -ne $null)       { $c = $row.CacheN }
    if ($row.PromptMs -ne $null)     { $ms = ('{0:N1}' -f $row.PromptMs) }
    if ($row.Expected -ne $null -and $row.Expected -ne '') { $e = $row.Expected }
    Write-Host ('{0,-16} {1,10} {2,9} {3,11} {4,10}  {5}' -f $row.Name, $p, $c, $ms, $e, $row.Verdict)
}
Write-Host '预期 = 按 checkpoint 建点规则推算：只在 user 消息起点/接近 prompt 末尾建点，间距 >8192（末条 user 与末尾可绕过），最多 8 个；纯追加行按 LCP 全额计。仅用于对照，不是保证值' -ForegroundColor DarkGray

$r2row = @($rows | Where-Object { $_.Name -eq 'R2 纯追加' })[0]
$r3row = @($rows | Where-Object { $_.Name -eq 'R3 尾部改写' })[0]
$r4row = @($rows | Where-Object { $_.Name -eq 'R4 中间删除' })[0]

function Get-RowCache($row) {
    if (-not $row -or $row.CacheN -eq $null) { return $null }
    return [int]$row.CacheN
}

Write-Head '结论'
$c2 = Get-RowCache $r2row
$c3 = Get-RowCache $r3row
$c4 = Get-RowCache $r4row

if ($c2 -eq $null) {
    Write-Host '1) 纯追加：请求失败，无法判定' -ForegroundColor Red
} elseif ($c2 -gt 0) {
    Write-Host ("1) 纯追加：命中，cache_n={0}（前缀被复用）" -f $c2) -ForegroundColor Green
} else {
    Write-Host '1) 纯追加：未命中，全量重算（检查日志中的 forcing full prompt re-processing / cache_prompt）' -ForegroundColor Yellow
}

if ($c3 -eq $null) {
    Write-Host '2) 尾部改写：请求失败，无法判定' -ForegroundColor Red
} elseif ($c3 -eq 0) {
    Write-Host '2) 尾部改写：全量重算（LCP 落在旧 prompt 末尾之前，recurrent 状态无法回卷）' -ForegroundColor Yellow
} else {
    Write-Host ("2) 尾部改写：部分复用 cache_n={0}" -f $c3) -ForegroundColor Green
}

if ($c4 -eq $null) {
    Write-Host '3) 中间删除：请求失败，无法判定' -ForegroundColor Red
} elseif ($c4 -eq 0) {
    Write-Host '3) 中间删除：全量重算（无可用 context checkpoint）' -ForegroundColor Yellow
} else {
    Write-Host ("3) 中间删除：部分复用 cache_n={0}，查看上方 restored context checkpoint 行确认来源" -f $c4) -ForegroundColor Green
}

Write-Host ''
Write-Host '判定口径：cache_n 来自响应体 timings（服务端实际复用 token 数），与日志无关；日志行用于确认选择了哪个槽与是否走了 checkpoint。' -ForegroundColor DarkGray
