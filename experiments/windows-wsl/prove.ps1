<#
.SYNOPSIS
  Experiment, not product code: can Windows VMs be proven on this computer?

.DESCRIPTION
  Works in Windows PowerShell 5.1, needs no administrator rights, and changes
  nothing it did not make:
    - each distro gets a new random name. It counts as ours only after the
      import, if its registration is new and its files are in our folder. That
      is checked again before every use and removal;
    - on any doubt the run stops, removes nothing more and says what is left;
    - the engine gets a temporary home folder, so ~/.appliance is not used;
    - it never runs `wsl --shutdown`, `--update`, `--install` or `--set-default`,
      and never edits .wslconfig.
  Results go to <Out>\results.md. Nothing is uploaded.
  The part 'refusals' tests these rules, and runs on CI machines only.

.EXAMPLE
  .\prove.ps1 -Vm appliance-vm.exe -Probe wslprobe.exe -GuestProbe wslprobe
#>
param(
  [ValidateSet('facts', 'raw', 'engine', 'transport', 'shared', 'preview', 'cluster', 'runtime', 'refusals')]
  [string[]]$Part = @('facts', 'raw', 'engine', 'transport', 'shared', 'preview', 'cluster', 'runtime'),
  [string]$Vm,
  [string]$Probe,
  [string]$GuestProbe,
  [int]$Cycles = 5,
  [string]$Out = (Join-Path (Get-Location) 'wslproof-results')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
# Registrations keep long paths and GitHub's temp folder is a short one (RUNNER~1).
function Full([string]$path) { [IO.Path]::GetFullPath(($path -replace '^\\\\\?\\', '')).TrimEnd('\') }
$Work = Join-Path ([IO.Path]::GetTempPath()) "wslproof-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory $Work | Out-Null   # fails if it exists
$Work = Full $Work
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path
$Results = Join-Path $Out 'results.md'
$script:Lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
$script:Made = @()       # registrations this run created: the only ones it may use
$script:Unsafe = $null   # why the run stopped; once set, nothing more is started
$script:Muted = $false   # only for part 'refusals'
$script:Started = @()    # long-running processes this run started
$script:Failures = 0
$script:N = 0
$OldHome = $env:HOME
$Here = $PSScriptRoot

# Written before each step, so that a hang names what it was waiting for.
function Trace([string]$text) {
  if ($text.Length -gt 200) { $text = $text.Substring(0, 200) }
  [IO.File]::AppendAllText((Join-Path $Out 'trace.txt'), "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) $($text -replace '\s+', ' ')`n")
}
function Say([string]$text) {
  if ($script:Muted) { Trace "muted: $text"; return }
  Write-Host $text
  [IO.File]::AppendAllText($Results, "$text`n")
}
function Heading([string]$text) { Say "`n### $text`n`n| Check | Result | Detail |`n| --- | --- | --- |" }
function Row([string]$check, [string]$result, [string]$detail) {
  if ($result -eq 'FAIL') { $script:Failures++; $result = '**FAIL**' }
  $detail = ($detail -replace '\s*[\r\n]+\s*', ' / ' -replace '\|', '\|').Trim()
  if ($detail.Length -gt 700) { $detail = $detail.Substring(0, 700) + '...' }
  Say "| $check | $result | $detail |"
}
function Check([string]$check, [bool]$ok, [string]$detail) { Row $check $(if ($ok) { 'pass' } else { 'FAIL' }) $detail }

function Quote([string]$a) {
  if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
  '"' + (($a -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
# wsl.exe writes its own messages as UTF-16 and guest output as it came.
function Decode([string]$path) {
  if (-not (Test-Path $path)) { return '' }
  $s = New-Object IO.FileStream $path, 'Open', 'Read', 'ReadWrite'
  try { $m = New-Object IO.MemoryStream; $s.CopyTo($m); $b = $m.ToArray() } finally { $s.Dispose() }
  if ($b.Length -gt 1 -and ($b[1] -eq 0 -or ($b[0] -eq 0xff -and $b[1] -eq 0xfe))) {
    return [Text.Encoding]::Unicode.GetString($b).TrimStart([char]0xfeff)
  }
  [Text.Encoding]::UTF8.GetString($b)
}
# Output goes to files, not pipes: `up` leaves a process behind that would
# keep a pipe open.
function Launch([string]$file, [string[]]$arguments, [string]$stdin) {
  # Every program starts here, so no caller can forget the check.
  if ($script:Unsafe) { throw "already stopped: $script:Unsafe" }
  for ($k = 0; $k -lt @($arguments).Count - 1; $k++) {
    if ($arguments[$k] -in '-d', '--distribution', '--terminate', '--unregister') { Assert-Ours $arguments[$k + 1] }
  }
  $script:N++
  Trace "$file $arguments"
  $base = Join-Path $Work ("run-{0:d4}" -f $script:N)
  if (-not $stdin) { $stdin = "$base.in"; [IO.File]::WriteAllText($stdin, '') }
  $opt = @{ FilePath = $file; PassThru = $true; NoNewWindow = $true; RedirectStandardInput = $stdin
    RedirectStandardOutput = "$base.out"; RedirectStandardError = "$base.err" }
  if ($arguments) { $opt.ArgumentList = (($arguments | ForEach-Object { Quote $_ }) -join ' ') }
  $p = Start-Process @opt
  $null = $p.Handle   # without this, PowerShell 5.1 always loses the exit code
  [pscustomobject]@{ Process = $p; Out = "$base.out"; Err = "$base.err" }
}
function Run([string]$file, [string[]]$arguments, [int]$seconds = 60, [string]$stdin) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $r = Launch $file $arguments $stdin
  $done = $r.Process.WaitForExit($seconds * 1000)
  if (-not $done) { try { $r.Process.Kill() } catch { } }
  $text = ((Decode $r.Out) + "`n" + (Decode $r.Err)).Trim()
  # Still lost now and then, if the program ended before we asked (run 7).
  $code = if (-not $done) { 'timeout' } elseif ($null -eq $r.Process.ExitCode) { 'lost' } else { $r.Process.ExitCode }
  [pscustomobject]@{
    Ok = ($code -is [int] -and $code -eq 0); Code = $code
    Text = $text; Stdout = (Decode $r.Out).Trim(); S = [math]::Round($watch.Elapsed.TotalSeconds, 1)
  }
}
function Wsl([string[]]$arguments, [int]$seconds = 60, [string]$stdin) { Run 'wsl.exe' $arguments $seconds $stdin }
function Guest([string]$distro, [string]$code, [int]$seconds = 60) {
  # As a file on stdin: no Windows or WSL quoting in the way.
  $f = Join-Path $Work "guest-$($script:N).sh"
  [IO.File]::WriteAllText($f, ($code -replace "`r", ''))
  Wsl @('-d', $distro, '-u', 'root', '--exec', '/bin/sh') $seconds $f
}
function SendFile([string]$distro, [string]$local, [string]$remote) {
  $r = Wsl @('-d', $distro, '-u', 'root', '--exec', '/bin/sh', '-c', "cat>$remote&&chmod`t755`t$remote") 60 $local
  if (-not $r.Ok) { throw "could not send $remote : $($r.Text)" }
}

# --- What is ours? ---------------------------------------------------------
function Stop-Run([string]$why) {
  $script:Unsafe = $why
  Trace "STOPPED: $why"
  throw "stopped for safety: $why"
}
# WSL's own record: an id that is new for every import, the name, the folder.
function Registrations {
  try {
    if (-not (Test-Path $script:Lxss)) { return }
    foreach ($key in Get-ChildItem $script:Lxss -ErrorAction Stop) {
      if ($key.PSChildName -notmatch '^\{[0-9a-f-]{36}\}$') { continue }
      $name = $key.GetValue('DistributionName'); $path = $key.GetValue('BasePath')
      if (-not $name -or -not $path) { throw "$($key.PSChildName) has no name or no folder" }
      [pscustomobject]@{ Id = $key.PSChildName; Name = $name; Path = (Full $path); State = $key.GetValue('State') }
    }
  } catch { Stop-Run "cannot read the list of distros in the registry: $_" }
}
# Listing changes nothing, so it may be repeated if its exit code was lost.
function List([string]$which) {
  $was = $env:WSL_UTF8; $env:WSL_UTF8 = '1'
  try {
    for ($try = 1; $try -le 5; $try++) {
      $r = Wsl @('--list', $which, '--quiet')
      if ($r.Code -ne 'lost') { break }
    }
  } finally { $env:WSL_UTF8 = $was }
  $r
}
# The registry and wsl.exe must agree, or we do not know what is there.
function Get-Distros {
  $known = @(Registrations)
  $r = List '--all'
  # With no distro at all, `wsl --list` says so and exits with -1.
  $none = $r.Code -eq -1 -and $known.Count -eq 0
  if (-not $r.Ok -and -not $none) { Stop-Run "listing the distros failed: exit $($r.Code): $($r.Text)" }
  $listed = @(if (-not $none) { $r.Stdout -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ } })
  $a = @($known | ForEach-Object { $_.Name } | Sort-Object) -join "`n"
  $b = @($listed | Sort-Object) -join "`n"
  if ($a -ne $b) { Stop-Run "wsl.exe lists $($listed.Count) distros and the registry $($known.Count), or their names differ" }
  $known
}
function New-Name([string]$suffix) { "wslproof-$([guid]::NewGuid().ToString('N'))-$suffix" }
# Returns what is registered now, for Claim to compare with.
function Get-Unused([string]$distro) {
  $all = @(Get-Distros)
  if (@($all | Where-Object { $_.Name -eq $distro }).Count) { Stop-Run "$distro already exists; not touching it" }
  $all
}
# After an import: ours only if it is new and stored where we said.
function Claim([string]$distro, [string]$path, $before, [string]$vmName) {
  $new = @(Get-Distros | Where-Object { $_.Name -eq $distro })
  if (-not $new.Count) { return $false }
  $known = @($before | ForEach-Object { $_.Id })
  if ($new.Count -ne 1 -or $known -contains $new[0].Id -or $new[0].Path -ne (Full $path) -or $new[0].State -ne 1) {
    Stop-Run "$distro is registered, but not by our import: $($new.Id) in $($new.Path), state $($new.State)"
  }
  $script:Made += [pscustomobject]@{ Id = $new[0].Id; Name = $distro; Path = $new[0].Path; Vm = $vmName }
  $true
}
function Assert-Ours([string]$distro) {
  $mine = @($script:Made | Where-Object { $_.Name -eq $distro })
  if ($mine.Count -ne 1) { Stop-Run "$distro was not made by this run" }
  $now = @(Registrations | Where-Object { $_.Name -eq $distro })
  if ($now.Count -ne 1 -or $now[0].Id -ne $mine[0].Id -or $now[0].Path -ne $mine[0].Path) {
    Stop-Run "$distro is no longer the distro this run made: now $($now.Id) in $($now.Path)"
  }
}
function Remove-Ours([string]$distro) {
  $mine = @($script:Made | Where-Object { $_.Name -eq $distro })
  if ($mine.Count -ne 1) { Stop-Run "$distro was not made by this run" }
  $same = { @(Get-Distros | Where-Object { $_.Id -eq $mine[0].Id -or $_.Name -eq $distro }).Count }
  if (& $same) {
    if ($mine[0].Vm) { $null = Engine @('stop', $mine[0].Vm); $null = Engine @('delete', $mine[0].Vm) }
    if (& $same) {
      $null = Wsl @('--terminate', $distro)
      $null = Wsl @('--unregister', $distro)
      if (& $same) { Stop-Run "could not remove $distro" }
    }
  }
  $script:Made = @($script:Made | Where-Object { $_.Name -ne $distro })
}
# All distros share one network, so these parts could disturb a running one.
function Assert-Alone {
  $cfg = Join-Path $env:USERPROFILE '.wslconfig'
  if (Test-Path $cfg) {
    $mode = @(Get-Content $cfg | Where-Object { $_ -match '^\s*networkingMode\s*=' -and $_ -notmatch '=\s*"?nat"?\s*(#.*)?$' })
    if ($mode.Count) { Stop-Run ".wslconfig sets $($mode[0].Trim()); test servers could be reachable from outside this PC" }
  }
  $all = @(Get-Distros | ForEach-Object { $_.Name })
  if (-not $all.Count) { return }
  $r = List '--running'
  if (-not $r.Ok) { Stop-Run "listing the running distros failed: exit $($r.Code): $($r.Text)" }
  $busy = @($r.Stdout -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $all -contains $_ })
  if ($busy.Count) { Stop-Run "another distro is running ($($busy -join ', ')); stop it first, because all distros share one network" }
}
function Clear-Part {
  foreach ($q in $script:Started) { try { if (-not $q.HasExited) { $q.Kill(); $null = $q.WaitForExit(5000) } } catch { } }
  $script:Started = @()
  if ($script:Unsafe) { return }
  foreach ($m in @($script:Made)) { Remove-Ours $m.Name }
  $left = @(Get-Distros | Where-Object { "$($_.Path)\".StartsWith("$Work\", 'OrdinalIgnoreCase') })
  if ($left.Count) { Stop-Run "a distro we did not claim has its files in our folder: $($left.Name -join ', ')" }
}
function Run-Parts([string[]]$names) {
  foreach ($each in $names) {
    if ($script:Unsafe) { Say "`nNot run: $each"; continue }
    $w = [Diagnostics.Stopwatch]::StartNew()
    try {
      if ($each -notin 'facts', 'raw', 'refusals' -and $each -notlike 'test-*') { Assert-Alone }
      & "Part-$each"
    } catch { if (-not $script:Unsafe) { Row $each 'FAIL' "stopped: $_ $($_.ScriptStackTrace)" } }
    try { Clear-Part } catch { if (-not $script:Unsafe) { Row "clean-up after $each" 'FAIL' "$_" } }
    if ($script:Unsafe) { $script:Failures++; Say "`n**Stopped for safety in part ${each}:** $script:Unsafe" }
    Write-Host "[$each took $([math]::Round($w.Elapsed.TotalSeconds)) s]"
  }
}
# ---------------------------------------------------------------------------

function VmxSize([string]$dir) {
  $f = Get-ChildItem $dir -Recurse -Filter *.vhdx -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { [math]::Round($f.Length / 1MB) } else { 0 }
}
function FreeMb { [math]::Round((Get-PSDrive ([IO.Path]::GetPathRoot($Work)[0])).Free / 1MB) }
function Spread($values) {
  $v = @($values | Sort-Object); if (-not $v.Count) { return 'none' }
  "median $($v[[int][math]::Floor(($v.Count - 1) / 2)]) s, $($v[0]) to $($v[-1]) s (n=$($v.Count))"
}
function Rootfs {
  # The same pinned file the engine imports (packages/vm/src/backend/wsl.rs).
  $arch, $sha = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
    'aarch64', 'ead8a4b37867bd19e7417dd078748e2312c0aea364403d96758d63ea8ff261ea'
  } else { 'x86_64', '1a694899e406ce55d32334c47ac0b2efb6c06d7e878102d1840892ad44cd5239' }
  $f = Join-Path $Work 'rootfs.tar.gz'
  if (-not (Test-Path $f)) {
    # Without -TimeoutSec, PowerShell 5.1 can wait for ever.
    for ($try = 1; $try -le 4; $try++) {
      Trace "download, attempt $try"
      try {
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/$arch/alpine-minirootfs-3.21.3-$arch.tar.gz" -OutFile $f
        break
      } catch { Row 'download' 'info' "attempt $try failed: $_"; if ($try -eq 4) { throw } }
    }
  }
  if ((Get-FileHash $f -Algorithm SHA256).Hash -ne $sha) { throw 'the Alpine download does not match its checksum' }
  $f
}
function ImportRaw([string]$suffix) {
  $name = New-Name $suffix
  $dir = Join-Path $Work $name
  $image = Rootfs
  $before = @(Get-Unused $name)
  $r = Wsl @('--import', $name, $dir, $image, '--version', '2') 180
  if ($r.Ok) {
    if (-not (Claim $name $dir $before)) { Stop-Run "WSL says it imported $name, but it is not registered" }
  } elseif (@(Get-Distros | Where-Object { $_.Name -eq $name }).Count) {
    Stop-Run "the import of $name failed, but the name is registered"
  }
  [pscustomobject]@{ Name = $name; Result = $r; Dir = $dir }
}
function Background([string]$file, [string[]]$arguments) {
  $r = Launch $file $arguments
  $script:Started += $r.Process
  $r
}
function WaitText($run, [string]$text, [int]$seconds = 30) {
  $until = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $until) {
    if ((Decode $run.Out) -match $text) { return $true }
    Start-Sleep -Milliseconds 100
  }
  $false
}
# What a program on Windows gets when it connects to this address.
function Fetch([string]$address, [int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try {
    if (-not $c.ConnectAsync($address, $port).Wait(3000)) { return 'no answer' }
    $s = $c.GetStream(); $s.ReadTimeout = 5000
    $line = (New-Object IO.StreamReader $s).ReadLine()
    if ($line) { $line } else { 'closed' }
  } catch { 'refused' } finally { $c.Dispose() }
}

function Part-facts {
  Heading 'This computer'
  Trace 'asking Windows about itself'
  $os = Get-CimInstance Win32_OperatingSystem; $cs = Get-CimInstance Win32_ComputerSystem
  $cpu = @(Get-CimInstance Win32_Processor)[0]
  Row 'Windows' 'info' "$($os.Caption), build $($os.Version), $env:PROCESSOR_ARCHITECTURE"
  Row 'Hardware' 'info' "$($cpu.Name), $($cs.NumberOfLogicalProcessors) logical CPUs, $([math]::Round($cs.TotalPhysicalMemory / 1GB, 1)) GiB memory, model $($cs.Model)"
  Row 'Hypervisor present' 'info' "$($cs.HypervisorPresent); virtualization enabled in firmware: $($cpu.VirtualizationFirmwareEnabled); second level address translation: $($cpu.SecondLevelAddressTranslationExtensions)"
  Row 'Free disk' 'info' "$(FreeMb) MiB"
  Trace 'reading Windows features'
  try {
    $f = 'VirtualMachinePlatform', 'Microsoft-Windows-Subsystem-Linux', 'Microsoft-Hyper-V' | ForEach-Object {
      "$_ $((Get-WindowsOptionalFeature -Online -FeatureName $_).State)" }
    Row 'Windows features' 'info' ($f -join ', ')
  } catch { Row 'Windows features' 'info' 'needs an administrator; not read' }
  foreach ($a in '--version', '--status') {
    $r = Wsl @($a)
    Row "wsl $a" $(if ($r.Ok) { 'pass' } else { 'FAIL' }) "exit $($r.Code): $($r.Text)"
  }
  Row 'Distros already here' 'info' "$(@(Get-Distros).Count) (left alone)"
  $cfg = Join-Path $env:USERPROFILE '.wslconfig'
  Row '.wslconfig' 'info' $(if (Test-Path $cfg) { "present; networkingMode lines: $(@(Select-String -Path $cfg -Pattern 'networkingMode').Line -join ', ')" } else { 'none' })
}

function Part-raw {
  Heading "Import a small distro as version 2, boot it, remove it ($Cycles times)"
  $null = Rootfs
  $import = @(); $boot = @(); $again = @()
  for ($i = 1; $i -le $Cycles; $i++) {
    $d = ImportRaw $i
    if (-not $d.Result.Ok) { Row "import $i" 'FAIL' "exit $($d.Result.Code): $($d.Result.Text)"; continue }
    $import += $d.Result.S
    $u = Wsl @('-d', $d.Name, '--exec', '/bin/uname', '-a') 120
    $boot += $u.S
    $v = ((Wsl @('--list', '--verbose')).Stdout -split "`r?`n" | Where-Object { $_ -match [regex]::Escape($d.Name) }) -replace '.*\s(\d)\s*$', '$1'
    $a = Wsl @('-d', $d.Name, '--exec', '/bin/true'); $again += $a.S
    Check "round $i" ($u.Ok -and $u.Text -match 'WSL2' -and $v -eq '2') "listed as version $v; $($u.Text); disk file $(VmxSize $d.Dir) MiB"
    Remove-Ours $d.Name
    Check "round $i removed" (@(Get-Distros | Where-Object { $_.Name -eq $d.Name }).Count -eq 0) ''
  }
  # `--` hands the command line to a shell in the guest first; `--exec` does not.
  $d = ImportRaw 'quote'
  if (-not $d.Result.Ok) { Row 'import for the quoting test' 'FAIL' $d.Result.Text; return }
  foreach ($how in '--', '--exec') {
    $r = Wsl @('-d', $d.Name, '-u', 'root', $how, 'sh', '-c', 'X=kept; echo "[$X]"; Y=a/b; echo "[${Y%/*}]"')
    Row "wsl.exe $how sh -c 'X=kept; echo [`$X]'" 'finding' "$($r.Text) (right answer: [kept] / [a])"
  }
  foreach ($how in '--', '--exec') {
    $r = Wsl @('-d', $d.Name, '-u', 'root', $how, 'ip', 'route', 'show', 'default')
    Row "wsl.exe $how ip route" 'finding' "exit $($r.Code): $($r.Text)"
    $r = Wsl @('-d', $d.Name, '-u', 'root', $how, '/bin/busybox', 'printenv', 'PATH')
    Row "PATH with $how" 'finding' $r.Text
  }
  Remove-Ours $d.Name
  Row 'import' 'measured' (Spread $import)
  Row 'first command (boots it)' 'measured' (Spread $boot)
  Row 'next command' 'measured' (Spread $again)
}

# The engine finds its VM by name, so check what the name stands for first.
function Engine([string[]]$arguments, [int]$seconds = 120) {
  Assert-Ours "appliance-vm-$($arguments[1])"
  Run $Vm $arguments $seconds
}
function New-Vm([string]$suffix, [string[]]$flags) {
  $name = New-Name $suffix
  $distro = "appliance-vm-$name"
  $dir = Join-Path $env:HOME ".appliance\vm\$name"
  $null = Get-Unused $distro
  $c = Run $Vm @('create', $name) 120
  if (-not $c.Ok) { throw "create failed: $($c.Text)" }
  # `up` imports the distro, but would silently use one that has the name already.
  $before = @(Get-Unused $distro)
  $u = Run $Vm (@('up', $name, '--timeout', '600') + @($flags | Where-Object { $_ })) 660
  $claimed = Claim $distro (Join-Path $dir 'wsl') $before $name
  if ($u.Ok -and -not $claimed) { Stop-Run "the engine says $name is up, but $distro is not registered" }
  [pscustomobject]@{ Name = $name; Distro = $distro; Create = $c; Up = $u; Dir = $dir }
}
function VmLogs($name) {
  foreach ($f in 'host.log', 'console.log') {
    $p = Join-Path $env:HOME ".appliance\vm\$name\$f"
    if (Test-Path $p) { [IO.File]::WriteAllText((Join-Path $Out "$name-$f"), (Decode $p)) }
  }
}

function Part-engine {
  Heading "The real engine: create, start, run, stop, start again, delete ($Cycles times)"
  $first = @(); $login = @(); $second = @(); $stop = @(); $delete = @()
  $before = FreeMb
  for ($i = 1; $i -le $Cycles; $i++) {
    $vm1 = New-Vm $i
    if (-not $vm1.Up.Ok) { VmLogs $vm1.Name; Row "round $i start" 'FAIL' $vm1.Up.Text; Clear-Part; if ($i -ge 2 -and -not $first.Count) { Row 'remaining rounds' 'not run' 'two starts failed'; break }; continue }
    $first += $vm1.Up.S
    $s = Engine @('shell', $vm1.Name, '--', 'uname -sr; id -un')
    $straight = $s.Ok
    $w = [Diagnostics.Stopwatch]::StartNew()
    while (-not $s.Ok -and $w.Elapsed.TotalSeconds -lt 120) { Start-Sleep -Milliseconds 500; $s = Engine @('shell', $vm1.Name, '--', 'uname -sr; id -un') }
    $login += [math]::Round($w.Elapsed.TotalSeconds, 1)
    Check "round $i run a command" ($s.Ok -and $s.Stdout -match 'WSL2' -and $s.Stdout -match 'appliance') "$($s.Stdout); worked at once: $straight, waited $($login[-1]) s"
    $x = Engine @('shell', $vm1.Name, '--', 'exit 7')
    Check "round $i exit code comes back" ($x.Code -eq 7) "$($x.Code)"
    $null = Engine @('shell', $vm1.Name, '--root', '--', "echo kept-$i > /persist/proof; sync")
    $z = Engine @('stop', $vm1.Name); $stop += $z.S
    $running = (Wsl @('--list', '--running', '--quiet')).Stdout
    Check "round $i stop" ($z.Ok -and $running -notmatch $vm1.Name) $z.Text
    $u = Engine @('up', $vm1.Name, '--timeout', '600') 660; $second += $u.S
    $k = Engine @('shell', $vm1.Name, '--root', '--', 'cat /persist/proof')
    Check "round $i start again, file kept" ($u.Ok -and $k.Stdout -eq "kept-$i") "$($k.Stdout); disk file $(VmxSize $vm1.Dir) MiB"
    VmLogs $vm1.Name
    $null = Engine @('stop', $vm1.Name)
    $r = Engine @('delete', $vm1.Name); $delete += $r.S
    Check "round $i delete" ($r.Ok -and @(Get-Distros | Where-Object { $_.Name -eq $vm1.Distro }).Count -eq 0 -and -not (Test-Path $vm1.Dir)) $r.Text
    Remove-Ours $vm1.Distro   # forgets it, now that it is gone
  }
  Row 'first start' 'measured' (Spread $first)
  Row 'wait after "up" until a normal user can log in' 'measured' (Spread $login)
  Row 'later start' 'measured' (Spread $second)
  Row 'stop' 'measured' (Spread $stop)
  Row 'delete' 'measured' (Spread $delete)
  Row 'disk left in use afterwards' 'measured' "$($before - (FreeMb)) MiB (includes the cached download)"
}

function Part-transport {
  Heading 'Byte streams over wsl.exe'
  $d = ImportRaw 'pipe'
  if (-not $d.Result.Ok) { Row 'import' 'FAIL' $d.Result.Text; return }
  SendFile $d.Name $GuestProbe '/opt/wslprobe'
  $ip = (Wsl @('-d', $d.Name, '--exec', '/bin/sh', '-c', 'ip -4 addr show eth0')).Stdout -replace '(?s).*inet (\d+\.\d+\.\d+\.\d+).*', '$1'
  $table = Join-Path $Work 'bench.md'
  # The second run terminates the distro: on its own, so the check is just before it.
  foreach ($extra in @('--guest-ip', $ip), @('--terminate', $d.Name)) {
    $r = Run $Probe (@('bench', '--port', '47111', '--out', $table) + $extra + @('--', 'wsl.exe', '-d', $d.Name, '-u', 'root', '--exec', '/opt/wslprobe')) 1200
    Say "`nFinished with exit $($r.Code) after $($r.S) s`n"
    Say (Decode $table)
    if (-not $r.Ok) { $script:Failures++; Say "`n~~~`n$($r.Text -replace '(?m)^\|.*\r?\n', '')`n~~~" }
  }
  Remove-Ours $d.Name
}

function Part-shared {
  Heading 'Two VMs at once: what do they share?'
  $a = New-Vm 'a'; $b = New-Vm 'b'
  foreach ($v in $a, $b) { if (-not $v.Up.Ok) { VmLogs $v.Name; Row "start $($v.Name)" 'FAIL' $v.Up.Text; return } }
  foreach ($v in $a, $b) { SendFile $v.Distro $GuestProbe '/opt/wslprobe' }
  $ips = foreach ($v in $a, $b) { (Guest $v.Distro 'ip -4 addr show eth0').Stdout -replace '(?s).*inet (\d+\.\d+\.\d+\.\d+).*', '$1' }
  Row 'guest addresses' 'finding' $(if ($ips[0] -eq $ips[1]) { "the SAME address for both VMs ($($ips[0]))" } else { "different: $($ips -join ', ')" })

  $listen = 'nc -lk -s 127.0.0.1 -p 5173 -e echo from-VM-'
  $null = Background 'wsl.exe' @('-d', $a.Distro, '-u', 'root', '--exec', '/bin/sh', '-c', "${listen}A")
  Start-Sleep 2
  $inA = (Guest $a.Distro 'nc -w 3 127.0.0.1 5173 </dev/null').Stdout
  Check 'VM A serves 127.0.0.1:5173 to itself' ($inA -eq 'from-VM-A') $inA
  $r = (Guest $b.Distro 'nc -w 3 127.0.0.1 5173 </dev/null').Text
  Row 'VM B reads VM A''s private 127.0.0.1:5173' 'finding' $(if ($r -match 'from-VM-A') { "YES, it got: $r" } else { "no: $r" })
  $r = Guest $b.Distro "timeout 3 ${listen}B; echo ended `$?" 20
  Row 'VM B can listen on 5173 as well' 'finding' $(if ($r.Text -match 'in use') { "NO: $($r.Text)" } else { "yes: $($r.Text)" })
  Row 'Windows reads localhost:5173 with no help from us' 'finding' (Fetch '127.0.0.1' 5173)
  Row 'Windows reads <guest address>:5173' 'finding' (Fetch $ips[0] 5173)

  # A network namespace per VM, reached only through wsl.exe pipes.
  foreach ($v in @(@($a, 'A', 41731), @($b, 'B', 41732))) {
    $null = Background 'wsl.exe' @('-d', $v[0].Distro, '-u', 'root', '--exec', '/usr/bin/unshare', '-n', '/bin/sh', '-c', "echo `$`$>/run/ns;ip link set lo up;exec ${listen}private-$($v[1])")
    Start-Sleep 2
    $ns = (Guest $v[0].Distro 'cat /run/ns').Stdout
    $f = Background $Probe @('forward', '--mode', 'mux', '--listen', "$($v[2])", '--to', '5173', '--', 'wsl.exe', '-d', $v[0].Distro, '-u', 'root', '--exec', '/usr/bin/nsenter', '-t', $ns, '-n', '/opt/wslprobe')
    $null = WaitText $f 'ready'
  }
  $got = "$(Fetch '127.0.0.1' 41731), $(Fetch '127.0.0.1' 41732)"
  Check 'both on 5173 at once, each in its own network namespace, over wsl.exe pipes' ($got -eq 'from-VM-private-A, from-VM-private-B') $got
  $r = (Guest $b.Distro 'nc -w 3 127.0.0.1 5173 </dev/null').Text
  Row 'VM B can now reach A''s private-namespace server' 'finding' $(if ($r -match 'private-A') { 'YES' } else { "no (it sees: $r)" })
  Row 'VM B root can see VM A''s processes' 'finding' $(if ((Guest $b.Distro 'cat /proc/[0-9]*/cmdline | tr "\000" " "').Text -match 'private-A') { 'YES' } else { 'no' })
  foreach ($v in $a, $b) { VmLogs $v.Name }
}

function Part-preview {
  Heading 'A real web preview: Vite with 300 modules inside an engine VM'
  $v = New-Vm 'dev' @('--dev', '--docker')
  if (-not $v.Up.Ok) { VmLogs $v.Name; Row 'start' 'FAIL' $v.Up.Text; return }
  $w = [Diagnostics.Stopwatch]::StartNew()
  $r = Guest $v.Distro 'i=0; until [ -f /persist/.dev-ready ]; do i=$((i+1)); [ $i -gt 280 ] && exit 1; sleep 1; done; node -v' 300
  Check 'development tools installed' $r.Ok "Node $($r.Stdout), $([math]::Round($w.Elapsed.TotalSeconds)) s after up; disk file $(VmxSize $v.Dir) MiB"
  if (-not $r.Ok) { VmLogs $v.Name; return }
  $r = Guest $v.Distro 'i=0; until docker info >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 90 ] && break; sleep 1; done; for image in public.ecr.aws/docker/library/alpine:3.21 alpine:3.21; do timeout 80 docker run --rm $image uname -r 2>&1 && break; done | tail -9' 270
  $port = (Get-Content (Join-Path $v.Dir 'vm.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json).egressPort
  if (-not $port) { $port = ((Engine @('status', $v.Name)).Stdout | ConvertFrom-Json).egressPort }
  $p = Guest $v.Distro "g=`$(ip route | sed -n 's/^default via \([0-9.]*\).*/\1/p'); nc -z -w 5 `$g $port && echo reached `$g:$port || echo cannot reach `$g:$port"
  Row 'guest reaches the engine''s outbound proxy on Windows' 'finding' $p.Text
  $fw = @(Get-NetFirewallProfile -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) $($_.Enabled)" }) -join ', '
  Row 'Windows Firewall profiles' 'info' $fw
  Check 'Docker runs a container' ($r.Stdout -match 'WSL2') $r.Text

  SendFile $v.Distro $GuestProbe '/opt/wslprobe'
  SendFile $v.Distro (Join-Path $Here 'vite-app.sh') '/opt/vite-app.sh'
  $r = Guest $v.Distro 'tr -d "\r" </opt/vite-app.sh | sh' 240
  Check 'install Vite' $r.Ok $r.Text
  if (-not $r.Ok) { return }
  $null = Background 'wsl.exe' @('-d', $v.Distro, '-u', 'root', '--cd', '/persist/preview', '--exec', '/usr/bin/npx', 'vite', '--host', '127.0.0.1', '--port', '5173', '--strictPort')
  $null = Background 'wsl.exe' @('-d', $v.Distro, '-u', 'root', '--cd', '/persist/preview', '--exec', '/usr/bin/npx', 'vite', '--host', '0.0.0.0', '--port', '5174', '--strictPort')
  $r = Guest $v.Distro 'i=0; until nc -z 127.0.0.1 5173 && nc -z 127.0.0.1 5174; do i=$((i+1)); [ $i -gt 60 ] && exit 1; sleep 1; done' 90
  Check 'Vite is listening' $r.Ok $r.Text
  $ip = (Guest $v.Distro 'ip -4 addr show eth0').Stdout -replace '(?s).*inet (\d+\.\d+\.\d+\.\d+).*', '$1'
  $guest = @('--', 'wsl.exe', '-d', $v.Distro, '-u', 'root', '--exec', '/opt/wslprobe')
  $routes = @(
    @{ Name = 'mux: one wsl.exe'; Port = 41001; Args = @('--mode', 'mux', '--to', '5173') },
    @{ Name = 'proc: one wsl.exe per connection'; Port = 41002; Args = @('--mode', 'proc', '--to', '5173') },
    @{ Name = 'tcp: guest address (Vite opened to the network)'; Port = 41003; Args = @('--mode', 'tcp', '--guest-ip', $ip, '--to', '5174') })
  foreach ($r in $routes) {
    $f = Background $Probe (@('forward', '--listen', "$($r.Port)") + $r.Args + $guest)
    if (-not (WaitText $f 'ready')) { Row $r.Name 'FAIL' "forwarder did not start: $(Decode $f.Err)" }
  }
  $routes += @{ Name = 'WSL''s own localhost forwarding'; Port = 5173 }
  # Twice in turn, so no route benefits from Vite being warm.
  $null = Run 'node' @((Join-Path $Here 'preview.mjs'), '5173', 'warm-up') 120
  foreach ($round in 1, 2) {
    foreach ($r in $routes) {
      $edit = @('wsl.exe', '-d', $v.Distro, '-u', 'root', '--exec', '/bin/sh', '-c', 'echo // >> /persist/preview/src/m7.js')
      $page = Run 'node' (@((Join-Path $Here 'preview.mjs'), "$($r.Port)", $r.Name) + $edit) 120
      Check "$($r.Name), round $round" $page.Ok $page.Text
    }
  }
  VmLogs $v.Name
}

function Part-runtime {
  Heading 'The engine with the packaged-app profile (one try)'
  $v = New-Vm 'apps' @('--runtime')
  Check 'up --runtime' $v.Up.Ok "$($v.Up.S) s; $($v.Up.Text)"
  VmLogs $v.Name
}

function Part-cluster {
  Heading 'The engine with its Kubernetes layer (one try)'
  $v = New-Vm 'k3s' @('--cluster')
  Check 'up --cluster' $v.Up.Ok "$($v.Up.S) s; $(if (-not $v.Up.Ok) { $v.Up.Text })"
  if (-not $v.Up.Ok) { VmLogs $v.Name; return }
  $r = Engine @('shell', $v.Name, '--root', '--', 'k3s kubectl get nodes')
  Check 'node is Ready' ($r.Stdout -match '\sReady\s') $r.Text
  Row 'disk file' 'measured' "$(VmxSize $v.Dir) MiB"
  VmLogs $v.Name
}

# --- Part 'refusals': the rules above, tested against distros that stand for
# somebody else's. They live outside our folder and are never claimed.
function As-Owner($registration, [scriptblock]$ownerCode) {
  $keepMade = $script:Made; $script:Made = @($registration)
  try { & $ownerCode } finally { $script:Made = $keepMade }
}
function New-Foreign([string]$foreignName) {
  $r = Wsl @('--import', $foreignName, (Join-Path $elsewhere ([guid]::NewGuid().ToString('N'))), (Rootfs), '--version', '2') 180
  if (-not $r.Ok) { throw "test set-up failed: $($r.Text)" }
  $f = @(Registrations | Where-Object { $_.Name -eq $foreignName })[0] | Select-Object Id, Name, Path, Vm
  As-Owner $f { $null = Guest $foreignName "echo $([guid]::NewGuid()) >/root/marker" }
  $f
}
# Its registration, plus a checksum of its programs, home and WSL settings.
function Fingerprint([string]$foreignName) {
  $f = @(Registrations | Where-Object { $_.Name -eq $foreignName })
  if ($f.Count -ne 1) { return "registered $($f.Count) times" }
  $sum = As-Owner $f[0] { Guest $foreignName 'cat /root/marker; { find /bin /sbin /usr /lib /root /home /opt -xdev -type f | sort | xargs md5sum; ls -l /etc/wsl.conf 2>&1; } | md5sum' }
  "$($f[0].Id) $($f[0].Path) $($sum.Text -replace '\s+', ' ')"
}
function With-Stub([string]$stubbed, [scriptblock]$fake, [scriptblock]$stubCode) {
  $real = (Get-Item "function:$stubbed").ScriptBlock
  Set-Item "function:script:$stubbed" $fake
  try { & $stubCode } finally { Set-Item "function:script:$stubbed" $real }
}
# Passes only if the run stopped, and for the expected reason.
function Expect-Stop([string]$what, [string]$because, [scriptblock]$stopCode) {
  $keepFailures = $script:Failures; $script:Muted = $true; $thrown = ''
  try { & $stopCode | Out-Null } catch { $thrown = " (also: $_)" }
  $why = $script:Unsafe
  $script:Unsafe = $null; $script:Muted = $false; $script:Failures = $keepFailures
  Check $what ([bool]$why -and $why -match $because) $(if ($why) { $why } else { "it did NOT stop$thrown" })
}
function Part-test-clash { $null = ImportRaw 'x' }
function Part-test-leave {
  $d = ImportRaw 'left'
  $null = Background 'wsl.exe' @('-d', $d.Name, '--exec', '/bin/sleep', '600')
  $null = New-Vm 'left'
  $script:Seen = @($script:Made).Count
  throw 'on purpose'
}
function Part-test-next { $script:Next = "ran, $(@(Get-Distros | Where-Object { $_.Path -like "$Work\*" }).Count) of our distros left, $(@($script:Started).Count) programs left" }

function Part-refusals {
  if ($env:CI -ne 'true') { throw 'only for throwaway CI machines' }
  Heading 'Does this script leave alone what is not its own?'
  $elsewhere = Full (Join-Path ([IO.Path]::GetTempPath()) "not-ours-$([guid]::NewGuid().ToString('N'))")
  $null = New-Item -ItemType Directory $elsewhere
  $failing = { [pscustomobject]@{ Ok = $false; Code = 1; Text = 'made to fail'; Stdout = ''; S = 0 } }
  $lost = { [pscustomobject]@{ Ok = $false; Code = 'lost'; Text = ''; Stdout = ''; S = 0 } }
  $empty = { [pscustomobject]@{ Ok = $true; Code = 0; Text = ''; Stdout = ''; S = 0 } }

  Row 'distros at the start' 'info' "$(@(Get-Distros).Count)"
  Expect-Stop 'listing fails, no distro registered' 'listing the distros failed' { With-Stub 'Wsl' $failing { ImportRaw 'x' } }

  # Two distros of "somebody else", with the names our next ones will want.
  $clash = New-Name 'clash'
  $theirs = @((New-Foreign $clash), (New-Foreign "appliance-vm-$clash"))
  $was = @($theirs | ForEach-Object { Fingerprint $_.Name })
  Row 'somebody else''s distros' 'info' ($was -join '; ')

  Expect-Stop 'listing fails, distros registered' 'listing the distros failed' { With-Stub 'Wsl' $failing { ImportRaw 'x' } }
  Expect-Stop 'wsl.exe leaves a distro out of its list' 'or their names differ' { With-Stub 'Wsl' $empty { ImportRaw 'x' } }
  Expect-Stop 'the exit code of the listing stays lost' 'listing the distros failed: exit lost' { With-Stub 'Wsl' $lost { ImportRaw 'x' } }
  $script:Tries = 0; $realWsl = (Get-Item function:Wsl).ScriptBlock
  $found = With-Stub 'Wsl' { param([string[]]$list) $script:Tries++; if ($script:Tries -le 2) { & $lost } else { & $realWsl $list } } { @(Get-Distros).Count }
  Check 'lost twice, then read' ($found -eq 2 -and $script:Tries -eq 3 -and -not $script:Unsafe) "$found distros after $script:Tries tries"
  $lxssWas = $script:Lxss; $script:Lxss = 'HKCU:\Software\wslproof-not-there'
  Expect-Stop 'the registry list is missing' 'listing the distros|or their names differ' { ImportRaw 'x' }
  $script:Lxss = $lxssWas

  With-Stub 'New-Name' { $clash } {
    Expect-Stop 'name taken: plain import' 'already exists' { ImportRaw 'x' }
    Expect-Stop 'name taken: engine VM' 'already exists' { New-Vm 'x' }
    $script:Next = 'did not run'
    Expect-Stop 'name taken: the whole run stops' 'already exists' { Run-Parts 'test-clash', 'test-next' }
    Check 'name taken: the next part' ($script:Next -eq 'did not run') $script:Next
  }
  Check 'name taken: the engine was never started' (-not (Test-Path (Join-Path $env:HOME ".appliance\vm\$clash"))) ''
  Expect-Stop 'run a command in a distro that is not ours' 'was not made by this run' { Guest $clash 'echo touched >/root/marker' }
  Expect-Stop 'terminate one' 'was not made by this run' { Wsl @('--terminate', $clash) }
  Expect-Stop 'unregister one' 'was not made by this run' { Wsl @('--unregister', $clash) }
  Expect-Stop 'remove one' 'was not made by this run' { Remove-Ours $clash }
  Expect-Stop 'let the engine delete one' 'was not made by this run' { Engine @('delete', $clash) }
  Expect-Stop 'let the test program terminate one' 'was not made by this run' { Run $Probe @('bench', '--terminate', $clash) }

  # A distro that takes the name after our check, while the engine starts.
  $log = Join-Path $Work 'fake.log'; $fake = Join-Path $Work 'fake.cmd'; $late = New-Name 'late'
  [IO.File]::WriteAllText($fake, "@echo off`r`necho %1>>""$log""`r`nif ""%1""==""up"" wsl.exe --import appliance-vm-%2 ""$elsewhere\late"" ""$(Rootfs)"" --version 2`r`n")
  $vmWas = $script:Vm; $script:Vm = $fake
  Expect-Stop 'name taken while the engine starts' 'not by our import' { With-Stub 'New-Name' { $late } { New-Vm 'x' } }
  $script:Vm = $vmWas
  $calls = @(Get-Content $log) -join ', '
  $f = @(Registrations | Where-Object { $_.Name -eq "appliance-vm-$late" })
  Check 'that one is still there, and the engine got no more calls' ($f.Count -eq 1 -and $calls -eq 'create, up') "engine calls: $calls"
  if ($f.Count -eq 1) { As-Owner $f[0] { Remove-Ours $f[0].Name } }

  # A failed import gives no right to the name.
  $bad = Join-Path $Work 'bad.tar.gz'; [IO.File]::WriteAllText($bad, 'not an archive')
  $d = With-Stub 'Rootfs' { $bad } { ImportRaw 'bad' }
  Check 'a failed import claims nothing' (-not $d.Result.Ok -and @($script:Made).Count -eq 0 -and -not $script:Unsafe) "exit $($d.Result.Code): $($d.Result.Text)"
  Expect-Stop 'and its name cannot be used' 'was not made by this run' { Remove-Ours $d.Name }

  # Ours is removed behind our back, and somebody else takes the name.
  $d = ImportRaw 'swap'
  $null = Wsl @('--unregister', $d.Name)
  Expect-Stop 'ours is gone: use it' 'no longer the distro' { Guest $d.Name 'true' }
  $f = New-Foreign $d.Name
  $swapWas = Fingerprint $d.Name
  Expect-Stop 'our name, another distro: use it' 'no longer the distro' { Guest $d.Name 'echo touched >/root/marker' }
  Expect-Stop 'our name, another distro: remove it' 'no longer the distro' { Remove-Ours $d.Name }
  Expect-Stop 'our name, another distro: clean-up after a part' 'no longer the distro' { Clear-Part }
  $swapNow = Fingerprint $d.Name
  Check 'that distro is unchanged' ($swapNow -eq $swapWas) $swapNow
  $script:Made = @()
  As-Owner $f { Remove-Ours $f.Name }

  $d = ImportRaw 'path'
  $pathWas = $script:Made[0].Path; $script:Made[0].Path = "$elsewhere\moved"
  Expect-Stop 'same id, another folder: use it' 'no longer the distro' { Guest $d.Name 'true' }
  Expect-Stop 'same id, another folder: remove it' 'no longer the distro' { Remove-Ours $d.Name }
  $script:Made[0].Path = $pathWas
  Remove-Ours $d.Name
  Check 'with the right folder it is removed' (@(Get-Distros | Where-Object { $_.Name -eq $d.Name }).Count -eq 0) ''

  # Parts that use the network all distros share.
  As-Owner $theirs[0] { $script:Busy = Launch 'wsl.exe' @('-d', $clash, '--exec', '/bin/sleep', '900') }
  Start-Sleep 3
  Expect-Stop 'somebody else''s distro is running' 'another distro is running' { Run-Parts 'shared' }
  Check 'and it keeps running' (-not $script:Busy.Process.HasExited) ''
  $script:Busy.Process.Kill()
  foreach ($t in $theirs) { As-Owner $t { $null = Wsl @('--terminate', $t.Name) } }
  $r = Wsl @('--list', '--running', '--quiet')
  Row 'wsl --list --running, none running' 'info' "exit $($r.Code): $($r.Text)"
  Expect-Stop 'listing the running distros fails' 'listing the running distros failed' {
    With-Stub 'Get-Distros' { [pscustomobject]@{ Name = 'x' } } { With-Stub 'Wsl' $failing { Assert-Alone } }
  }
  $profileWas = $env:USERPROFILE; $env:USERPROFILE = $elsewhere
  [IO.File]::WriteAllText((Join-Path $elsewhere '.wslconfig'), "[wsl2]`r`nnetworkingMode=mirrored`r`n")
  Expect-Stop 'WSL shares the PC''s own network' 'networkingMode' { Assert-Alone }
  $env:USERPROFILE = $profileWas
  Assert-Alone
  Check 'once their distros are stopped, it goes on' $true ''

  # A part that fails half way, with a distro, a VM and a program left over.
  $script:Next = 'did not run'; $keepFailures = $script:Failures; $script:Muted = $true
  Run-Parts 'test-leave', 'test-next'
  $script:Muted = $false; $script:Failures = $keepFailures
  Check 'clean-up between parts' ($script:Seen -eq 2 -and -not $script:Unsafe -and $script:Next -eq 'ran, 0 of our distros left, 0 programs left') "left by the first part: $script:Seen distros; the next part: $script:Next; $script:Unsafe"

  for ($n1 = 0; $n1 -lt 2; $n1++) {
    $nowIs = Fingerprint $theirs[$n1].Name
    Check "somebody else's distro $($n1 + 1) is unchanged after all this" ($nowIs -eq $was[$n1]) $nowIs
  }
  foreach ($t in $theirs) { As-Owner $t { Remove-Ours $t.Name } }
  Remove-Item -Recurse -Force $elsewhere
}

$script:Before = @()
try {
  $env:HOME = Join-Path $Work 'home'
  New-Item -ItemType Directory $env:HOME | Out-Null
  foreach ($name in 'Vm', 'Probe', 'GuestProbe') {
    $value = Get-Variable $name -ValueOnly
    if ($value) { Set-Variable $name (Resolve-Path $value).Path }
  }
  $script:Before = @(Get-Distros)
  Run-Parts $Part
} catch { $script:Failures++; Say "`n**Stopped:** $_" }
finally {
  $after = @()
  try { Clear-Part; if (-not $script:Unsafe) { $after = @(Get-Distros) } } catch { $script:Failures++; Say "`n**Clean-up failed:** $_"; if (-not $script:Unsafe) { $script:Unsafe = "$_" } }
  $env:HOME = $OldHome
  Heading 'Clean-up'
  if ($script:Unsafe) {
    # Not even our own things are removed now: somebody has to look first.
    Row 'stopped' 'FAIL' "$script:Unsafe. Nothing more was removed"
    foreach ($m in $script:Made) { Row 'maybe left' 'info' "$($m.Name) $($m.Id) in $($m.Path)" }
    Row 'temporary folder' 'info' "kept: $Work"
  } else {
    $same = @($script:Before | Where-Object { $b = $_; @($after | Where-Object { $_.Id -eq $b.Id -and $_.Name -eq $b.Name -and $_.Path -eq $b.Path }).Count -eq 1 })
    Check 'distros that were here before are still here' ($same.Count -eq @($script:Before).Count) "$($same.Count) of $(@($script:Before).Count)"
    Start-Sleep 1
    Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
    Check 'nothing of ours is left' (-not (Test-Path $Work)) "temporary folder removed: $(-not (Test-Path $Work))"
  }
}
Write-Host "`n$($script:Failures) failed. Results: $Results"
exit $(if ($script:Unsafe) { 2 } elseif ($script:Failures) { 1 } else { 0 })
