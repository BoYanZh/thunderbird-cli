[CmdletBinding()]
param([switch]$ReadOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$extension = Join-Path $root 'extension'
$dist = Join-Path $root 'dist'
$artifact = Join-Path $dist ($ReadOnly ? 'thunderbird-cli-safe-readonly.xpi' : 'thunderbird-cli-safe.xpi')
$manifest = Get-Content -Raw -LiteralPath (Join-Path $extension 'manifest.json') | ConvertFrom-Json
if ($manifest.browser_specific_settings.gecko.id -ne 'tb-safe@local.invalid') { throw 'Wrong extension ID' }
if (-not (Test-Path -LiteralPath $dist -PathType Container)) { $null = New-Item -ItemType Directory -Path $dist }
$files = @('manifest.json', 'app.mjs', 'schema.mjs', 'ui.css', 'options/options.html', 'options/options.mjs')
if ($ReadOnly) {
  $manifest.name = 'Thunderbird CLI Safe (Read Only)'
  $manifest.description = 'Local read-only CLI for explicitly selected Thunderbird accounts.'
  $manifest.permissions = @('accountsRead', 'messagesRead', 'nativeMessaging', 'storage')
  $manifest.background.scripts = @('background-readonly.mjs')
  $manifest.PSObject.Properties.Remove('browser_action')
  $files += 'background-readonly.mjs'
} else {
  $files += @('background.mjs', 'outbox.mjs', 'review/review.html', 'review/review.mjs')
}
$temp = Join-Path $dist ('.build-' + [guid]::NewGuid().ToString('N'))
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($temp, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($entry in $files) {
      if ($ReadOnly -and $entry -eq 'manifest.json') {
        $writer = [IO.StreamWriter]::new($zip.CreateEntry($entry).Open())
        try { $writer.Write(($manifest | ConvertTo-Json -Depth 10)) } finally { $writer.Dispose() }
      } else {
        $null = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $extension $entry), $entry)
      }
    }
    $null = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $root 'LICENSE'), 'LICENSE')
  } finally { $zip.Dispose() }
  [IO.File]::Move($temp, $artifact, $true)
} finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
Get-FileHash -LiteralPath $artifact -Algorithm SHA256 | Select-Object Path, Hash
