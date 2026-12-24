<#
.SYNOPSIS
  Experiment, not product code: can Windows VMs be proven on this computer?

.DESCRIPTION
  Works in Windows PowerShell 5.1, needs no administrator rights, and changes
  nothing it did not make:
    - it creates WSL distros with random names and removes only those;
    - the engine gets a temporary home folder, so ~/.appliance is not used;
    - it never runs `wsl --shutdown`, `--update`, `--install` or `--set-default`,
      and never edits .wslconfig.
  Results go to <Out>\results.md. Nothing is uploaded.

.EXAMPLE
  .\prove.ps1 -Vm appliance-vm.exe -Probe wslprobe.exe -GuestProbe wslprobe
#>
param(
  [ValidateSet('facts', 'raw', 'engine', 'transport', 'shared', 'preview', 'cluster', 'runtime')]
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
$Id = -join ((97..122) | Get-Random -Count 6 | ForEach-Object { [char]$_ })
$Work = Join-Path ([IO.Path]::GetTempPath()) "wslproof-$Id"
New-Item -ItemType Directory -Force $Work, $Out | Out-Null
$Out = (Resolve-Path $Out).Path
$Results = Join-Path $Out 'results.md'
$script:Made = @()       # distros this run created, the only ones it may remove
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
  $script:N++
  Trace "$file $arguments"
  $base = Join-Path $Work ("run-{0:d4}" -f $script:N)
  if (-not $stdin) { $stdin = "$base.in"; [IO.File]::WriteAllText($stdin, '') }
  $opt = @{ FilePath = $file; PassThru = $true; NoNewWindow = $true; RedirectStandardInput = $stdin
    RedirectStandardOutput = "$base.out"; RedirectStandardError = "$base.err" }
  if ($arguments) { $opt.ArgumentList = (($arguments | ForEach-Object { Quote $_ }) -join ' ') }
  $p = Start-Process @opt
  $null = $p.Handle   # PowerShell 5.1 loses the exit code without this
  [pscustomobject]@{ Process = $p; Out = "$base.out"; Err = "$base.err" }
}
function Run([string]$file, [string[]]$arguments, [int]$seconds = 60, [string]$stdin) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $r = Launch $file $arguments $stdin
  $done = $r.Process.WaitForExit($seconds * 1000)
  if (-not $done) { try { $r.Process.Kill() } catch { } }
  $text = ((Decode $r.Out) + "`n" + (Decode $r.Err)).Trim()
  [pscustomobject]@{
    Ok = ($done -and $r.Process.ExitCode -eq 0); Code = $(if ($done) { $r.Process.ExitCode } else { 'timeout' })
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
function Distros { @((Wsl @('--list', '--quiet')).Stdout -split "`r?`n" | ForEach-Object { $_.Trim() }) }
function Claim([string]$distro) {
  if ((Distros) -contains $distro) { throw "$distro already exists; not touching it" }
  $script:Made += $distro
}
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
  $name = "wslproof-raw-$Id-$suffix"
  Claim $name
  $r = Wsl @('--import', $name, (Join-Path $Work $name), (Rootfs), '--version', '2') 180
  [pscustomobject]@{ Name = $name; Result = $r; Dir = (Join-Path $Work $name) }
}
function Remove-Distro([string]$distro) {
  if ($script:Made -notcontains $distro) { throw "$distro is not ours" }
  if ((Distros) -contains $distro) {
    $null = Wsl @('--terminate', $distro)
    $null = Wsl @('--unregister', $distro)
  }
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
  Row 'Distros already here' 'info' "$(@(Distros | Where-Object { $_ }).Count) (left alone)"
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
    Remove-Distro $d.Name
    Check "round $i removed" ((Distros) -notcontains $d.Name) ''
  }
  # `--` hands the command line to the guest's login shell; `--exec` does not.
  $d = ImportRaw 'quote'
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
  Remove-Distro $d.Name
  Row 'import' 'measured' (Spread $import)
  Row 'first command (boots it)' 'measured' (Spread $boot)
  Row 'next command' 'measured' (Spread $again)
}

function Engine([string[]]$arguments, [int]$seconds = 120) { Run $Vm $arguments $seconds }
function New-Vm([string]$suffix, [string[]]$flags) {
  $name = "wslproof-$Id-$suffix"
  Claim "appliance-vm-$name"
  $c = Engine @('create', $name)
  if (-not $c.Ok) { throw "create failed: $($c.Text)" }
  $u = Engine (@('up', $name, '--timeout', '600') + @($flags | Where-Object { $_ })) 660
  [pscustomobject]@{ Name = $name; Distro = "appliance-vm-$name"; Create = $c; Up = $u; Dir = (Join-Path $env:HOME ".appliance\vm\$name") }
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
    if (-not $vm1.Up.Ok) { VmLogs $vm1.Name; Row "round $i start" 'FAIL' $vm1.Up.Text; if ($i -ge 2 -and -not $first.Count) { Row 'remaining rounds' 'not run' 'two starts failed'; break }; continue }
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
    Check "round $i delete" ($r.Ok -and (Distros) -notcontains $vm1.Distro -and -not (Test-Path $vm1.Dir)) $r.Text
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
  $r = Run $Probe @('bench', '--port', '47111', '--guest-ip', $ip, '--terminate', $d.Name, '--out', $table, '--', 'wsl.exe', '-d', $d.Name, '-u', 'root', '--exec', '/opt/wslprobe') 1200
  Say "| finished | $(if ($r.Code -is [int]) { 'info' } else { 'FAIL' }) | exit $($r.Code) after $($r.S) s |`n"
  Say (Decode $table)
  if (-not $r.Ok) { $script:Failures++; Say "`n~~~`n$($r.Text -replace '(?m)^\|.*\r?\n', '')`n~~~" }
  Remove-Distro $d.Name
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
  $r = Guest $v.Distro 'i=0; until docker info >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 90 ] && break; sleep 1; done; timeout 90 docker run --rm public.ecr.aws/docker/library/alpine:3.21 uname -r 2>&1 | tail -5' 180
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
  $r = Engine @('shell', $v.Name, '--root', '--', 'k3s kubectl get nodes')
  Check 'node is Ready' ($r.Stdout -match '\sReady\s') $r.Text
  Row 'disk file' 'measured' "$(VmxSize $v.Dir) MiB"
  VmLogs $v.Name
}

try {
  $env:HOME = Join-Path $Work 'home'
  New-Item -ItemType Directory -Force $env:HOME | Out-Null
  foreach ($name in 'Vm', 'Probe', 'GuestProbe') {
    $value = Get-Variable $name -ValueOnly
    if ($value) { Set-Variable $name (Resolve-Path $value).Path }
  }
  foreach ($p in $Part) {
    $w = [Diagnostics.Stopwatch]::StartNew()
    try { & "Part-$p" } catch { Row $p 'FAIL' "stopped: $_ $($_.ScriptStackTrace)" }
    Write-Host "[$p took $([math]::Round($w.Elapsed.TotalSeconds)) s]"
  }
} finally {
  foreach ($p in $script:Started) { try { if (-not $p.HasExited) { $p.Kill() } } catch { } }
  if ($Vm) {
    foreach ($d in $script:Made -like 'appliance-vm-*') {
      $vmName = $d.Substring('appliance-vm-'.Length)
      $null = Engine @('stop', $vmName); $null = Engine @('delete', $vmName)
    }
  }
  foreach ($d in $script:Made) { Remove-Distro $d }
  $left = @(Distros | Where-Object { $_ -match $Id })
  $env:HOME = $OldHome
  Start-Sleep 1
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
  Heading 'Clean-up'
  Check 'nothing of ours is left' ($left.Count -eq 0 -and -not (Test-Path $Work)) "distros left: $($left.Count); temporary folder removed: $(-not (Test-Path $Work))"
}
Write-Host "`n$($script:Failures) failed. Results: $Results"
exit $(if ($script:Failures) { 1 } else { 0 })
