[CmdletBinding(DefaultParameterSetName = 'Stable')]
param(
  [Parameter(ParameterSetName = 'ReadOnly')][switch]$ReadOnly,
  [Parameter(ParameterSetName = 'Experimental')][switch]$Experimental
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$extension = Join-Path $root 'extension'
$dist = Join-Path $root 'dist'
$suffix = $ReadOnly ? '-readonly' : ($Experimental ? '-experimental' : '')
$artifact = Join-Path $dist "thunderbird-cli$suffix.xpi"
$manifest = Get-Content -Raw -LiteralPath (Join-Path $extension 'manifest.json') | ConvertFrom-Json
if ($manifest.browser_specific_settings.gecko.id -ne 'tb@local.invalid') { throw 'Wrong extension ID' }
if (-not (Test-Path -LiteralPath $dist -PathType Container)) { $null = New-Item -ItemType Directory -Path $dist }
$files = @('manifest.json', 'app.mjs', 'schema.mjs', 'queries.mjs', 'query-args.mjs', 'ui.css', 'options/options.html', 'options/options.mjs')
if ($ReadOnly) {
  $manifest.name = 'Thunderbird CLI (Read Only)'
  $manifest.description = 'Local read-only CLI for explicitly selected Thunderbird accounts.'
  $manifest.permissions = @('accountsRead', 'messagesRead', 'nativeMessaging', 'storage')
  $manifest.background.scripts = @('background-readonly.mjs')
  $manifest.PSObject.Properties.Remove('browser_action')
  $files += 'background-readonly.mjs'
} elseif ($Experimental) {
  $files += @('background.mjs', 'outbox.mjs', 'review/review.html', 'review/review.mjs')
} else {
  $manifest.name = 'Thunderbird CLI'
  $manifest.description = 'Local CLI for reading mail and saving drafts in explicitly selected folders.'
  $manifest.permissions = @('accountsRead', 'messagesRead', 'messagesImport', 'nativeMessaging', 'storage')
  $manifest.background.scripts = @('background-draft.mjs')
  $manifest.PSObject.Properties.Remove('browser_action')
  $files += @('background-draft.mjs', 'drafts.mjs')
}
$temp = Join-Path $dist ('.build-' + [guid]::NewGuid().ToString('N'))
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($temp, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($entry in $files) {
      if ($entry -eq 'manifest.json') {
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
