param([Parameter(Mandatory)][string]$HomePath, [Parameter(Mandatory)][int]$Port, [Parameter(Mandatory)][string]$NodePath, [Parameter(Mandatory)][string]$HostPath)
$ErrorActionPreference = 'Stop'
if ($Port -lt 1024 -or $Port -gt 65535) { throw 'Invalid port' }
if (Test-Path -LiteralPath $HomePath) { throw 'Refusing to overwrite existing setup directory' }
if ($HomePath -match '[\r\n"%!&|<>^]' -or $NodePath -match '[\r\n"%!&|<>^]' -or $HostPath -match '[\r\n"%!&|<>^]') { throw 'Path contains unsupported launcher characters' }
$parent = Split-Path -Parent $HomePath
if (-not (Test-Path -LiteralPath $parent -PathType Container)) { throw 'Parent directory must already exist' }
$dir = New-Item -ItemType Directory -Path $HomePath
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.SetOwner($sid)
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $dir.FullName -AclObject $acl
$sha = [System.Security.Cryptography.HashAlgorithmName]::SHA256
$padding = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
$caKey = [System.Security.Cryptography.RSA]::Create(3072)
$caReq = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=TB Safe Local CA', $caKey, $sha, $padding)
$caReq.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
$caReq.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign, $true))
$start = [DateTimeOffset]::UtcNow.AddMinutes(-5)
$end = [DateTimeOffset]::UtcNow.AddYears(1)
$ca = $caReq.CreateSelfSigned($start, $end.AddDays(1))
try {
  [IO.File]::WriteAllText((Join-Path $HomePath 'ca.pem'), $ca.ExportCertificatePem())
  foreach ($role in @('server', 'client')) {
    $key = [System.Security.Cryptography.RSA]::Create(3072)
    try {
      $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=TB Safe $role", $key, $sha, $padding)
      $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
      $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
      $oids = [System.Security.Cryptography.OidCollection]::new()
      $oid = if ($role -eq 'server') { '1.3.6.1.5.5.7.3.1' } else { '1.3.6.1.5.5.7.3.2' }
      [void]$oids.Add([System.Security.Cryptography.Oid]::new($oid))
      $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids, $true))
      if ($role -eq 'server') {
        $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $san.AddIpAddress([System.Net.IPAddress]::Loopback)
        $req.CertificateExtensions.Add($san.Build())
      }
      $serial = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
      $serial[0] = $serial[0] -band 0x7f
      $cert = $req.Create($ca, $start, $end, $serial)
      try {
        [IO.File]::WriteAllText((Join-Path $HomePath "$role.pem"), $cert.ExportCertificatePem())
        [IO.File]::WriteAllText((Join-Path $HomePath "$role-key.pem"), $key.ExportPkcs8PrivateKeyPem())
      } finally { $cert.Dispose() }
    } finally { $key.Dispose() }
  }
} finally { $ca.Dispose(); $caKey.Dispose() }
# No CA private key is persisted. No registry or Thunderbird profile is modified.
@{ version = 1; port = $Port } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $HomePath 'config.json') -Encoding utf8
$launcher = Join-Path $HomePath 'native-host.cmd'
"@echo off`r`n`"$NodePath`" `"$HostPath`" --home `"$HomePath`" %*`r`n" | Set-Content -LiteralPath $launcher -Encoding utf8
@{
  name = 'org.thunderbird_cli_safe.host'; description = 'Thunderbird CLI Safe native host';
  path = $launcher; type = 'stdio'; allowed_extensions = @('tb-safe@local.invalid')
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $HomePath 'native-host.json') -Encoding utf8
