# Runs as administrator on a throwaway CI machine only: it adds users,
# stops IIS and changes the firewall. Every finding is a RESULT line.
param([string]$Bin, [string]$Out, [string]$Parts)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$todo = $Parts -split ' '
$root = 'C:\spike'
$p = "$root\port80.exe"
$name = 'demo.appliance.localhost'
$url = "http://$name/"
New-Item -ItemType Directory -Force $root, "$root\run", $Out | Out-Null
$Out = (Resolve-Path $Out).Path
Copy-Item $Bin $p
icacls $Out /grant '*S-1-5-32-545:(OI)(CI)M' /q | Out-Null
icacls "$root\run" /grant '*S-1-5-32-545:(OI)(CI)M' /q | Out-Null
$results = "$Out\results.txt"
Set-Content $results '' -NoNewline

function Flat($text) { return ((@($text) | ForEach-Object { "$_" }) -join ' ') -replace '[\r\n|]+', ' ' -replace '\s+$', '' }
function Row($verdict, $area, $what, $text) {
  $flat = Flat $text
  if ($flat.Length -gt 600) { $flat = $flat.Substring(0, 600) }
  $line = "RESULT|$verdict|$area|$what|$flat"
  Write-Host $line
  Add-Content $results $line -Encoding utf8
}
# PASS if the output has the pattern.
function Want($pattern, $area, $what, $text) {
  if ((Flat $text) -match $pattern) { Row 'PASS' $area $what $text } else { Row 'FAIL' $area $what $text }
}
function Section($title) { Write-Host "`n===== $title" }

$credentials = @{}
foreach ($user in 'alice', 'bob') {
  $bytes = [byte[]]::new(18)
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $secret = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force
  New-LocalUser $user -Password $secret | Out-Null
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
  $credentials[$user] = [pscredential]::new("$env:COMPUTERNAME\$user", $secret)
  foreach ($folder in '', '\tmp', '\local', '\roaming') { New-Item -ItemType Directory -Force "$root\$user$folder" | Out-Null }
  icacls "$root\$user" /inheritance:r /grant "${user}:(OI)(CI)F" '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' /q | Out-Null
}

$script:count = 0
# Start a command as that user ('admin' = the runner itself); returns its number.
function Launch($user, $log, $command) {
  $script:count++
  $id = $script:count
  $file = "$root\run\$id.cmd"
  $place = "$root\$user"
  $lines = @('@echo off')
  if ($user -ne 'admin') {
    $lines += "set USERPROFILE=$place", "set TEMP=$place\tmp", "set TMP=$place\tmp", "set LOCALAPPDATA=$place\local", "set APPDATA=$place\roaming", "cd /d $place"
  }
  $lines += "$command > `"$log`" 2>&1", "echo done > $root\run\$id.done"
  Set-Content $file $lines -Encoding ascii
  $start = @{ FilePath = "$env:SystemRoot\System32\cmd.exe"; ArgumentList = @('/d', '/c', $file); WorkingDirectory = $root; WindowStyle = 'Hidden' }
  if ($user -ne 'admin') { $start.Credential = $credentials[$user] }
  Start-Process @start
  return $id
}
function Read-Log($log) { if (Test-Path $log) { return (Get-Content $log -Raw) } else { return '' } }
# Run to the end and return what it printed.
function Invoke-As($user, $command, $seconds = 30) {
  $log = "$root\run\out-$($script:count + 1).txt"
  $id = Launch $user $log $command
  for ($i = 0; $i -lt $seconds * 10 -and -not (Test-Path "$root\run\$id.done"); $i++) { Start-Sleep -Milliseconds 100 }
  return (Read-Log $log)
}
# Start and wait until it says how it went.
function Start-As($user, $logName, $command, [switch]$MayFail) {
  $log = "$Out\$logName"
  Remove-Item $log -ErrorAction SilentlyContinue
  $null = Launch $user $log $command
  for ($i = 0; $i -lt 150; $i++) {
    if ((Read-Log $log) -match 'LISTENING|HOLDING|REFUSED|SQUATTING') { break }
    Start-Sleep -Milliseconds 100
  }
  $said = Read-Log $log
  # A test against something that never started would prove nothing.
  if (-not $MayFail -and $said -notmatch 'LISTENING|HOLDING|SQUATTING') { Row 'FAIL' harness "did not start: $command" $said }
  return $said
}
function Stop-Ours { Get-Process port80, fw-loopback, fw-wildcard -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 700 }
$state = "$root\alice\st"
function Check { return (Invoke-As 'alice' "$p check --state $state") }

Section 'This machine'
$os = Get-CimInstance Win32_OperatingSystem
Row 'INFO' machine 'system' "$($os.Caption) $($os.Version) $env:PROCESSOR_ARCHITECTURE; this script runs as administrator: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"
Row 'INFO' machine 'on port 80 before we start' "$(& $p listeners); IIS service: $((Get-Service W3SVC -ErrorAction SilentlyContinue).Status); names reserved on port 80: $((netsh http show urlacl) -match ':80/')"
Row 'INFO' machine 'port ranges Windows has set aside' ((netsh int ipv4 show excludedportrange protocol=tcp) -match '^\s+\d')
Stop-Service W3SVC, WAS -Force -ErrorAction SilentlyContinue
Start-Sleep 2
$groups = Invoke-As 'alice' 'whoami /user /groups'
Want 'S-1-16-8192' machine 'tests run as an ordinary user: medium integrity' ([regex]::Match($groups, 'Mandatory Label.*').Value)
if ($groups -and $groups -notmatch 'S-1-5-32-544') { Row 'PASS' machine 'that user is not an administrator' 'the Administrators group is not in its token' } else { Row 'FAIL' machine 'that user is not an administrator' $groups }

if ($todo -contains 'bind') {
Section '1. Binding'
Row 'INFO' bind 'who has port 80 now that IIS is stopped' "$(& $p listeners) ."
Want '127.0.0.1:80: ok.*::1.:80: ok' bind 'ordinary user binds 127.0.0.1 and ::1 with default settings' (Invoke-As 'alice' "$p bind")
Want '443: ok.*443: ok' bind 'the same for 443' (Invoke-As 'alice' "$p bind --port 443")
$text = Invoke-As 'alice' "$p matrix `"one user`"" 400
Set-Content "$Out\matrix.txt" $text
$text += Invoke-As 'alice' "$p race"
$text += Invoke-As 'alice' "$p restart"
Write-Host $text
$text -split '\r?\n' | Where-Object { $_ -match '^RESULT' } | Add-Content $results -Encoding utf8

Section 'Another user against a running gateway'
$log = Start-As 'alice' 'gw.log' "$p serve --state $state"
Want 'port=80 families=2' bind 'the gateway starts on both addresses' $log
foreach ($rival in 'bob', 'admin') {
  $bad = @(); $held = @()
  foreach ($at in '0.0.0.0', ':: --dual', '127.0.0.1', '::1') {
    foreach ($mode in 'plain', 'reuse', 'exclusive') {
      $first, $rest = $at -split ' ', 2
      $said = Start-As $rival 'rival.log' "$p hold $first $mode rival $rest --secs 6" -MayFail
      if ($said -match 'HOLDING') { $held += "$at $mode" }
      if ((Check) -notmatch 'VERDICT OURS') { $bad += "$at $mode" }
      Get-Process port80 -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -notmatch 'alice' } | Stop-Process -Force
    }
  }
  $who = if ($rival -eq 'admin') { 'an administrator' } else { 'another user' }
  Want '^0 of 12' exclusive "$who, gateway first: takes traffic from the gateway" "$($bad.Count) of 12 ways worked [$($bad -join ', ')]; the rival could listen beside it, without getting loopback traffic, in: [$($held -join ', ')]"
}
Want 'another user' access 'another user opens an app directly' (Invoke-As 'bob' "curl.exe -s --max-time 5 $url")
Want 'route=r-demo' access 'the owner opens the same app' (Invoke-As 'alice' "curl.exe -s --max-time 5 $url")
$null = Invoke-As 'bob' "$p hit-and-run" 120
Start-Sleep 1
$hits = (Read-Log "$Out\gw.log") -split '\r?\n' | Where-Object { $_ -match 'path=/hit-and-run' }
Want '^0 of' access "another user asks and hangs up at once, 200 times: requests taken for the owner's" "$(@($hits | Where-Object { $_ -match 'peer_user=\[ours\]' }).Count) of $(@($hits).Count) that arrived"
$took = @((Read-Log "$Out\gw.log") -split '\r?\n' | ForEach-Object { if ($_ -match 'lookup_us=(\d+)') { [int]$Matches[1] } } | Sort-Object)
Row 'INFO' access 'time to know the user of a connection, in microseconds' "median $($took[[int]($took.Count / 2)]), most $($took[-1]), of $($took.Count)"
Stop-Ours

Section 'A listener with no options set, for comparison'
foreach ($rival in 'alice', 'bob', 'admin') {
  $null = Start-As 'alice' 'naive.log' "$p hold 127.0.0.1 plain naive --secs 40"
  $said = Start-As $rival 'rival.log' "$p hold 127.0.0.1 reuse rival --secs 15" -MayFail
  $answers = 1..8 | ForEach-Object { & $p ask 127.0.0.1 }
  $who = switch ($rival) { 'alice' { 'the same user' } 'bob' { 'another user' } 'admin' { 'an administrator' } }
  Row 'INFO' exclusive "without SO_EXCLUSIVEADDRUSE, $who joins 127.0.0.1:80 with SO_REUSEADDR" "$said -> 8 connections answered by: $(($answers | Group-Object | ForEach-Object { "$($_.Name) x$($_.Count)" }) -join ', ')"
  Stop-Ours
}

Section 'Somebody else was first'
$null = Start-As 'bob' 'rival.log' "$p hold 0.0.0.0 plain bob --secs 60"
Want 'port=7480' fallback 'another server listens on every address: the gateway moves aside' (Start-As 'alice' 'gw.log' "$p serve --state $state")
Want '^bob$' fallback '  and that server keeps answering on 127.0.0.1' (& $p ask 127.0.0.1)
Stop-Ours
$null = Start-As 'bob' 'rival.log' "$p hold ::1 plain bob --secs 60"
Want 'port=7480' fallback 'only ::1 is taken: the gateway takes neither half and moves' (Start-As 'alice' 'gw.log' "$p serve --state $state")
Stop-Ours

}
if ($todo -contains 'identity') {
Section 'Is it ours?'
$null = Start-As 'alice' 'gw.log' "$p serve --state $state"
Want 'VERDICT OURS' identity 'the real gateway is recognised' (Check)
Want "program=port80.exe" identity 'the system itself names the listener, without asking it' (Invoke-As 'alice' "$p listeners")
$pipe = (Get-Content "$state\pipe" -Raw).Trim()
New-Item -ItemType Directory -Force "$root\bob\st" | Out-Null
Set-Content "$root\bob\st\pipe" $pipe -NoNewline
Want 'REFUSED error 5' identity 'another user cannot open the private channel, even knowing its name' (Invoke-As 'bob' "$p control --state $root\bob\st pid")
Stop-Ours
$null = Start-As 'bob' 'squat.log' "$p squat $pipe"
Want 'REFUSED the pipe belongs to' identity "another user takes a stopped gateway's pipe name: the owner notices" (Invoke-As 'alice' "$p control --state $state pid")
Stop-Ours
$null = Start-As 'bob' 'fake.log' "$p fake"
$log = Start-As 'alice' 'gw.log' "$p serve --state $state"
$check = Check
Want 'header=OURS' identity "impostor of another user: today's header check is fooled (PASS = shown)" $check
Want 'both-ends=not-ours .our gateway does not have this connection.*both-ends=not-ours .our gateway does not have this connection' identity 'impostor of another user: both-ends check sees through it' $check

Section 'Fallback'
Want 'port=7480.*held by .*program=port80.exe' fallback '80 taken: moves to a numbered port and names the program that has it' $log
$address = (Invoke-As 'alice' "$p control --state $state `"address r-demo`"").Trim()
Want '^http://demo.appliance.localhost:7480/$' fallback 'the address comes from the gateway itself' $address
Want 'route=r-demo' fallback 'that address works' (Invoke-As 'alice' "curl.exe -s --max-time 5 $address")
Get-Process port80 -IncludeUserName | Where-Object { $_.UserName -match 'bob' } | Stop-Process -Force
Start-Sleep 2
Want '^http://demo.appliance.localhost/$' fallback '80 becomes free: the address loses its number by itself' (Invoke-As 'alice' "$p control --state $state `"address r-demo`"")
Want 'route=r-demo.*route=r-demo' fallback 'old and new address both work' (Invoke-As 'alice' "curl.exe -s $address $url")
Stop-Ours
# The same account, one side "as administrator" and one side not.
New-Item -ItemType Directory -Force "$root\admin" | Out-Null
icacls "$root\admin" /grant "${env:USERNAME}:(OI)(CI)F" /q | Out-Null
icacls $Out /grant "${env:USERNAME}:(OI)(CI)F" /q | Out-Null
Set-Content "$root\run\basic.cmd" "@whoami /groups > `"$Out\basic-groups.txt`"", "@$p serve --state $root\admin\st > `"$Out\basic.log`" 2>&1" -Encoding ascii
runas.exe /trustlevel:0x20000 "$env:SystemRoot\System32\cmd.exe /d /c $root\run\basic.cmd" | Out-Host
for ($i = 0; $i -lt 50 -and (Read-Log "$Out\basic.log") -notmatch 'LISTENING'; $i++) { Start-Sleep -Milliseconds 100 }
$level = [regex]::Match((Read-Log "$Out\basic-groups.txt"), 'Mandatory Label\\\w+').Value
$what = 'a program with administrator rights opens an app of the same user without them'
if ((Read-Log "$Out\basic.log") -match 'port=80' -and $level -match 'Medium') {
  $answer = curl.exe -s --max-time 5 $url
  Row 'INFO' access $what "$answer; $([regex]::Match((Read-Log "$Out\basic.log"), 'peer_user=\S+').Value)"
} else { Row 'NOT TESTED' access $what "could not start a gateway of this user without administrator rights: $level; $(Read-Log "$Out\basic.log")" }
Stop-Ours
foreach ($who in 'bob', 'alice') {
  $null = Start-As $who 'fake.log' "$p relay --to 7480"
  $null = Start-As 'alice' 'gw.log' "$p serve --state $state"
  $check = Check
  Want 'header=OURS' identity "relay run by ${who}: header check is fooled (PASS = shown)" $check
  Want 'both-ends=not-ours .our gateway does not have this connection.*both-ends=not-ours .our gateway does not have this connection' identity "relay run by ${who}: both-ends check sees through it" $check
  Stop-Ours
}
$null = Start-As 'alice' 'fake.log' "$p fake --state $state"
Row 'INFO' identity 'limit: a program of the SAME user that also replaces the private channel' ([regex]::Match((Check), 'VERDICT.*').Value)
Stop-Ours

Section '2. HTTP.sys and IIS'
@'
param($prefix, $tag)
$listener = New-Object Net.HttpListener
$listener.Prefixes.Add($prefix)
try { $listener.Start() } catch { "REFUSED $($_.Exception.InnerException.Message) $($_.Exception.Message)"; exit }
"HOLDING $prefix"
while ($true) {
  $context = $listener.GetContext()
  $bytes = [Text.Encoding]::ASCII.GetBytes("$tag`n")
  $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $context.Response.Close()
}
'@ | Set-Content "$root\http.ps1" -Encoding ascii
$http = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $root\http.ps1"
function Stop-Http { Get-Process powershell -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 1 }

$said = Start-As 'admin' 'http.log' "$http http://+:80/ httpsys" -MayFail
Row 'INFO' httpsys 'a web server on HTTP.sys (as IIS is) takes port 80' "$said; $(& $p listeners)"
Row 'INFO' httpsys 'it was first: an ordinary bind to loopback' (Invoke-As 'alice' "$p bind")
Want 'port=7480.*HTTP.sys' httpsys 'it was first: the gateway moves aside and names it' (Start-As 'alice' 'gw.log' "$p serve --state $state")
Want 'httpsys' httpsys 'it was first: its own site still answers' (curl.exe -s --max-time 5 http://localhost/)
Stop-Ours; Stop-Http

$null = Start-As 'alice' 'gw.log' "$p serve --state $state"
$said = Start-As 'admin' 'http.log' "$http http://+:80/ httpsys" -MayFail
Row 'INFO' httpsys 'the gateway was first: does HTTP.sys start?' "$said; $(& $p listeners)"
Want 'VERDICT OURS' httpsys 'the gateway was first: HTTP.sys takes nothing from it' (Check)
Stop-Http
foreach ($prefix in 'http://+:80/Temporary_Listen_Addresses/spike/', 'http://localhost:80/') {
  $said = Start-As 'bob' 'http.log' "$http $prefix httpsys-bob" -MayFail
  Row 'INFO' httpsys "the gateway was first: an ordinary user asks HTTP.sys for $prefix" $said
  Want 'VERDICT OURS' httpsys "  and takes nothing from the gateway" (Check)
  Stop-Http
}
Stop-Ours
$said = Start-As 'bob' 'http.log' "$http http://+:80/Temporary_Listen_Addresses/spike/ httpsys-bob" -MayFail
Row 'INFO' httpsys 'nobody there: an ordinary user makes HTTP.sys take port 80 through its public corner' "$said; $(& $p listeners)"
Stop-Http

# Could the gateway live inside HTTP.sys, sharing the port with IIS?
$sid = (Get-LocalUser alice).SID.Value
foreach ($prefix in 'http://demo.appliance.localhost:80/', 'http://*.appliance.localhost:80/') {
  $reserve = netsh http add urlacl url=$prefix sddl="D:(A;;GX;;;$sid)"
  # The weak wildcard, which is what IIS registers.
  $null = Start-As 'admin' 'http.log' "$http http://*:80/ httpsys" -MayFail
  $said = Start-As 'alice' 'shared.log' "$http $prefix shared-alice" -MayFail
  $lan = & $p network-address
  Row 'INFO' httpsys "sharing port 80 with IIS under $prefix (needs an administrator once)" "reservation: $(Flat $reserve); start: $said; loopback answers: $(curl.exe -s --max-time 5 $url); IIS's own site: $(curl.exe -s --max-time 5 http://localhost/); the network address answers: $(curl.exe -s --max-time 5 --resolve "${name}:80:$lan" $url)"
  Stop-Http
  $null = netsh http delete urlacl url=$prefix
}

Section '3. Ports set aside'
Stop-Service WAS -Force -ErrorAction SilentlyContinue
$made = netsh int ipv4 add excludedportrange protocol=tcp startport=80 numberofports=1 store=active
Row 'INFO' excluded "an administrator excludes port 80 with netsh ($(Flat $made)): binding then" (Invoke-As 'alice' "$p bind")
$null = netsh int ipv4 delete excludedportrange protocol=tcp startport=80 numberofports=1 store=active
foreach ($holder in 'admin', 'bob') {
  $who = if ($holder -eq 'admin') { 'an administrator' } else { 'an ordinary user' }
  $said = Start-As $holder 'reserve.log' "$p reserve --secs 40" -MayFail
  Row 'INFO' excluded "a program of $who reserves port 80, as virtual networks do" $said
  if ($said -match 'HOLDING') {
    Row 'INFO' excluded '  binding then, by another user' (Invoke-As 'alice' "$p bind")
    Row 'INFO' excluded '  the gateway then starts as' (Start-As 'alice' 'gw.log' "$p serve --state $state")
  }
  Stop-Ours
}

}
if ($todo -contains 'resolve') {
Section '4. From the network'
$null = New-NetFirewallRule -DisplayName spike-allow -Direction Inbound -Program $p -Action Allow -Profile Any
$null = Start-As 'alice' 'gw.log' "$p serve --state $state --any-user"
$null = Start-As 'bob' 'wild.log' "$p hold 0.0.0.0 plain wild --port 8099 --secs 600"
$lan = & $p network-address
Want '^wild -$' network "this machine's own network address: a wildcard listener answers (control), port 80 does not" "$(& $p ask $lan --port 8099) $(& $p ask $lan)"
$image = switch -Regex ($os.Version) { '26100' { 'ltsc2025' } '20348' { 'ltsc2022' } default { '' } }
$gateway = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'vEthernet (nat)' -ErrorAction SilentlyContinue).IPAddress
if ($image -and $gateway -and (Get-Command docker -ErrorAction SilentlyContinue) -and $env:PROCESSOR_ARCHITECTURE -eq 'AMD64') {
  $image = "mcr.microsoft.com/windows/nanoserver:$image"
  docker pull -q $image 2>&1 | Out-Host
  $control = docker run --rm $image curl.exe -s --http0.9 --max-time 8 "http://${gateway}:8099/" 2>&1
  $answer = docker run --rm $image cmd /c "curl.exe -sS --max-time 8 http://${gateway}/ 2>&1" 2>&1
  Want '^wild /.*(refused|timed out|Failed to connect|Could not connect)' network 'another computer (a container with its own network): wildcard answers (control) / port 80 does not' "$(Flat $control) / $(Flat $answer)"
} else { Row 'NOT TESTED' network 'another computer' "no container network here (image '$image', address '$gateway')" }
Stop-Ours

Section '5. Does the name resolve?'
$null = Start-As 'alice' 'gw.log' "$p serve --state $state --any-user"
Row 'INFO' resolve 'system resolver (getaddrinfo, from Rust)' (& $p resolve $name)
Row 'INFO' resolve 'system resolver for plain localhost, for comparison' (& $p resolve localhost)
Row 'INFO' resolve 'Resolve-DnsName' $(try { (Resolve-DnsName $name -ErrorAction Stop).IPAddress } catch { $_.Exception.Message })
Row 'INFO' resolve 'ping' (ping.exe -n 1 -w 500 $name | Where-Object { $_ } | Select-Object -First 1)
Row 'INFO' resolve "Invoke-WebRequest, PowerShell $($PSVersionTable.PSVersion), $([Runtime.InteropServices.RuntimeInformation]::FrameworkDescription)" $(try { (Invoke-WebRequest $url -TimeoutSec 10).Content } catch { $_.Exception.Message })
Row 'INFO' resolve 'Invoke-WebRequest, Windows PowerShell 5.1' (powershell.exe -NoProfile -Command "try { (Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 10).Content } catch { `$_.Exception.Message }")
if (Get-Command node -ErrorAction SilentlyContinue) { Row 'INFO' resolve "Node $(node -v)" (node -e "require('dns').lookup('$name',{all:true},(e,a)=>console.log(e?e.message:JSON.stringify(a)))") } else { Row 'NOT TESTED' resolve 'Node' 'not on this machine' }
if (Get-Command python -ErrorAction SilentlyContinue) { Row 'INFO' resolve "$(python -V)" ((python -c "import socket;print({a[4][0] for a in socket.getaddrinfo('$name',80)})" 2>&1) | Select-Object -Last 1) } else { Row 'NOT TESTED' resolve 'Python' 'not on this machine' }
$curl = ((curl.exe --version | Select-Object -First 1) -split ' ')[0..1] -join ' '
Want 'route=r-demo' resolve "Windows' own $curl" (Invoke-As 'alice' "$env:SystemRoot\System32\curl.exe -s --max-time 5 $url")

function Seen($path) { return ((Read-Log "$Out\gw.log") -split '\r?\n' | Where-Object { $_ -match "path=$([regex]::Escape($path)) " } | Select-Object -Last 1) }
function Browse($user, $browser, $exe, $address) {
  $place = if ($user -eq 'admin') { "$root\admin" } else { "$root\$user" }
  New-Item -ItemType Directory -Force "$place\p-$browser" | Out-Null
  if ($user -ne 'admin') { icacls "$place\p-$browser" /grant "${user}:(OI)(CI)F" /q | Out-Null }
  $arguments = if ($browser -eq 'firefox') { "--headless --no-remote --profile $place\p-firefox --screenshot $place\shot.png" }
  else { "--headless --disable-gpu --no-first-run --user-data-dir=$place\p-$browser --virtual-time-budget=4000 --screenshot=$place\shot-$browser.png" }
  $script:said = Invoke-As $user "`"$exe`" $arguments $address" 60
  Get-Process $browser -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}
$places = @{ chrome = 'Google\Chrome\Application\chrome.exe'; msedge = 'Microsoft\Edge\Application\msedge.exe'; firefox = 'Mozilla Firefox\firefox.exe' }
foreach ($browser in 'msedge', 'chrome', 'firefox') {
  $exe = $env:ProgramFiles, ${env:ProgramFiles(x86)} | ForEach-Object { "$_\$($places[$browser])" } | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $exe) { Row 'NOT TESTED' resolve $browser 'not on this machine'; continue }
  $version = "$browser $((Get-Item $exe).VersionInfo.ProductVersion)"
  $user = 'alice'
  Browse $user $browser $exe "http://$name/by-$browser"
  if (-not (Seen "/by-$browser")) {
    Row 'NOT TESTED' resolve "$version as the ordinary user" "it did not get as far as asking: $script:said"
    $user = 'admin'
    Browse $user $browser $exe "http://$name/by-$browser"
  }
  Want 'host=demo.appliance.localhost ' resolve "$version opens $url (run by $user)" "$(Seen "/by-$browser")"
  Browse $user $browser $exe "http://$name/toss"
  Row 'INFO' 'web page' "${version}: a page in one app sets a cookie for its neighbours by script" "neighbour got: $([regex]::Match("$(Seen '/caught.png')", 'site=.*cookie=[^\]]*\]').Value)"
  Browse $user $browser $exe 'http://elsewhere.localhost/embed'
  Want 'site=cross-site' 'web page' "${version}: a request made by a page of another site is marked so" ([regex]::Match("$(Seen '/embedded.png')", 'site=\S*').Value)
  # Start the log afresh, so the next browser is not judged by this one.
  Stop-Ours
  Copy-Item "$Out\gw.log" "$Out\gw-$browser.log"
  $null = Start-As 'alice' 'gw.log' "$p serve --state $state --any-user"
}
Want '421' 'web page' "a page's own domain pointed at 127.0.0.1 gets nothing" (curl.exe -s -o NUL -w '%{http_code}' --resolve evil.test:80:127.0.0.1 http://evil.test/)
Want 'route=r-demo' names 'the same route under app.<instance>.appliance.cloud' (curl.exe -s --resolve app.demo.appliance.cloud:80:127.0.0.1 http://app.demo.appliance.cloud/)
Stop-Ours

Section '6. Does the firewall ask?'
$before = Get-NetFirewallProfile | Select-Object Name, Enabled, NotifyOnListen
Row 'INFO' firewall 'as found' (($before | ForEach-Object { "$($_.Name): on=$($_.Enabled) asks=$($_.NotifyOnListen)" }) -join '; ')
Set-NetFirewallProfile -All -Enabled True -NotifyOnListen True
Copy-Item $Bin "$root\fw-loopback.exe"
Copy-Item $Bin "$root\fw-wildcard.exe"
$since = Get-Date
Start-Sleep 2
$null = Start-As 'alice' 'fw1.log' "$root\fw-loopback.exe serve --state $root\alice\st3"
$null = Start-As 'alice' 'fw2.log' "$root\fw-wildcard.exe hold 0.0.0.0 plain x --port 8201 --secs 20"
Start-Sleep 8
$events = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Firewall With Advanced Security/Firewall'; StartTime = $since } -ErrorAction SilentlyContinue
$asks = { param($exe) @($events | Where-Object { $_.Message -match $exe }).Count + @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -match $exe }).Count }
$loop = & $asks 'fw-loopback'; $wild = & $asks 'fw-wildcard'
$detail = "events and rules: wildcard listener $wild, loopback listener $loop; $(($events | Where-Object { $_.Message -match 'fw-' } | Select-Object -First 1 | ForEach-Object { "event $($_.Id): $($_.Message)" }))"
if ($wild -gt 0) { Want 'loopback listener 0' firewall 'the firewall reacts to a listener on every address, not to one on loopback' $detail }
else { Row 'NOT TESTED' firewall 'whether the firewall would ask' "even the wildcard listener left no trace here, so silence proves nothing. $detail" }
Stop-Ours
foreach ($profile_ in $before) { Set-NetFirewallProfile -Name $profile_.Name -Enabled $profile_.Enabled -NotifyOnListen $profile_.NotifyOnListen }

}
Row 'INFO' machine 'script finished' "parts: $Parts"
