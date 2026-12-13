<#
.SYNOPSIS
    从 GitHub Releases 拉取最新的 ReelSkip 扩展包，更新本地「已解压」安装目录。

.DESCRIPTION
    适用于以「加载已解压的扩展程序」方式安装的场景（Tabbit / Chrome 都是这条路）。
    脚本依次完成：
      1. 读取指定仓库的 Release 列表（含预发布），找到稳定命名的 reelskip-extension.zip 资产；
      2. 核对 GitHub SHA-256，检查清单和版本，拒绝降级；
      3. 同盘暂存后备份旧目录并切换，切换失败尝试恢复；
      4. 打印更新前后的版本号，并提示到扩展管理页点「重新加载」。
    公开仓库可匿名下载；私有仓库需要只读令牌，按下方顺序解析。

.PARAMETER InstallDir
    已解压扩展的安装目录（内含 manifest.json）。默认指向本机 Tabbit 的安装目录。

.PARAMETER Repo
    GitHub 仓库 owner/name，默认 FPR0411/reelskip。

.PARAMETER AssetName
    Release 中稳定命名的扩展包资产，默认 reelskip-extension.zip。

.PARAMETER Token
    GitHub 访问令牌。省略时依次尝试 $env:REELSKIP_GH_TOKEN、仓库内 .tmp/gh-token.txt、匿名。

.PARAMETER DryRun
    只检查并报告可更新的版本，不下载、不修改文件。
#>
param(
    [string]$InstallDir = "$env:LOCALAPPDATA\Tabbit\InstalledExtensions\biliskip-extension",
    [string]$Repo = "FPR0411/reelskip",
    [string]$AssetName = "reelskip-extension.zip",
    [string]$Token = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot 'extension-package.ps1')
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

function Get-Headers {
    param([string]$TokenValue)
    $headers = @{ "User-Agent" = "reelskip-updater" }
    if ($TokenValue) { $headers["Authorization"] = "token $TokenValue" }
    return $headers
}

$tokenValue = Resolve-Token -Explicit $Token -Root $projectRoot
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases" -Headers (Get-Headers -TokenValue $tokenValue) -Method Get
if (-not $releases) { throw "没有找到任何 Release。" }

$target = $null
# GitHub can list an older version tag before a newer hotfix.
$published = $releases | Where-Object { -not $_.draft -and $_.published_at } |
    Sort-Object { [DateTimeOffset]$_.published_at } -Descending
foreach ($release in $published) {
    $asset = @($release.assets | Where-Object { $_.name -eq $AssetName }) | Select-Object -First 1
    if ($asset) {
        $target = [pscustomobject]@{ Release = $release; Asset = $asset }
        break
    }
}
if (-not $target) { throw "最近的 Release 里没有名为 $AssetName 的资产。" }

$currentVersion = if (Test-Path -LiteralPath $InstallDir) { Get-ReelSkipVersion $InstallDir }
$releaseTag = $target.Release.tag_name
Write-Output "最新版本：$releaseTag（资产 $AssetName，$($target.Asset.size) 字节）"
Write-Output "当前安装：$(if ($currentVersion) { $currentVersion } else { '（未安装）' })"
if ($DryRun) {
    Write-Output "DryRun：未下载、未修改。"
    return
}

$tempRoot = Join-Path $env:TEMP ("reelskip-update-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
try {
    $zipPath = Join-Path $tempRoot 'extension.zip'
    # 私有仓库的 browser_download_url 需要登录 Cookie，改用 API 资产端点 + octet-stream 才能带令牌下载。
    $downloadUrl = "https://api.github.com/repos/$Repo/releases/assets/$($target.Asset.id)"
    $downloadHeaders = @{ "User-Agent" = "reelskip-updater"; Accept = "application/octet-stream" }
    if ($tokenValue) { $downloadHeaders["Authorization"] = "token $tokenValue" }
    Invoke-WebRequest -Uri $downloadUrl -Headers $downloadHeaders -OutFile $zipPath -UseBasicParsing -MaximumRedirection 10

    $staging = Join-Path $tempRoot 'staging'
    $newVersion = Expand-ReelSkipPackage -ZipPath $zipPath -Digest $target.Asset.digest -Staging $staging
    Publish-ReelSkipDirectory -Staging $staging -InstallDir $InstallDir -Version $newVersion -Update
    Write-Output "已更新到 $newVersion：$InstallDir"
    Write-Output "下一步：打开扩展管理页（chrome://extensions 或 Tabbit 的扩展页），点击 ReelSkip 的「重新加载」，再刷新视频页。"
} finally {
    if (Test-Path -LiteralPath $tempRoot) { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
