<#
.SYNOPSIS
    首次安装 ReelSkip：从 GitHub Releases 下载最新的扩展包，解压到一个固定的安装目录。

.DESCRIPTION
    这是「加载已解压的扩展程序」方式的配套脚本，只负责把文件放好；
    装好后仍需在浏览器扩展页手动「加载已解压的扩展程序」，指向脚本打印出的目录。
    之后升级请改用 scripts/update-extension.ps1，它会在原目录上覆盖更新。

.PARAMETER InstallDir
    安装目标目录（会自动创建）。默认指向本机 Tabbit 的安装目录。

.PARAMETER Repo
    GitHub 仓库 owner/name，默认 FPR0411/reelskip。

.PARAMETER AssetName
    Release 中稳定命名的扩展包资产，默认 reelskip-extension.zip。

.PARAMETER Token
    GitHub 访问令牌。省略时依次尝试 $env:REELSKIP_GH_TOKEN、仓库内 .tmp/gh-token.txt、匿名。
#>
param(
    [string]$InstallDir = "$env:LOCALAPPDATA\Tabbit\InstalledExtensions\biliskip-extension",
    [string]$Repo = "FPR0411/reelskip",
    [string]$AssetName = "reelskip-extension.zip",
    [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot

function Resolve-Token {
    param([string]$Explicit, [string]$Root)
    if ($Explicit) { return $Explicit.Trim() }
    if ($env:REELSKIP_GH_TOKEN) { return $env:REELSKIP_GH_TOKEN.Trim() }
    $candidate = Join-Path $Root ".tmp\gh-token.txt"
    if (Test-Path -LiteralPath $candidate) {
        return (Get-Content -LiteralPath $candidate -Raw).Trim()
    }
    return ""
}

$tokenValue = Resolve-Token -Explicit $Token -Root $projectRoot
$headers = @{ "User-Agent" = "reelskip-installer" }
if ($tokenValue) { $headers["Authorization"] = "token $tokenValue" }

$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases" -Headers $headers -Method Get
$target = $null
foreach ($release in $releases) {
    $asset = @($release.assets | Where-Object { $_.name -eq $AssetName }) | Select-Object -First 1
    if ($asset) {
        $target = [pscustomobject]@{ Release = $release; Asset = $asset }
        break
    }
}
if (-not $target) { throw "最近的 Release 里没有名为 $AssetName 的资产。" }

if (Test-Path -LiteralPath $InstallDir) {
    throw "安装目录已存在：$InstallDir。升级请用 scripts/update-extension.ps1。"
}

$tempRoot = Join-Path $env:TEMP ("reelskip-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
try {
    $zipPath = Join-Path $tempRoot $AssetName
    # 私有仓库的 browser_download_url 需要登录 Cookie，改用 API 资产端点 + octet-stream 才能带令牌下载。
    $downloadUrl = "https://api.github.com/repos/$Repo/releases/assets/$($target.Asset.id)"
    $downloadHeaders = @{ "User-Agent" = "reelskip-installer"; Accept = "application/octet-stream" }
    if ($tokenValue) { $downloadHeaders["Authorization"] = "token $tokenValue" }
    Invoke-WebRequest -Uri $downloadUrl -Headers $downloadHeaders -OutFile $zipPath -UseBasicParsing -MaximumRedirection 10

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        if ($null -eq $zip.GetEntry("manifest.json")) { throw "下载的扩展包缺少 manifest.json。" }
    } finally { $zip.Dispose() }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $InstallDir)
    $manifest = Get-Content -LiteralPath (Join-Path $InstallDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    Write-Output "已安装 $($manifest.version)（$($target.Release.tag_name)）：$InstallDir"
    Write-Output "下一步：在浏览器打开 chrome://extensions，开启开发者模式，点「加载已解压的扩展程序」，选择上面的目录。"
} finally {
    if (Test-Path -LiteralPath $tempRoot) { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
