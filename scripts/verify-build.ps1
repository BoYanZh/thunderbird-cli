$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
$basePermissions = @('accountsRead', 'messagesRead', 'nativeMessaging', 'storage')
$baseFiles = @('LICENSE', 'manifest.json', 'app.mjs', 'schema.mjs', 'queries.mjs', 'query-args.mjs', 'ui.css', 'options/options.html', 'options/options.mjs')
$editions = @(
  @{ File = 'thunderbird-cli.xpi'; Entry = 'background-draft.mjs'; ExtraPermissions = @('messagesImport'); ExtraFiles = @('drafts.mjs'); Review = $false },
  @{ File = 'thunderbird-cli-readonly.xpi'; Entry = 'background-readonly.mjs'; ExtraPermissions = @(); ExtraFiles = @(); Review = $false },
  @{ File = 'thunderbird-cli-experimental.xpi'; Entry = 'background.mjs'; ExtraPermissions = @('compose', 'compose.save', 'compose.send'); ExtraFiles = @('outbox.mjs', 'review/review.html', 'review/review.mjs'); Review = $true }
)
function Assert-ExactList($Actual, $Expected, $Message) {
  if (($Actual | Sort-Object -CaseSensitive | ConvertTo-Json -AsArray -Compress) -cne
      ($Expected | Sort-Object -CaseSensitive | ConvertTo-Json -AsArray -Compress)) { throw $Message }
}
foreach ($edition in $editions) {
  $file = $edition.File
  $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $root "dist/$file"))
  try {
    Assert-ExactList $zip.Entries.FullName ($baseFiles + $edition.Entry + $edition.ExtraFiles) "$file has unexpected or missing entries"
    $reader = [IO.StreamReader]::new($zip.GetEntry('manifest.json').Open())
    try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json -AsHashtable }
    finally { $reader.Dispose() }
    Assert-ExactList $manifest.permissions ($basePermissions + $edition.ExtraPermissions) "$file has unexpected or missing permissions"
    Assert-ExactList $manifest.background.scripts @($edition.Entry) "$file has an unexpected background entrypoint"
    if ($manifest.Contains('optional_permissions') -or $manifest.Contains('browser_action') -ne $edition.Review -or
        $manifest.manifest_version -ne 2 -or $manifest.version -cne $version -or
        $manifest.browser_specific_settings.gecko.id -cne 'tb@local.invalid' -or
        $manifest.background.type -cne 'module') { throw "$file has unexpected manifest metadata" }
    "$file verified ($version)"
  } finally { $zip.Dispose() }
}
