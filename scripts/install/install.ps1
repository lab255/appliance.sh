# Installs or updates Appliance: https://github.com/lab255/appliance.sh
#
#   irm https://appliance.sh/install.ps1 | iex
#
# For Windows 11 on an Intel or AMD processor, in Windows PowerShell 5.1 or
# PowerShell 7. Installs the desktop app, and the `appliance` command that
# belongs to it, for your own user.
#
# It changes only these places, needs no administrator, and sends no data:
#   %LOCALAPPDATA%\Appliance, with an entry in the list of installed apps
#   the PATH of your user
# It does not change WSL.
#
# Settings, for example `$env:APPLIANCE_VERSION = '1.70.0'` before the command:
#   APPLIANCE_VERSION   install this version instead of the latest one
#   APPLIANCE_NO_PATH   set to 1 to leave the PATH alone
#
# Everything comes from the release on GitHub. Each release has a signed list of
# its files, and this script has the public key for it. Only an installer that is
# in the list, and that has the signature of Lab255, is started. This finds files
# that somebody changed in the release. It does not protect against somebody who
# can change the website that you got this script from, who has the signing key,
# or who can run the release process of the repository or change code that runs in
# it, such as the packages that a build uses. Somebody who can choose
# which release GitHub shows as the latest one can offer an older signed version,
# but not one below $minimum.
#
# Everything is in one function, and the last line starts it: a script that was
# only partly downloaded does nothing. This file is plain ASCII, because
# Windows PowerShell 5.1 reads other characters wrongly.

function Install-Appliance {
  Set-StrictMode -Version 2.0
  $ErrorActionPreference = 'Stop'
  # PowerShell 7 can throw for the exit code of a program. This reads it itself.
  $PSNativeCommandUseErrorActionPreference = $false
  $repo = 'https://github.com/lab255/appliance.sh'
  # The npm package and install.sh have the same keys.
  $publicKeys = @('PLACEHOLDER-THE-OWNER-HAS-NOT-MADE-A-KEY-YET')
  # Older versions are refused. See docs/release.md for when to raise it.
  $minimum = '1.69.2'
  $temporary = $null

  # Only over HTTPS, also after a redirect. -q, which has to come first, ignores
  # the settings in the .curlrc of the user. Returns the exit code of curl and what
  # it wrote for -w.
  function Invoke-Curl([string] $url, [string[]] $options) {
    $arguments = @('-q', '-fL', '--proto', '=https', '--proto-redir', '=https', '--tlsv1.2', '--connect-timeout', '20',
      '--speed-limit', '1', '--speed-time', '60')
    if (-not $env:HTTPS_PROXY) {
      # curl does not know the proxy that is set in Windows.
      $proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy([uri] $url)
      if ($proxy -and $proxy.AbsoluteUri -ne ([uri] $url).AbsoluteUri) { $arguments += @('--proxy', $proxy.AbsoluteUri) }
    }
    $output = & $curl @arguments @options $url
    return @{ Code = $LASTEXITCODE; Output = "$output" }
  }

  function Get-NoConnectionMessage([int] $code) {
    "Cannot reach GitHub (curl error $code). Check your internet connection and try again. Nothing was changed."
  }

  function Save-ReleaseFile([string] $name, [long] $largest, [string] $progress) {
    $path = Join-Path $temporary $name
    # Some versions of curl make no file for an empty answer.
    [IO.File]::WriteAllBytes($path, [byte[]] @())
    $result = Invoke-Curl "$files/$name" @($progress, '--max-filesize', "$largest", '-w', '%{http_code}', '-o', $path)
    if ($result.Code -eq 0 -and $result.Output -eq '200' -and (Get-Item -LiteralPath $path).Length -le $largest) { return $path }
    # The answer of GitHub comes first: for a file that is missing, some versions
    # of curl report that the connection was lost.
    if ($result.Output -match '\A[45]') {
      if ($result.Output -ne '404') {
        throw "GitHub returned error $($result.Output). Try again later. Nothing was changed."
      }
    } elseif ($result.Code -eq 23) {
      throw "Cannot write to $temporary. The disk may be full, or you may not have access. Nothing was changed."
    } elseif ($result.Code -in 18, 56) {
      throw 'The download was interrupted. Try again. Nothing was changed.'
    } elseif ($result.Code -in 0, 63) {
      throw "The file $name is larger than it should be, so it was not installed. Try again later. Nothing was changed."
    } else {
      throw (Get-NoConnectionMessage $result.Code)
    }
    if ($env:APPLIANCE_VERSION) {
      throw "Version $version does not have the file $name. Choose another version at $repo/releases. Nothing was changed."
    }
    throw "Version $version is still being published. Try again in an hour. Nothing was changed."
  }

  function Find-Version {
    if ($env:APPLIANCE_VERSION) {
      $found = $env:APPLIANCE_VERSION -replace '^v', ''
    } else {
      # GitHub answers with the address of the latest release, which ends with
      # its version. Everything after this uses that version, also when a new
      # one is published in the meantime.
      $result = Invoke-Curl "$repo/releases/latest" @('-sI', '-o', 'NUL', '-w', '%{url_effective}')
      if ($result.Code -ne 0) { throw (Get-NoConnectionMessage $result.Code) }
      $found = $result.Output -replace '^.*/tag/v', ''
    }
    if ($found -notmatch '\A[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?\z') {
      if ($env:APPLIANCE_VERSION) {
        throw "APPLIANCE_VERSION must be a version like 1.70.0, not `"$($env:APPLIANCE_VERSION)`". Nothing was changed."
      }
      throw 'The latest version could not be found. Try again later. Nothing was changed.'
    }
    # Compares the three numbers. 1.70.0-beta.1 comes before 1.70.0.
    $numbers = [version] ($found -replace '[-+].*$', '')
    if ($numbers -lt [version] $minimum -or ($numbers -eq [version] $minimum -and $found -match '\A[0-9.]+-')) {
      if ($env:APPLIANCE_VERSION) {
        throw "This script installs version $minimum and later, not $found. Get older versions at $repo/releases. Nothing was changed."
      }
      throw "GitHub shows $found as the latest version, but this script needs $minimum or later. Try again later. Nothing was changed."
    }
    return $found
  }

  # Turns the signature from its DER form, two numbers of any length, into the 64
  # bytes that .NET reads. Returns nothing for anything else.
  function ConvertFrom-Der([byte[]] $der) {
    if ($der.Length -lt 8 -or $der[0] -ne 0x30 -or $der[1] -ne $der.Length - 2) { return }
    $signature = New-Object byte[] 64
    $at = 2
    foreach ($end in 32, 64) {
      if ($at + 2 -gt $der.Length -or $der[$at] -ne 2) { return }
      $length = [int] $der[$at + 1]
      $at += 2
      if ($length -lt 1 -or $length -gt 33 -or $at + $length -gt $der.Length) { return }
      if ($der[$at] -ge 0x80) { return }
      if ($der[$at] -eq 0 -and $length -gt 1) {
        # Only there when the number would be negative without it.
        if ($der[$at + 1] -lt 0x80) { return }
        $at++
        $length--
      }
      if ($length -gt 32) { return }
      [Array]::Copy($der, $at, $signature, $end - $length, $length)
      $at += $length
    }
    if ($at -ne $der.Length) { return }
    return , $signature
  }

  # Whether one of the keys signed exactly these bytes. The keys are ECDSA P-256:
  # always the same 27 bytes, and then the two numbers of the key.
  function Test-ListSignature([byte[]] $content, [byte[]] $der) {
    $signature = ConvertFrom-Der $der
    if (-not $signature) { return $false }
    foreach ($text in $publicKeys) {
      try { $key = [Convert]::FromBase64String($text) } catch [FormatException] { continue }
      if ($key.Length -ne 91 -or
        [Convert]::ToBase64String($key, 0, 27) -cne 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE') { continue }
      $point = New-Object Security.Cryptography.ECPoint
      $point.X = [byte[]] $key[27..58]
      $point.Y = [byte[]] $key[59..90]
      $parameters = New-Object Security.Cryptography.ECParameters
      $parameters.Curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256
      $parameters.Q = $point
      $algorithm = [Security.Cryptography.ECDsa]::Create($parameters)
      try {
        if ($algorithm.VerifyData($content, $signature, [Security.Cryptography.HashAlgorithmName]::SHA256)) { return $true }
      } finally {
        $algorithm.Dispose()
      }
    }
    return $false
  }

  # The line for a file in a list, as its checksum and its size. Returns nothing
  # when a single byte in the list is not as expected.
  function Read-List([byte[]] $content, [string] $part, [string] $name) {
    # Only printable ASCII and line feeds, with one at the end.
    foreach ($byte in $content) {
      if ($byte -ne 10 -and ($byte -lt 32 -or $byte -gt 126)) { return }
    }
    if ($content.Length -eq 0 -or $content[$content.Length - 1] -ne 10) { return }
    $lines = [Text.Encoding]::ASCII.GetString($content, 0, $content.Length - 1).Split("`n")
    if ($lines.Length -lt 4 -or $lines[0] -cne 'appliance-install-v1' -or $lines[1] -cne "part $part" -or
      $lines[2] -cne "version $version") { return }
    $names = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $entry = $null
    foreach ($line in $lines[3..($lines.Length - 1)]) {
      if ($line -cnotmatch '\Afile ([0-9a-f]{64}) ([0-9]{1,12}) ([A-Za-z0-9._-]+)\z') { return }
      if (-not $names.Add($Matches[3])) { return }
      if ($Matches[3] -ceq $name) { $entry = @{ Checksum = $Matches[1]; Size = [long] $Matches[2] } }
    }
    return $entry
  }

  # What the signed list of the release says about a file.
  function Find-File([string] $part, [string] $name) {
    $list = [IO.File]::ReadAllBytes((Save-ReleaseFile "appliance-install-$part.txt" 65536 '-s'))
    $signature = [IO.File]::ReadAllBytes((Save-ReleaseFile "appliance-install-$part.txt.sig" 72 '-s'))
    if (-not (Test-ListSignature $list $signature)) {
      throw "The list of files of version $version does not have a valid signature, so nothing was installed. Try again later. Nothing was changed."
    }
    # Nothing in the list is read before this point.
    $entry = Read-List $list $part $name
    if (-not $entry) {
      throw "The signed list of files is not valid for $name in version $version, so nothing was installed. Try again later. Nothing was changed."
    }
    return $entry
  }

  # Signed by Lab255 with Microsoft Trusted Signing. The certificate changes every
  # few days. The long number in it does not: Microsoft gave it to Lab255 when it
  # checked the company. See docs/release.md for when that has to change here.
  function Test-Signature([string] $path) {
    # By its path: Windows PowerShell 5.1 can find the module of PowerShell 7
    # first, when it was started from there, and can't load it.
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security')
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ("$($signature.Status)" -ne 'Valid' -or -not $signature.SignerCertificate) { return $false }
    $certificate = $signature.SignerCertificate
    # One part of the name in each line.
    $subject = $certificate.SubjectName.Format($true) -split '\r?\n'
    $issuer = $certificate.IssuerName.Format($true) -split '\r?\n'
    $purposes = @($certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } |
        ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value })
    return $subject -ccontains 'O=Lab255 Private Limited' -and $subject -ccontains 'C=SG' -and
      $issuer -ccontains 'O=Microsoft Corporation' -and @($issuer -clike 'CN=Microsoft ID Verified CS *').Count -eq 1 -and
      $purposes -ccontains '1.3.6.1.4.1.311.97.12251768.427289164.703017801.765083687'
  }

  # Not Get-FileHash: Windows PowerShell 5.1 does not find it when it was started
  # from PowerShell 7.
  function Get-Sha256([string] $path) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($path)
    try {
      return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '')
    } finally {
      $stream.Dispose()
      $algorithm.Dispose()
    }
  }

  # Stops with a reason, and with what to do instead, where Appliance can't run.
  function Assert-System {
    if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
      throw "This script is for Windows. On macOS and Linux, open a terminal and run this command: curl -fsSL https://appliance.sh/install | sh"
    }
    # The processor of Windows, also when this PowerShell runs for another one.
    $processor = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
    if ($processor -eq 'ARM64') {
      throw 'Appliance does not support Windows on ARM. Use a PC with an Intel or AMD processor. Nothing was changed.'
    }
    if ($processor -ne 'AMD64') {
      throw "Appliance does not support this processor: $processor. Use a PC with a 64-bit Intel or AMD processor. Nothing was changed."
    }
    if ([int] (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber -lt 22000) {
      throw 'Appliance needs Windows 11, but this PC has an older version. Update Windows and run this again, or use a newer PC. Nothing was changed.'
    }
  }

  # The folder of an earlier installation, or the one that the installer uses.
  function Find-InstallFolder {
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Appliance' -ErrorAction SilentlyContinue
    if ($entry -and $entry.PSObject.Properties['InstallLocation'] -and $entry.InstallLocation) {
      return $entry.InstallLocation.Trim('"').TrimEnd('\')
    }
    return Join-Path $env:LOCALAPPDATA 'Appliance'
  }

  # The installer would close these programs without asking.
  function Wait-UntilClosed([string] $folder) {
    while ($true) {
      $open = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$folder\", 'OrdinalIgnoreCase') } |
          ForEach-Object { $_.ProcessName } | Sort-Object -Unique)
      if ($open.Count -eq 0) { return }
      $message = "Appliance is in use ($($open -join ', '))."
      $answered = $false
      if (-not [Console]::IsInputRedirected) {
        try {
          $null = Read-Host "$message Close the app and its commands, then press Enter to continue (Ctrl+C to stop)"
          $answered = $true
        } catch [System.Management.Automation.PSInvalidOperationException] {
          # This PowerShell can't ask, because it was started with -NonInteractive.
          $answered = $false
        }
      }
      if (-not $answered) { throw "$message Close the app and its commands, and run this again. Nothing was changed." }
    }
  }

  function Test-Installed([string] $folder) {
    $app = Join-Path $folder 'appliance-desktop.exe'
    $command = Join-Path $folder 'appliance.exe'
    return (Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $command) -and
      (Get-Item -LiteralPath $app).VersionInfo.ProductVersion -eq $version -and
      (Test-Signature $app) -and (Test-Signature $command)
  }

  function Install-App([string] $folder) {
    if (Test-Installed $folder) {
      Write-Host "Appliance $version is already installed in $folder."
      return
    }
    Wait-UntilClosed $folder
    Write-Host "Downloading Appliance $version for Windows..."
    $name = 'Appliance_x86_64-setup.exe'
    $file = Find-File 'desktop' $name
    $progress = '--progress-bar'
    if ([Console]::IsErrorRedirected) { $progress = '-s' }
    $setup = Save-ReleaseFile $name $file.Size $progress
    if ((Get-Item -LiteralPath $setup).Length -ne $file.Size -or (Get-Sha256 $setup) -ne $file.Checksum) {
      throw "The downloaded file $name is not the one in the signed list, so it was not installed. Try again. Nothing was changed."
    }
    Write-Host 'Checking the installer signature...'
    if (-not (Test-Signature $setup)) {
      throw 'The downloaded installer does not have a valid signature, so it was not started. Nothing was changed.'
    }
    Wait-UntilClosed $folder
    Write-Host 'Installing...'
    $process = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -ne 0) {
      throw "The installer stopped with error $($process.ExitCode). Download it and run it yourself: $repo/releases/tag/v$version"
    }
    if (-not (Test-Installed $folder)) {
      throw "The installer finished, but Appliance $version is not complete in $folder. Download it and run it yourself: $repo/releases/tag/v$version"
    }
    Write-Host "Installed Appliance $version in $folder."
  }

  # Tells the programs that are open, such as the taskbar, that the variables of the
  # user changed, so that new windows have them.
  function Send-EnvironmentChange {
    try {
      Add-Type -Namespace ApplianceInstaller -Name User32 -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr first, string second, uint flags, uint timeout, out UIntPtr result);
'@
      $result = [UIntPtr]::Zero
      # To every window: WM_SETTINGCHANGE, skipping those that don't answer.
      $null = [ApplianceInstaller.User32]::SendMessageTimeout([IntPtr] 0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref] $result)
    } catch {
      Write-Host 'If a new window does not find the command, sign out of Windows and sign in again.'
    }
  }

  function Test-InPath([string] $path, [string] $folder) {
    return @("$path" -split ';' | Where-Object {
        [Environment]::ExpandEnvironmentVariables($_).Trim('"').TrimEnd('\') -eq $folder
      }).Count -gt 0
  }

  function Add-ToPath([string] $folder) {
    $key = Get-Item 'HKCU:\Environment'
    # Without replacing %variables% in it, so that they stay in the new value.
    $path = "$($key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'))"
    if (-not (Test-InPath $path $folder) -and -not (Test-InPath $env:Path $folder)) {
      if ($env:APPLIANCE_NO_PATH -eq '1') {
        Write-Host "Add this folder to your PATH to use the command by its name: $folder"
        return
      }
      $kind = 'ExpandString'
      if ($path) { $kind = "$($key.GetValueKind('Path'))" }
      Set-ItemProperty 'HKCU:\Environment' -Name Path -Value (($path.TrimEnd(';'), $folder | Where-Object { $_ }) -join ';') -Type $kind
      Send-EnvironmentChange
      Write-Host "Added this folder to your user PATH: $folder"
    }
    if (-not (Test-InPath $env:Path $folder)) { $env:Path = "$($env:Path.TrimEnd(';'));$folder" }
    $first = Get-Command appliance -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($first -and $first.Source -ne (Join-Path $folder 'appliance.exe')) {
      Write-Host "Another appliance command is first in your PATH: $($first.Source)"
      Write-Host "Remove it, or start this one with $(Join-Path $folder 'appliance.exe')"
    }
  }

  # Only asks for the state of WSL.
  function Test-Wsl {
    $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
    if (-not (Test-Path -LiteralPath $wsl)) { return $false }
    $start = New-Object Diagnostics.ProcessStartInfo $wsl, '--status'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $process.StandardInput.Close()
    $null = $process.StandardOutput.ReadToEndAsync()
    $null = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(15000)) {
      $process.Kill()
      return $false
    }
    return $process.ExitCode -eq 0
  }

  $failed = $false
  try {
    Assert-System
    # The one of Windows, not one that comes first in the PATH.
    $curl = Join-Path ([Environment]::SystemDirectory) 'curl.exe'
    if (-not (Test-Path -LiteralPath $curl)) { throw 'The program curl.exe is missing. It comes with Windows, in System32. Nothing was changed.' }

    $version = Find-Version
    $files = "$repo/releases/download/v$version"
    $temporary = Join-Path ([IO.Path]::GetTempPath()) "appliance-install-$([guid]::NewGuid())"
    $null = New-Item -ItemType Directory -Path $temporary
    $folder = Find-InstallFolder
    Install-App $folder
    Add-ToPath $folder

    Write-Host ''
    if (Test-Wsl) {
      Write-Host 'Next, open the Appliance app, or run this in your project folder:'
      Write-Host '  appliance init'
    } else {
      Write-Host 'Appliance needs WSL2 to run apps on this PC, but WSL2 is missing or not working.'
      Write-Host 'Open PowerShell as administrator, run this command, and restart your PC:'
      Write-Host '  wsl --install'
      Write-Host 'Then open the Appliance app. This script did not change WSL.'
    }
  } catch {
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
    $failed = $true
  } finally {
    if ($temporary -and (Test-Path -LiteralPath $temporary)) {
      Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $temporary) {
        Write-Host "Some temporary files could not be removed. You can delete this folder: $temporary"
      }
    }
  }
  if ($failed) {
    # Reports the failure when this is a file, or when PowerShell was started only
    # for this command. In the window of a person, `exit` would close the window.
    $start = [Environment]::GetCommandLineArgs() | Select-Object -Skip 1
    $command = $start | Where-Object { $_ -match '^[-/](c|command|ec|encodedcommand)$' }
    if ($MyInvocation.ScriptName -or ($command -and -not ($start -match '^[-/]noe'))) { exit 1 }
  }
}

Install-Appliance
