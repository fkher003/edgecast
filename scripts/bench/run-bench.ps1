<#
.SYNOPSIS
  Runs fair head-to-head WebSocket benchmarks (Rust Edge vs Node.js `ws`) inside Docker
  with identical cgroup limits (1.0 CPU, 512 MB RAM), 3 iterations per scenario (median reported).

.EXAMPLE
  ./scripts/bench/run-bench.ps1
  ./scripts/bench/run-bench.ps1 -Runs 3 -SkipBuild
#>
[CmdletBinding()]
param(
    [int]$Runs = 3,
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$composeFile = Join-Path $repoRoot "docker-compose.bench.yml"
$rawDir = Join-Path $repoRoot "bench\results\raw"
$summaryPath = Join-Path $repoRoot "bench\results\summary.json"
$benchDocPath = Join-Path $repoRoot "docs\BENCHMARKS.md"

New-Item -ItemType Directory -Force -Path $rawDir | Out-Null

function Get-Median([double[]]$Values) {
    $sorted = @($Values | Sort-Object)
    $n = $sorted.Count
    if ($n -eq 0) { return 0 }
    $mid = [math]::Floor($n / 2)
    if ($n % 2 -eq 1) { return [math]::Round($sorted[$mid], 2) }
    return [math]::Round(($sorted[$mid - 1] + $sorted[$mid]) / 2.0, 2)
}

$scenarios = @(
    [PSCustomObject]@{ name = "idle-3k";       connections = 3000; rooms = 10; chatSenders = 0;   chatIntervalMs = 500; rampMs = 4500; durationSec = 12; desc = "3,000 concurrent idle connections across 10 rooms (RAM & KB/conn)" },
    [PSCustomObject]@{ name = "chat-storm-1k"; connections = 1000; rooms = 20; chatSenders = 100; chatIntervalMs = 500; rampMs = 3000; durationSec = 15; desc = "1,000 connections / 20 rooms, 100 senders @ 2 msg/s (~10k deliveries/s)" },
    [PSCustomObject]@{ name = "fanout-1500";   connections = 1500; rooms = 1;  chatSenders = 5;   chatIntervalMs = 500; rampMs = 3500; durationSec = 15; desc = "1,500 connections in 1 single room, 5 senders @ 2 msg/s (~15k deliveries/s)" }
)

$targets = @(
    [PSCustomObject]@{ key = "rust"; label = "Rust Edge (axum + tokio)"; service = "edge-bench";    container = "edgecast-bench-edge-bench-1";    wsUrl = "ws://edge-bench:8080/ws";    metricsUrl = "http://edge-bench:8080/metrics" },
    [PSCustomObject]@{ key = "node"; label = "Node.js 22 (`ws`)";        service = "node-ws-bench"; container = "edgecast-bench-node-ws-bench-1"; wsUrl = "ws://node-ws-bench:8081/ws"; metricsUrl = "http://node-ws-bench:8081/metrics" }
)

try {
    if (-not $SkipBuild) {
        Write-Host "[1/4] Building benchmark Docker images (Rust release edge/loadgen + Node 22 ws)..." -ForegroundColor Cyan
        docker compose -f $composeFile --profile runner build
        if ($LASTEXITCODE -ne 0) { throw "Docker bench image build failed" }
    }

    Write-Host "[2/4] Starting redis-bench..." -ForegroundColor Cyan
    $ErrorActionPreference = "Continue"
    docker compose -f $composeFile up -d --wait redis-bench 2>&1 | Out-Null
    $rc = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($rc -ne 0) { throw "Failed to start redis-bench" }

    $allRuns = New-Object System.Collections.Generic.List[object]

    Write-Host "[3/4] Running $($scenarios.Count) scenarios x $($targets.Count) targets x $Runs iterations..." -ForegroundColor Cyan
    foreach ($sc in $scenarios) {
        foreach ($tg in $targets) {
            for ($run = 1; $run -le $Runs; $run++) {
                Write-Host "  -> [$($sc.name)] target=$($tg.key) run=$run/$Runs ..." -ForegroundColor Yellow

                # Cold restart target container before every run for clean heap/RSS baseline
                $ErrorActionPreference = "Continue"
                docker compose -f $composeFile up -d --force-recreate --wait $tg.service 2>&1 | Out-Null
                $rc = $LASTEXITCODE
                $ErrorActionPreference = "Stop"
                if ($rc -ne 0) { throw "Failed to start $($tg.service)" }
                Start-Sleep -Seconds 1

                # Sample docker stats CPU% in a background job (stream each sample immediately so Stop-Job never drops samples)
                $cpuJob = Start-Job -ScriptBlock {
                    param($containerName, $maxSec)
                    $end = (Get-Date).AddSeconds($maxSec)
                    while ((Get-Date) -lt $end) {
                        $line = docker stats --no-stream --format "{{.CPUPerc}}" $containerName 2>$null
                        if ($line) {
                            $num = $line.Trim().TrimEnd('%')
                            $parsed = 0.0
                            if ([double]::TryParse($num, [ref]$parsed)) {
                                Write-Output $parsed
                            }
                        }
                        Start-Sleep -Milliseconds 600
                    }
                } -ArgumentList $tg.container, ($sc.durationSec + 15)

                $lgArgs = @(
                    "compose", "-f", $composeFile, "run", "--rm", "--no-deps", "-T", "loadgen",
                    "--url", $tg.wsUrl,
                    "--metrics-url", $tg.metricsUrl,
                    "--target", $tg.key,
                    "--scenario", $sc.name,
                    "--connections", "$($sc.connections)",
                    "--rooms", "$($sc.rooms)",
                    "--ramp-ms", "$($sc.rampMs)",
                    "--settle-sec", "2",
                    "--duration-sec", "$($sc.durationSec)",
                    "--chat-senders", "$($sc.chatSenders)",
                    "--chat-interval-ms", "$($sc.chatIntervalMs)"
                )
                $ErrorActionPreference = "Continue"
                $jsonLines = & docker @lgArgs 2>$null
                $lgCode = $LASTEXITCODE
                $ErrorActionPreference = "Stop"
                if ($lgCode -ne 0) {
                    Stop-Job $cpuJob -ErrorAction SilentlyContinue
                    Remove-Job $cpuJob -Force -ErrorAction SilentlyContinue
                    throw "loadgen failed on $($sc.name) / $($tg.key) run $run (exit $lgCode)"
                }

                Stop-Job $cpuJob -ErrorAction SilentlyContinue
                $cpuRaw = @(Receive-Job $cpuJob | Where-Object { $_ -is [double] })
                Remove-Job $cpuJob -Force -ErrorAction SilentlyContinue

                # Trim first 2 warmup samples when computing steady CPU
                $cpuSteady = if ($cpuRaw.Count -gt 3) { @($cpuRaw | Select-Object -Skip 2) } else { $cpuRaw }
                $cpuAvg = if ($cpuSteady.Count -gt 0) { [math]::Round((($cpuSteady | Measure-Object -Average).Average), 1) } else { 0.0 }
                $cpuPeak = if ($cpuRaw.Count -gt 0) { [math]::Round((($cpuRaw | Measure-Object -Maximum).Maximum), 1) } else { 0.0 }

                $jsonText = ($jsonLines -join "`n").Trim()
                $parsed = $jsonText | ConvertFrom-Json
                $parsed | Add-Member -NotePropertyName "run" -NotePropertyValue $run
                $parsed | Add-Member -NotePropertyName "cpu_avg_pct" -NotePropertyValue $cpuAvg
                $parsed | Add-Member -NotePropertyName "cpu_peak_pct" -NotePropertyValue $cpuPeak

                $rawFile = Join-Path $rawDir "$($sc.name)-$($tg.key)-run$run.json"
                $parsed | ConvertTo-Json -Depth 6 | Set-Content -Path $rawFile -Encoding UTF8
                $allRuns.Add($parsed)

                $rssMb = if ($parsed.rss) { $parsed.rss.steady_avg_mb } else { 0 }
                $kbConn = if ($parsed.rss) { $parsed.rss.kb_per_conn } else { 0 }
                Write-Host ("     connected={0}/{1} drops={2} rss={3} MB ({4} KB/conn) cpu={5}% p50={6}ms p95={7}ms p99={8}ms ({9} deliv/s)" -f `
                    $parsed.connected_peak, $parsed.connections_target, $parsed.disconnects, $rssMb, $kbConn, $cpuAvg, `
                    $parsed.latency_ms.p50, $parsed.latency_ms.p95, $parsed.latency_ms.p99, $parsed.deliveries_per_sec) -ForegroundColor Green
            }
        }
    }

    Write-Host "[4/4] Aggregating medians and writing bench/results/summary.json & docs/BENCHMARKS.md..." -ForegroundColor Cyan
    $cpuName = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name.Trim()
    $hostRamGb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
    $dockerVer = (docker info --format "{{.ServerVersion}}").Trim()
    $dockerMemGb = [math]::Round(([double](docker info --format "{{.MemTotal}}")) / 1GB, 1)
    $dockerCpus = (docker info --format "{{.NCPU}}").Trim()
    $testedAt = (Get-Date).ToString("yyyy-MM-dd HH:mm zzz")

    $summaryRows = New-Object System.Collections.Generic.List[object]
    foreach ($sc in $scenarios) {
        foreach ($tg in $targets) {
            $subset = @($allRuns | Where-Object { $_.scenario -eq $sc.name -and $_.target -eq $tg.key })
            $summaryRows.Add([PSCustomObject]@{
                scenario          = $sc.name
                description       = $sc.desc
                target            = $tg.key
                targetLabel       = $tg.label
                runs              = $subset.Count
                connectionsTarget = $sc.connections
                connectedMedian   = Get-Median ($subset | ForEach-Object { [double]$_.connected_peak })
                disconnectsTotal  = ($subset | Measure-Object -Property disconnects -Sum).Sum
                failedTotal       = ($subset | Measure-Object -Property failed_connects -Sum).Sum
                rssBaselineMb     = Get-Median ($subset | ForEach-Object { [double]$_.rss.baseline_mb })
                rssSteadyMb       = Get-Median ($subset | ForEach-Object { [double]$_.rss.steady_avg_mb })
                rssPeakMb         = Get-Median ($subset | ForEach-Object { [double]$_.rss.peak_mb })
                kbPerConn         = Get-Median ($subset | ForEach-Object { [double]$_.rss.kb_per_conn })
                deltaKbPerConn    = Get-Median ($subset | ForEach-Object { [double]$_.rss.delta_kb_per_conn })
                cpuAvgPct         = Get-Median ($subset | ForEach-Object { [double]$_.cpu_avg_pct })
                cpuPeakPct        = Get-Median ($subset | ForEach-Object { [double]$_.cpu_peak_pct })
                deliveriesPerSec  = Get-Median ($subset | ForEach-Object { [double]$_.deliveries_per_sec })
                p50Ms             = Get-Median ($subset | ForEach-Object { [double]$_.latency_ms.p50 })
                p95Ms             = Get-Median ($subset | ForEach-Object { [double]$_.latency_ms.p95 })
                p99Ms             = Get-Median ($subset | ForEach-Object { [double]$_.latency_ms.p99 })
                maxMs             = Get-Median ($subset | ForEach-Object { [double]$_.latency_ms.max })
            })
        }
    }

    $summaryDoc = [PSCustomObject]@{
        testedAt    = $testedAt
        runsPerCell = $Runs
        machine     = [PSCustomObject]@{
            cpu          = $cpuName
            hostRamGb    = $hostRamGb
            dockerVer    = $dockerVer
            wsl2RamGb    = $dockerMemGb
            wsl2Cpus     = [int]$dockerCpus
            containerCap = "1.0 CPU, 512 MB RAM, nofile 65536"
        }
        results     = $summaryRows
    }
    $summaryDoc | ConvertTo-Json -Depth 6 | Set-Content -Path $summaryPath -Encoding UTF8

    # Generate docs/BENCHMARKS.md
    $md = New-Object System.Collections.Generic.List[string]
    $md.Add("# EdgeCast Benchmarks — Rust Edge vs Node.js ``ws``")
    $md.Add("")
    $md.Add("Head-to-head reproducible benchmarks comparing EdgeCast's **Rust WebSocket Hub** (``crates/edge``, ``tokio`` + ``axum 0.8``, release build) against a fair **Node.js 22 ``ws`` baseline** (``bench/node-ws-baseline``) implementing the exact same JSON protocol, local HS256 JWT verification, serialize-once fan-out, 50-message room ring buffer, and 2 s coalesced viewer counts.")
    $md.Add("")
    $md.Add("## Environment & Methodology")
    $md.Add("")
    $md.Add("- **Date:** $testedAt")
    $md.Add("- **Host:** $cpuName · $hostRamGb GB RAM · Windows + Docker Desktop $dockerVer (WSL2 Linux VM: $dockerCpus vCPU, $dockerMemGb GB RAM)")
    $md.Add("- **Identical container limits (both targets):** ``cpus: 1.0``, ``mem_limit: 512m``, ``ulimits.nofile: 65536`` (``docker-compose.bench.yml``)")
    $md.Add("- **Load generator:** Rust ``crates/loadgen`` running **inside the same Docker bridge network** (avoids Windows host ephemeral-port limits and loopback overhead; sender and receiver share the exact same container wall clock for zero-skew latency measurement via ``HdrHistogram``).")
    $md.Add("- **Clean runs:** Each target container is cold-restarted before every run; each scenario runs **$Runs iterations** and reports the **median**.")
    $md.Add("- **Reproduce:** ``npm.cmd run bench`` (or ``powershell -File scripts/bench/run-bench.ps1``)")
    $md.Add("")
    $md.Add("## Summary Comparison (Median of $Runs Runs)")
    $md.Add("")
    $md.Add("| Scenario | Target | Connected | Steady RSS | RAM / Conn (Delta) | Avg CPU | Deliveries/s | p50 | p95 | p99 |")
    $md.Add("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")

    foreach ($r in $summaryRows) {
        $latP50 = if ($r.deliveriesPerSec -gt 0) { "$($r.p50Ms) ms" } else { "—" }
        $latP95 = if ($r.deliveriesPerSec -gt 0) { "$($r.p95Ms) ms" } else { "—" }
        $latP99 = if ($r.deliveriesPerSec -gt 0) { "$($r.p99Ms) ms" } else { "—" }
        $deliv = if ($r.deliveriesPerSec -gt 0) { "{0:N0}/s" -f $r.deliveriesPerSec } else { "0" }
        $md.Add("| ``$($r.scenario)`` | $($r.targetLabel) | $($r.connectedMedian)/$($r.connectionsTarget) | **$($r.rssSteadyMb) MB** | $($r.kbPerConn) KB ($($r.deltaKbPerConn) KB) | $($r.cpuAvgPct)% | $deliv | $latP50 | $latP95 | **$latP99** |")
    }

    $md.Add("")
    $md.Add("## Scenario Highlights")
    $md.Add("")
    foreach ($sc in $scenarios) {
        $rustRow = $summaryRows | Where-Object { $_.scenario -eq $sc.name -and $_.target -eq "rust" }
        $nodeRow = $summaryRows | Where-Object { $_.scenario -eq $sc.name -and $_.target -eq "node" }
        $ramRatio = if ($rustRow.rssSteadyMb -gt 0) { [math]::Round($nodeRow.rssSteadyMb / $rustRow.rssSteadyMb, 2) } else { 0 }
        $md.Add("### ``$($sc.name)`` — $($sc.desc)")
        $md.Add("- **Memory:** Rust used **$($rustRow.rssSteadyMb) MB** RSS ($($rustRow.kbPerConn) KB/conn, delta $($rustRow.deltaKbPerConn) KB/conn) vs Node.js **$($nodeRow.rssSteadyMb) MB** RSS ($($nodeRow.kbPerConn) KB/conn, delta $($nodeRow.deltaKbPerConn) KB/conn) → **${ramRatio}× lower total RSS**.")
        if ($rustRow.deliveriesPerSec -gt 0) {
            $p99Ratio = if ($rustRow.p99Ms -gt 0) { [math]::Round($nodeRow.p99Ms / $rustRow.p99Ms, 2) } else { 0 }
            $md.Add("- **Tail Latency (p99):** Rust **$($rustRow.p99Ms) ms** (p50 $($rustRow.p50Ms) ms) vs Node.js **$($nodeRow.p99Ms) ms** (p50 $($nodeRow.p50Ms) ms) → **${p99Ratio}× lower p99 latency** at ~$([math]::Round($rustRow.deliveriesPerSec)) deliveries/s.")
            $md.Add("- **CPU & Stability:** Rust avg **$($rustRow.cpuAvgPct)%** CPU ($($rustRow.disconnectsTotal) drops) vs Node.js avg **$($nodeRow.cpuAvgPct)%** CPU ($($nodeRow.disconnectsTotal) drops).")
        } else {
            $md.Add("- **Baseline RSS (0 connections):** Rust $($rustRow.rssBaselineMb) MB vs Node.js $($nodeRow.rssBaselineMb) MB.")
        }
        $md.Add("")
    }

    $md.Add("## Additional Verified Pipeline Metrics")
    $md.Add("")
    $md.Add("| Measurement | Result | Source |")
    $md.Add("|---|---|---|")
    $md.Add("| **LL-HLS live playback latency** | **~1.4 s** (1 s segments / 200 ms parts, ``hls.js`` low-latency mode) | M5 Playwright E2E (``scripts/e2e-web.ps1``) |")
    $md.Add("| **Live key-rotation RTMP kick** | **196 ms** end-to-end (~4 ms Rust → MediaMTX kick) | M2 E2E (``scripts/e2e-ingest.ps1``) |")
    $md.Add("| **Ingest / HLS egress measurement accuracy** | **+4.2%** vs configured 2,628 kbps; **2.86×** egress with 3 HLS viewers | M4 E2E (``scripts/e2e-telemetry.ps1``) |")
    $md.Add("")
    $md.Add("## Caveats & WSL2 Limits")
    $md.Add("")
    $md.Add("- Benchmarks run on a single developer machine inside Docker Desktop (WSL2 Linux VM) with ``loadgen`` sharing host CPU cores with the target container (though the target container is strictly cgroup-capped at ``1.0 CPU`` and ``512 MB RAM``).")
    $md.Add("- ``perMessageDeflate`` is disabled on both Rust and Node.js so neither spends CPU on per-frame zlib compression; both serialize each broadcast JSON payload **once** before fanning out to room subscribers.")
    $md.Add("- Raw per-run JSON files are written to ``bench/results/raw/`` (gitignored) and the curated median dataset is committed at [``bench/results/summary.json``](../bench/results/summary.json).")

    $md -join "`n" | Set-Content -Path $benchDocPath -Encoding UTF8
    Write-Host "`nBenchmark complete! Wrote $summaryPath and $benchDocPath" -ForegroundColor Green
}
finally {
    $ErrorActionPreference = "Continue"
    docker compose -f $composeFile down 2>&1 | Out-Null
}
