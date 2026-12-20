param(
    [switch]$All,
    [switch]$Yes,
    [switch]$Help,
    [string]$Out = "",
    [Parameter(Position = 0, ValueFromRemainingArguments = $true)]
    [string[]]$InputPath
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
    Write-Host '本地音乐 - 批量转码（Windows PowerShell 脚本）' -ForegroundColor Cyan
    Write-Host ''
    Write-Host '把要转码的文件夹拖到「批量转码.cmd」上，或者直接双击它再选择文件夹。'
    Write-Host ''
    Write-Host '默认只转换播放器不能直接播放的格式：.wma .ape .aiff .aif .wv'
    Write-Host '全部转成 FLAC，保存到所选文件夹下的「转码输出」子文件夹，保留原来的目录结构。'
    Write-Host '不修改、不删除原文件；已经转好的文件再次运行时会跳过。'
    Write-Host ''
    Write-Host '可选参数（在终端里调用本 ps1 时用）：'
    Write-Host '  -All            转换所有音频为 FLAC（不只是不兼容的格式）'
    Write-Host '  -Out <目录>      指定输出目录（默认：所选文件夹\转码输出）'
    Write-Host '  -Yes            不询问确认，直接开始'
    Write-Host '  -Help           显示这份帮助'
}

if ($Help) {
    Show-Usage
    exit 0
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ffmpegCandidates = @(
    (Join-Path $scriptDir 'resources\ffmpeg.exe'),
    (Join-Path $scriptDir '..\resources\ffmpeg.exe'),
    (Join-Path $scriptDir 'vendor\ffmpeg.exe'),
    (Join-Path $scriptDir '..\vendor\ffmpeg.exe'),
    (Join-Path $scriptDir '..\LocalMusic\resources\ffmpeg.exe'),
    (Join-Path $scriptDir '..\..\LocalMusic\resources\ffmpeg.exe'),
    (Join-Path $scriptDir '..\..\local-player\resources\ffmpeg.exe'),
    (Join-Path $scriptDir '..\..\..\vendor\ffmpeg.exe'),
    (Join-Path $scriptDir '..\..\vendor\ffmpeg.exe')
)
$ffmpeg = $null
foreach ($candidate in $ffmpegCandidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $ffmpeg = (Resolve-Path -LiteralPath $candidate).Path
        break
    }
}
if (-not $ffmpeg) {
    # 解压包里「批量转码」与 LocalMusic 目录同级。如果用户改了播放器目录名，
    # 就在发布根目录的兄弟文件夹里再找一遍 resources\ffmpeg.exe。
    $releaseRoot = Split-Path -Parent (Split-Path -Parent $scriptDir)
    try {
        foreach ($dir in @(Get-ChildItem -LiteralPath $releaseRoot -Directory -ErrorAction SilentlyContinue)) {
            $probe = Join-Path $dir.FullName 'resources\ffmpeg.exe'
            if (Test-Path -LiteralPath $probe -PathType Leaf) { $ffmpeg = $probe; break }
        }
    } catch {}
}
if (-not $ffmpeg) {
    Write-Host '找不到 ffmpeg.exe。请确认「批量转码」文件夹和 LocalMusic 文件夹在同一级，并且 LocalMusic\resources\ffmpeg.exe 没有丢。' -ForegroundColor Red
    exit 1
}

if ($InputPath -and $InputPath.Count -gt 0) {
    $candidate = $InputPath[0].Trim('"')
    if (-not (Test-Path -LiteralPath $candidate -PathType Container)) {
        Write-Host '请把要处理的「文件夹」拖到本脚本上，或直接双击本脚本后再选择文件夹。' -ForegroundColor Yellow
        exit 1
    }
    $source = Get-Item -LiteralPath $candidate
} else {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = '选择要批量转码的音乐文件夹'
    $dialog.ShowNewFolderButton = $false
    $music = [Environment]::GetFolderPath('MyMusic')
    if ($music -and (Test-Path -LiteralPath $music)) { $dialog.SelectedPath = $music }
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK -or -not $dialog.SelectedPath) {
        Write-Host '已取消。'
        exit 0
    }
    $source = Get-Item -LiteralPath $dialog.SelectedPath
}

$sourcePath = $source.FullName.TrimEnd('\')
if ([string]::IsNullOrWhiteSpace($Out)) {
    $outDir = Join-Path $sourcePath '转码输出'
} else {
    if ([IO.Path]::IsPathRooted($Out)) { $outDir = [IO.Path]::GetFullPath($Out) }
    else { $outDir = [IO.Path]::GetFullPath((Join-Path (Get-Location) $Out)) }
}
$outDir = $outDir.TrimEnd('\')
$outPrefix = $outDir + '\'

$unsupportedExt = @('.wma', '.ape', '.aiff', '.aif', '.wv')
$allExt = @('.mp3', '.flac', '.wav', '.m4a', '.m4b', '.aac', '.ogg', '.opus', '.wma', '.ape', '.aiff', '.aif', '.wv')
if ($All) {
    $wantedExt = @($allExt | Where-Object { $_ -ne '.flac' })
} else {
    $wantedExt = $unsupportedExt
}

Write-Host ''
Write-Host '本地音乐 - 批量转码' -ForegroundColor Cyan
Write-Host "FFmpeg：$ffmpeg"
Write-Host "来源：$sourcePath"
Write-Host "输出：$outDir"
if ($All) {
    Write-Host '范围：把找到的音频统一转成 FLAC（无损音频会重新编码，可能占用较多磁盘）'
} else {
    Write-Host '范围：只转换播放器不能直接播放的格式（.wma .ape .aiff .aif .wv）→ FLAC'
}
Write-Host '不会修改或删除原文件；输出目录里已经有的 FLAC 会跳过。'
Write-Host ''

try {
    $allFiles = @(Get-ChildItem -LiteralPath $sourcePath -Recurse -File -ErrorAction SilentlyContinue)
} catch {
    Write-Host "读取文件夹失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
$files = @()
foreach ($f in $allFiles) {
    if ($f.FullName.StartsWith($outPrefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($wantedExt -contains $f.Extension.ToLowerInvariant()) { $files += $f }
}
$files = @($files | Sort-Object FullName)

if ($files.Count -eq 0) {
    Write-Host '没有找到需要转码的文件。' -ForegroundColor Yellow
    exit 0
}
Write-Host ("找到 {0} 个待处理文件。" -f $files.Count)
if (-not $Yes) {
    $answer = Read-Host '开始转码？(Y/N)'
    if ($answer -notmatch '^[Yy]') {
        Write-Host '已取消。'
        exit 0
    }
}
try {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
} catch {
    Write-Host "无法创建输出目录：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

$ok = 0
$skipped = 0
$failed = 0
$index = 0
$started = Get-Date
foreach ($file in $files) {
    $index++
    $relative = $file.FullName.Substring($sourcePath.Length).TrimStart('\')
    $dest = Join-Path $outDir ([IO.Path]::ChangeExtension($relative, '.flac'))
    $destDir = Split-Path -Parent $dest
    $prefix = "[{0}/{1}]" -f $index, $files.Count
    $tmp = $null
    try {
        if (-not (Test-Path -LiteralPath $destDir)) {
            New-Item -ItemType Directory -Path $destDir -Force | Out-Null
        }
        if ((Test-Path -LiteralPath $dest) -and ((Get-Item -LiteralPath $dest).Length -gt 0)) {
            Write-Host "$prefix 已存在，跳过：$relative" -ForegroundColor DarkGray
            $skipped++
            continue
        }
        $tmp = "$dest.part.flac"
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        $ffArgs = @('-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', $file.FullName,
                    '-vn', '-map', '0:a:0', '-c:a', 'flac', '-compression_level', '5', '-f', 'flac', $tmp)
        $log = & $ffmpeg @ffArgs 2>&1
        $code = $LASTEXITCODE
        if ($code -eq 0 -and (Test-Path -LiteralPath $tmp) -and ((Get-Item -LiteralPath $tmp).Length -gt 0)) {
            Move-Item -LiteralPath $tmp -Destination $dest -Force
            Write-Host "$prefix 已转码：$relative" -ForegroundColor DarkGray
            $ok++
        } else {
            if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
            $detail = (($log | Select-Object -Last 1) | Out-String).Trim()
            if (-not $detail) { $detail = "ffmpeg 退出码 $code" }
            Write-Host "$prefix 失败：$relative  — $detail" -ForegroundColor Red
            $failed++
        }
    } catch {
        if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        Write-Host "$prefix 失败：$relative  — $($_.Exception.Message)" -ForegroundColor Red
        $failed++
    }
}

$elapsed = [Math]::Round(((Get-Date) - $started).TotalSeconds, 1)
Write-Host ''
Write-Host ("完成：成功 {0} 个，跳过 {1} 个（已有），失败 {2} 个，用时 {3} 秒。" -f $ok, $skipped, $failed, $elapsed) -ForegroundColor Cyan
if ($ok -gt 0 -or $skipped -gt 0) { Write-Host "输出文件夹：$outDir" }
if ($failed -gt 0) { exit 1 }
exit 0
