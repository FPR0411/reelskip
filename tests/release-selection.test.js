import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

for (const action of ["install", "update"]) {
  test(
    `${action} picks the newest published matching ZIP, not the first API result`,
    { skip: process.platform !== "win32" },
    () => {
      // Stub both GitHub calls and stop at the download boundary, before extraction.
      const probe = `
      $ErrorActionPreference = 'Stop'
      function Invoke-RestMethod {
        $name = 'reelskip-extension.zip'
        @(
          @{tag_name='old';published_at='2026-12-07T13:04:38Z';assets=@(@{name=$name;id=1})}
          @{tag_name='site';published_at='2026-12-08T22:00:00Z';assets=@(@{name='site.zip';id=2})}
          @{tag_name='hotfix';published_at='2026-12-07T19:02:00Z';prerelease=$true;assets=@(@{name=$name;id=3})}
          @{tag_name='draft';draft=$true;published_at=$null;assets=@(@{name=$name;id=4})}
        )
      }
      function Invoke-WebRequest { param($Uri) throw ('mock-download:' + $Uri) }
      $dir = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
      try { & ./scripts/${action}-extension.ps1 -Token mock -InstallDir $dir }
      catch {
        if ($_.Exception.Message -notlike 'mock-download:*') { throw }
        Write-Output $_.Exception.Message
      }
    `;
      const result = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(probe, "utf16le").toString("base64"),
        ],
        { encoding: "utf8", stdio: "pipe" },
      );
      assert.match(result, /mock-download:.*\/releases\/assets\/3\s*$/);
    },
  );
}
