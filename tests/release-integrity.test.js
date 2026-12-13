import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Run the actual scripts against a local fixture. Both GitHub calls are stubs.
const probe = `
$ErrorActionPreference = 'Stop'
$root = $env:RS_TEST_ROOT
$dir = Join-Path $root 'installed'
$source = Join-Path $root 'source'
$archive = Join-Path $root 'asset.zip'
$action = $env:RS_ACTION
$scenario = $env:RS_CASE
function New-Fixture($folder, $version) {
    New-Item -ItemType Directory -Path $folder | Out-Null
    @{manifest_version=3;name='ReelSkip';version=$version;background=@{service_worker='background.js'}} |
        ConvertTo-Json | Set-Content (Join-Path $folder 'manifest.json') -Encoding UTF8
    'worker' | Set-Content (Join-Path $folder 'background.js')
}
if ($action -eq 'update') {
    New-Fixture $dir '0.1.9.1'
    if ($scenario -eq 'foreign') { Remove-Item (Join-Path $dir 'manifest.json') }
    if ($scenario -eq 'other') { (Get-Content (Join-Path $dir 'manifest.json') -Raw).Replace('ReelSkip','Other') | Set-Content (Join-Path $dir 'manifest.json') }
    'keep' | Set-Content (Join-Path $dir 'original.txt')
}
$version = switch ($scenario) {
    'older' { '0.1.9' }
    'same' { '0.1.9.1' }
    'invalid' { '0.1.99999' }
    default { '0.1.10' }
}
New-Fixture $source $version
if ($scenario -eq 'incomplete') { Remove-Item (Join-Path $source 'background.js') }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($source, $archive)
$sha = [System.Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($archive))).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
# Windows PowerShell spawned by pwsh in CI can lack this cmdlet.
function Get-FileHash { throw 'Get-FileHash unavailable' }
$digest = switch ($scenario) {
    'superseded' { 'sha256:cf22845fc8debda3197523b670d4ebb1693a88ffe28415dac12c8dd01e4e01fe' }
    'corrupt' { 'sha256:' + ('0' * 64) }
    'missing' { '' }
    default { 'sha256:' + $hash }
}
function Invoke-RestMethod {
    @{tag_name='fixture';published_at='2026-12-07T19:02:00Z';assets=@(@{name='reelskip-extension.zip';id=1;digest=$digest})}
}
function Invoke-WebRequest { param($OutFile) Copy-Item -LiteralPath $archive -Destination $OutFile }
$status = 'ok'
try { & "./scripts/$action-extension.ps1" -Token mock -InstallDir $dir | Out-Null }
catch { $status = $_.Exception.Message }
$sentinel = Join-Path $dir 'original.txt'
$installed = Join-Path $dir 'manifest.json'
$installedVersion = $null
if (Test-Path $installed) { $installedVersion = (Get-Content $installed -Raw | ConvertFrom-Json).version }
@{status=$status;exists=(Test-Path $dir);preserved=((Test-Path $sentinel) -and (Get-Content $sentinel) -eq 'keep');
  version=$installedVersion;
  backups=@(Get-ChildItem $root -Filter 'installed.bak-*').Count} | ConvertTo-Json -Compress
`;

for (const action of ["install", "update"]) {
  const cases = {
    missing: /SHA-256/,
    corrupt: /SHA-256/,
    superseded: /superseded/,
    incomplete: /background/,
    invalid: /version/,
    valid: null,
  };
  if (action === "update") {
    Object.assign(cases, {
      older: /downgrade/,
      same: null,
      foreign: /manifest/,
      other: /ReelSkip/,
    });
  }
  for (const [scenario, rejection] of Object.entries(cases)) {
    test(`${action} package: ${scenario}`, { skip: process.platform !== "win32" }, (t) => {
      const root = mkdtempSync(join(tmpdir(), "reelskip-fixture-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const result = JSON.parse(
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(probe, "utf16le").toString("base64"),
          ],
          {
            encoding: "utf8",
            stdio: "pipe",
            env: { ...process.env, RS_TEST_ROOT: root, RS_ACTION: action, RS_CASE: scenario },
          },
        ),
      );
      const updating = action === "update";
      if (rejection) {
        assert.match(result.status, rejection);
        assert.equal(result.exists, updating);
        assert.equal(result.preserved, updating);
        assert.equal(result.backups, 0);
        assert.equal(result.version, updating && scenario !== "foreign" ? "0.1.9.1" : null);
      } else {
        assert.equal(result.status, "ok");
        assert.equal(result.version, scenario === "same" ? "0.1.9.1" : "0.1.10");
        assert.equal(result.backups, updating ? 1 : 0);
      }
    });
  }
}
