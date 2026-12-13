# Shared by the unpacked install and update entry points (Windows PowerShell 5.1+).
function Get-ReelSkipVersion {
    param([string]$Dir)
    $path = Join-Path $Dir 'manifest.json'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Missing ReelSkip manifest.json.' }
    $manifest = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.manifest_version -ne 3 -or $manifest.name -notmatch '^ReelSkip(\s|$)') {
        throw 'Not a ReelSkip MV3 extension.'
    }
    $version = $manifest.version
    if ($version -isnot [string] -or $version -notmatch '\A(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){0,3}\z') {
        throw 'Invalid extension version.'
    }
    $parts = [int[]]($version.Split('.'))
    if (($parts -gt 65535).Count -or -not ($parts -gt 0).Count) { throw 'Invalid extension version range.' }
    return $version
}

function ConvertTo-ReelSkipVersion {
    param([string]$Number)
    # Chrome treats omitted trailing parts as zero, unlike System.Version.
    $parts = @($Number.Split('.')) + @('0', '0', '0')
    return [version]($parts[0..3] -join '.')
}

function Expand-ReelSkipPackage {
    param([string]$ZipPath, [string]$Digest, [string]$Staging)
    if ($Digest -notmatch '\Asha256:[0-9a-f]{64}\z') { throw 'Missing or invalid GitHub SHA-256 digest.' }
    # Both 0.1.6.1 B builds have the same manifest version and display name.
    if ($Digest -eq 'sha256:cf22845fc8debda3197523b670d4ebb1693a88ffe28415dac12c8dd01e4e01fe') {
        throw 'This package is superseded. Use the page-confirmation hotfix or newer.'
    }
    $stream = [System.IO.File]::OpenRead($ZipPath)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
    if ("sha256:$hash" -ne $Digest) { throw 'Downloaded ZIP failed SHA-256 verification.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $Staging)
    $version = Get-ReelSkipVersion $Staging
    $manifest = Get-Content -LiteralPath (Join-Path $Staging 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.background.service_worker -ne 'background.js' -or
        -not (Test-Path -LiteralPath (Join-Path $Staging 'background.js') -PathType Leaf)) {
        throw 'Missing ReelSkip background.js worker.'
    }
    return $version
}

function Publish-ReelSkipDirectory {
    param([string]$Staging, [string]$InstallDir, [string]$Version, [switch]$Update)
    $dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir).TrimEnd('\', '/')
    $parent = Split-Path -Parent $dest
    if (-not $parent -or $dest -eq [IO.Path]::GetPathRoot($dest).TrimEnd('\')) { throw 'Invalid install directory.' }
    $id = [guid]::NewGuid().ToString('N')
    $candidate = Join-Path $parent "reelskip-stage-$id"
    $backup = $null
    # Copy to the destination volume first. Never empty a live installation in place.
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    try {
        Copy-Item -LiteralPath $Staging -Destination $candidate -Recurse -Force -ErrorAction Stop
        if (Test-Path -LiteralPath $dest) {
            if (-not $Update) { throw 'Installation already exists.' }
            if ((Get-Item -LiteralPath $dest -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'Refusing to replace a linked directory.'
            }
            $current = Get-ReelSkipVersion $dest
            if ((ConvertTo-ReelSkipVersion $Version) -lt (ConvertTo-ReelSkipVersion $current)) {
                throw "Blocked extension downgrade: $current -> $Version."
            }
            $backup = "$dest.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')-$id"
            [IO.Directory]::Move($dest, $backup)
        }
        try {
            [IO.Directory]::Move($candidate, $dest)
        } catch {
            if ($backup) { [IO.Directory]::Move($backup, $dest) }
            throw
        }
    } finally {
        if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Recurse -Force }
    }
    if ($backup) { Write-Output "Backup: $backup" }
}
