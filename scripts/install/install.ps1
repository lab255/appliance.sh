# Installs or updates Appliance: https://github.com/lab255/appliance.sh
#
#   irm https://github.com/lab255/appliance.sh/releases/latest/download/install.ps1 | iex
#
# For Windows 11 on an Intel or AMD processor, in Windows PowerShell 5.1 or
# PowerShell 7. Installs the desktop app, and the
# `appliance` command that belongs to it, for your own user.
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
# The checksum finds a damaged download. It comes from the same release, so it
# can't find a release that somebody changed. The signature of the installer
# protects against that.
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
  $temporary = $null

  # Only over HTTPS, also after a redirect. Returns the exit code of curl and
  # what it wrote for -w.
  function Invoke-Curl([string] $url, [string[]] $options) {
    $arguments = @('-fL', '--proto', '=https', '--proto-redir', '=https', '--tlsv1.2', '--connect-timeout', '20',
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

  function Save-ReleaseFile([string] $name, [string] $progress) {
    $path = Join-Path $temporary $name
    $result = Invoke-Curl "$files/$name" @($progress, '-w', '%{http_code}', '-o', $path)
    if ($result.Code -eq 0 -and $result.Output -eq '200') { return $path }
    if ($result.Code -eq 23) {
      throw "Cannot write to $temporary. The disk may be full, or you may not have access. Nothing was changed."
    }
    if ($result.Code -eq 18 -or $result.Code -eq 56) { throw 'The download was interrupted. Try again. Nothing was changed.' }
    if ($result.Code -ne 0 -and $result.Code -ne 22) { throw (Get-NoConnectionMessage $result.Code) }
    if ($result.Output -ne '404') {
      throw "GitHub returned error $($result.Output). Try again later. Nothing was changed."
    }
    if ($env:APPLIANCE_VERSION) {
      throw "Version $version does not have the file $name. Choose another version at $repo/releases. Nothing was changed."
    }
    throw "Version $version is still being published. Try again in 30 minutes. Nothing was changed."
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
    if ($found -match '\A[0-9]+\.[0-9]+\.[0-9]+([.+-][0-9A-Za-z.+-]*)?\z') { return $found }
    if ($env:APPLIANCE_VERSION) {
      throw "APPLIANCE_VERSION must be a version like 1.70.0, not `"$($env:APPLIANCE_VERSION)`". Nothing was changed."
    }
    throw "The latest version could not be found. Try again later. Nothing was changed."
  }

  function Test-Signature([string] $path) {
    # By its path: Windows PowerShell 5.1 can find the module of PowerShell 7
    # first, when it was started from there, and can't load it.
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security')
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    return $signature.Status -eq 'Valid' -and $signature.SignerCertificate -and
      $signature.SignerCertificate.Subject -match '(^|, )O=Lab255 Private Limited(, |$)'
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
      throw "This script is for Windows. On macOS and Linux, open a terminal and run this command: curl -fsSL $repo/releases/latest/download/install.sh | sh"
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

  function Install-App([string] $folder) {
    $app = Join-Path $folder 'appliance-desktop.exe'
    if ((Test-Path -LiteralPath $app) -and (Get-Item -LiteralPath $app).VersionInfo.ProductVersion -eq $version -and
      (Test-Signature $app) -and (Test-Signature (Join-Path $folder 'appliance.exe'))) {
      Write-Host "Appliance $version is already installed in $folder."
      return
    }
    Wait-UntilClosed $folder
    Write-Host "Downloading Appliance $version for Windows..."
    $name = 'Appliance_x86_64-setup.exe'
    $list = Get-Content -LiteralPath (Save-ReleaseFile 'checksums-windows-x86_64.txt' '-s')
    $checksums = @($list | ForEach-Object { if ($_ -match '^([0-9a-f]{64}) [ *](\./)?(.+)$' -and $Matches[3] -eq $name) { $Matches[1] } })
    if ($checksums.Count -ne 1) {
      throw "This release has no valid checksum for $name, so it was not installed. Nothing was changed."
    }
    $progress = '--progress-bar'
    if ([Console]::IsErrorRedirected) { $progress = '-s' }
    $setup = Save-ReleaseFile $name $progress
    if ((Get-Sha256 $setup) -ne $checksums[0]) {
      throw "The downloaded file $name has the wrong checksum, so it was not installed. Try again. Nothing was changed."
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
    if (-not (Test-Path -LiteralPath (Join-Path $folder 'appliance.exe'))) {
      throw "The installer finished, but Appliance is not in $folder. Download it and run it yourself: $repo/releases/tag/v$version"
    }
    Write-Host "Installed Appliance $version in $folder."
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
      # Tells Windows that the variables of the user changed.
      [Environment]::SetEnvironmentVariable('APPLIANCE_INSTALLER', $null, 'User')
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
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $curl) { throw 'The program curl.exe is missing. It comes with Windows, in System32. Nothing was changed.' }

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
