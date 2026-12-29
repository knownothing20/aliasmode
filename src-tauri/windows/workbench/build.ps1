# Windows only. Compile with the .NET Framework included with Windows 10/11.
[CmdletBinding()]
param([switch]$Smoke, [switch]$Bundle,
      [ValidateSet("x86_64-pc-windows-msvc","x86_64-pc-windows-gnu")]
      [string]$Triple = "x86_64-pc-windows-msvc")
$ErrorActionPreference = "Stop"
$tauri = (Resolve-Path "$PSScriptRoot\..\..").Path
$source = Get-Content -LiteralPath "$tauri\..\aliasmode-chromium.ts" -Raw
$version = [regex]::Match($source,'(?s)const PINS = \{\s+windows: \{[^}]+version: "([0-9.]+)"').Groups[1].Value
$release = [regex]::Match($source,'const OWN_RELEASE = "([a-z0-9.]+)"').Groups[1].Value
$hash = [regex]::Match($source,'(?s)const PINS = \{\s+windows: \{[^}]+executableSha256: "([a-f0-9]{64})"').Groups[1].Value
if (!$version -or !$release -or !$hash) { throw 'Cannot resolve AliasMode Chromium pin' }
$dest = "$tauri\..\dist"
$name = "aliasmode-workbench.exe"
if ($Bundle) { $dest = "$tauri\binaries"; $name = "aliasmode-workbench-$Triple.exe" }
$target = "winexe"
$main = "Program"
$parts = @("$PSScriptRoot\Browser.cs","$PSScriptRoot\Workbench.cs","$PSScriptRoot\Managed.cs")
$parts += "$PSScriptRoot\StripButton.cs"
if ($Smoke) {
    $dest = "$tauri\target\workbench-test"
    $target = "exe"
    $name = "workbench-test.exe"
    $main = "Smoke"
    $parts += "$PSScriptRoot\Smoke.cs"
}
$dest = [IO.Directory]::CreateDirectory($dest).FullName
$build = [IO.Directory]::CreateDirectory("$tauri\target\workbench-$main").FullName
$pin = "$build\RuntimePin.cs"
$code = 'namespace AliasMode.Workbench { static class RuntimePin { public const string Directory = "chromium-' + $version + '-' + $release + '"; public const string Sha256 = "' + $hash + '"; } }'
[IO.File]::WriteAllText($pin,$code)
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /optimize+ /codepage:65001 "/target:$target" "/main:AliasMode.Workbench.$main" "/win32icon:$tauri\icons\icon.ico" "/win32manifest:$PSScriptRoot\Workbench.manifest" "/out:$dest\$name" /r:System.Management.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll $pin @parts
if ($LASTEXITCODE -ne 0) { throw 'Workbench compilation failed' }
Write-Output "$dest\$name"
