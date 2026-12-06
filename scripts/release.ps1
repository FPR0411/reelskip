<#
.SYNOPSIS
    一键发布 ReelSkip 新版本：打包扩展、构建官网、创建 GitHub Release 并上传全部资产。

.DESCRIPTION
    这是「推送更新」的服务端脚本，只给维护者用。它依次完成：
      1. 从 extension/manifest.json 读取版本号；
      2. npm run pack 生成带版本号的扩展 ZIP，并额外打一份稳定命名的 reelskip-extension.zip；
      3. 构建官网并打成 site ZIP；
      4. 用固定私钥把带版本号的 ZIP 打成 CRX3（可选，找不到私钥就跳过）；
      5. 在 GitHub 创建（或复用）v<版本> 的 Release，上传四个资产：
         reelskip-extension.zip（更新通道固定用它）、带版本号的 ZIP、site ZIP、CRX。
    用户侧的更新脚本 scripts/update-extension.ps1 只认 reelskip-extension.zip，所以每次发版都要带上它。

.PARAMETER Notes
    Release 正文的 Markdown 文件（UTF-8）。写成给人看的发布说明，别放内部工程流水账。

.PARAMETER Token
    GitHub 令牌。省略时依次尝试 $env:REELSKIP_GH_TOKEN、仓库内 .tmp/gh-token.txt。

.PARAMETER Repo
    GitHub 仓库 owner/name，默认 FPR0411/reelskip。

.PARAMETER Prerelease
    标记为预发布（默认是）。

.PARAMETER CrxKey
    CRX3 私钥路径。省略时依次尝试 $env:REELSKIP_CRX_KEY、仓库内 .tmp/crx-key.pem。
    同一个扩展 ID 需要同一把私钥，所以这把钥匙要长期保存，不要提交到仓库。
#>
param(
    [Parameter(Mandatory = $true)][string]$Notes,
    [string]$Token = "",
    [string]$Repo = "FPR0411/reelskip",
    [string]$CrxKey = "",
    [switch]$Prerelease = $true
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    if (-not (Test-Path -LiteralPath $Notes)) { throw "找不到发布说明文件：$Notes" }
    $tokenValue = if ($Token) { $Token.Trim() } elseif ($env:REELSKIP_GH_TOKEN) { $env:REELSKIP_GH_TOKEN.Trim() } elseif (Test-Path -LiteralPath ".tmp\gh-token.txt") { (Get-Content -LiteralPath ".tmp\gh-token.txt" -Raw).Trim() } else { "" }
    if (-not $tokenValue) { throw "需要 GitHub 令牌：设置 REELSKIP_GH_TOKEN 或放入 .tmp/gh-token.txt。" }

    $manifest = Get-Content -LiteralPath "extension\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $version = $manifest.version
    $tag = "v$version"
    Write-Output "发布版本：$version（标签 $tag）"

    # 1. 打包扩展（内部会跑 npm run verify）
    $packOutput = & "$PSScriptRoot\package-extension.ps1" 2>&1 | Out-String
    Write-Output $packOutput
    $archiveLine = ($packOutput -split "`n" | Where-Object { $_ -match '^Archive:\s*(.+)$' } | Select-Object -Last 1)
    if (-not $archiveLine) { throw "没有从打包输出里解析出 ZIP 路径。" }
    $versionedZip = ($archiveLine -replace '^Archive:\s*', '').Trim()

    # 2. 稳定命名的扩展包（更新通道固定用它）
    # The writer refuses to overwrite, so clear the previous build first: a rerun
    # after a failed upload has to rebuild the same stable name.
    $stableZip = Join-Path $projectRoot "dist\reelskip-extension.zip"
    if (Test-Path -LiteralPath $stableZip) { Remove-Item -LiteralPath $stableZip -Force }
    & "$PSScriptRoot\write-extension-zip.ps1" -ExtensionRoot (Join-Path $projectRoot "extension") -ArchivePath $stableZip

    # 3. 构建官网并打成 site ZIP
    $siteJson = & node "scripts\build-site.js" $versionedZip | Out-String
    Write-Output $siteJson
    $siteZip = Join-Path $projectRoot "dist\reelskip-$version-site.zip"
    if (Test-Path -LiteralPath $siteZip) { Remove-Item -LiteralPath $siteZip -Force }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $projectRoot ".tmp\site-build\site"), $siteZip)

    # 4. 打成 CRX3（找不到私钥就跳过，不阻断发布）
    $crxPath = $null
    $crxKeyPath = if ($CrxKey) { $CrxKey } elseif ($env:REELSKIP_CRX_KEY) { $env:REELSKIP_CRX_KEY } elseif (Test-Path -LiteralPath ".tmp\crx-key.pem") { Join-Path $projectRoot ".tmp\crx-key.pem" } else { "" }
    if ($crxKeyPath) {
        $crxPath = Join-Path $projectRoot "dist\reelskip-$version.crx"
        $crxJson = & node "scripts\make-crx.mjs" $versionedZip $crxPath $crxKeyPath | Out-String
        Write-Output $crxJson
    } else {
        Write-Warning "没有找到 CRX 私钥，本次跳过 CRX 资产。"
    }

    # 5. 创建或复用 Release
    $headers = @{ "Authorization" = "token $tokenValue"; "User-Agent" = "reelskip-release" }
    $existing = $null
    try {
        $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/$tag" -Headers $headers -Method Get
    } catch {
        $existing = $null
    }
    # Get-Content -Raw attaches PSPath notes properties, and ConvertTo-Json then
    # serialises the note as an object instead of a string, so read the bytes
    # directly to keep the payload a plain UTF-8 string.
    $notesPath = if ([System.IO.Path]::IsPathRooted($Notes)) { $Notes } else { Join-Path $projectRoot $Notes }
    $body = [System.IO.File]::ReadAllText($notesPath, [System.Text.UTF8Encoding]::new($false))
    $payload = @{ tag_name = $tag; name = "ReelSkip $version"; body = $body; prerelease = [bool]$Prerelease; draft = $false } | ConvertTo-Json -Depth 5
    $payloadFile = Join-Path $env:TEMP "reelskip-release-payload.json"
    [System.IO.File]::WriteAllText($payloadFile, $payload, [System.Text.UTF8Encoding]::new($false))

    if ($existing) {
        Write-Output "Release $tag 已存在（id $($existing.id)），更新正文。"
        $releaseId = $existing.id
        curl.exe -s -X PATCH -H "Authorization: token $tokenValue" -H "User-Agent: reelskip-release" -H "Content-Type: application/json" --data-binary "@$payloadFile" "https://api.github.com/repos/$Repo/releases/$releaseId" -o NUL -w "PATCH %{http_code}`n"
        foreach ($asset in @($existing.assets)) {
            curl.exe -s -X DELETE -H "Authorization: token $tokenValue" -H "User-Agent: reelskip-release" "https://api.github.com/repos/$Repo/releases/assets/$($asset.id)" -o NUL -w "DELETE %{http_code}`n"
        }
    } else {
        $created = curl.exe -s -X POST -H "Authorization: token $tokenValue" -H "User-Agent: reelskip-release" -H "Content-Type: application/json" --data-binary "@$payloadFile" "https://api.github.com/repos/$Repo/releases" -o (Join-Path $env:TEMP "reelskip-release-created.json") -w "%{http_code}"
        Write-Output "创建 Release：HTTP $created"
        $releaseId = (Get-Content -LiteralPath (Join-Path $env:TEMP "reelskip-release-created.json") -Raw | ConvertFrom-Json).id
    }
    if (-not $releaseId) { throw "没有拿到 Release id。" }

    # 6. 上传资产
    $uploads = @(
        @{ File = $stableZip; Name = "reelskip-extension.zip"; Type = "application/zip" },
        @{ File = $versionedZip; Name = (Split-Path -Leaf $versionedZip); Type = "application/zip" },
        @{ File = $siteZip; Name = "reelskip-$version-site.zip"; Type = "application/zip" }
    )
    if ($crxPath) {
        $uploads += @{ File = $crxPath; Name = "reelskip-$version.crx"; Type = "application/x-chrome-extension" }
    }
    foreach ($item in $uploads) {
        $code = curl.exe -s -X POST -H "Authorization: token $tokenValue" -H "User-Agent: reelskip-release" -H "Content-Type: $($item.Type)" --data-binary "@$($item.File)" "https://uploads.github.com/repos/$Repo/releases/$releaseId/assets?name=$($item.Name)" -o NUL -w "%{http_code}"
        Write-Output "上传 $($item.Name)：HTTP $code"
    }
    Write-Output "完成：https://github.com/$Repo/releases/tag/$tag"
} finally { Pop-Location }
