[CmdletBinding(SupportsShouldProcess)]
param([Parameter(Mandatory)][string]$HomePath)
$ErrorActionPreference = 'Stop'
$homeFull = Convert-Path -LiteralPath $HomePath
$manifestPath = Join-Path $homeFull 'native-host.json'
$name = 'org.thunderbird_cli_safe.host'
$manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
$launcher = Join-Path $homeFull 'native-host.cmd'
if ($manifest.name -cne $name -or $manifest.type -cne 'stdio' -or $manifest.path -ine $launcher -or
    @($manifest.allowed_extensions).Count -ne 1 -or $manifest.allowed_extensions[0] -cne 'tb-safe@local.invalid' -or
    -not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'Unexpected native manifest; run setup first' }
$keyPath = "HKCU:\Software\Mozilla\NativeMessagingHosts\$name"
if (Test-Path -LiteralPath $keyPath) {
  $current = (Get-Item -LiteralPath $keyPath).GetValue('')
  if ($current -eq $manifestPath) { 'Already registered'; return }
  throw 'Refusing to replace an existing registration'
}
if ($PSCmdlet.ShouldProcess($keyPath, 'Register Thunderbird CLI Safe host for this Windows user')) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Mozilla\NativeMessagingHosts\$name")
  try {
    $current = $key.GetValue('')
    if ($null -ne $current -and $current -ne $manifestPath) { throw 'Refusing to replace an existing registration' }
    $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String)
  } finally { $key.Dispose() }
  'Registered; no extension installed.'
}
