#!/usr/bin/env bash
# Runs as root on a throwaway CI machine only: it adds users, changes kernel
# settings and installs a system unit. Every finding is a RESULT line.
set -uo pipefail

BIN=$1
OUT=$2
PARTS=" $3 "
P=/opt/spike/port80
DEMO=demo.appliance.localhost
URL=http://$DEMO/
SOCK=/run/appliance-spike.sock
mkdir -p "$OUT" /opt/spike
install -m 755 "$BIN" $P
install -m 755 "$BIN" /opt/spike/broker
R=$OUT/results.txt
: >"$R"

row() { printf 'RESULT|%s|%s|%s|%s\n' "$1" "$2" "$3" "$(echo "$4" | tr '\n|' ' /' | cut -c1-600)" | tee -a "$R"; }
# want <pattern> <area> <what> <output>: PASS if the output has the pattern.
want() { if tr '\n' ' ' <<<"$4" | sed 's/ *$//' | grep -qE -- "$1"; then row PASS "$2" "$3" "$4"; else row FAIL "$2" "$3" "$4"; fi; }
# The runner's own XDG_* folders would otherwise come along.
as() { local user=$1; shift; sudo -u "$user" -H env -u XDG_RUNTIME_DIR -C "/home/$user" TMPDIR="/home/$user" XDG_CONFIG_HOME="/home/$user/.config" XDG_CACHE_HOME="/home/$user/.cache" "$@"; }
# begin <user> <log> <command...>: in the background, until it reports.
begin() {
  local user=$1 log=$OUT/$2; shift 2
  : >"$log"; chmod 666 "$log"
  as "$user" "$@" >"$log" 2>&1 &
  for _ in $(seq 50); do grep -qE 'LISTENING|HOLDING|REFUSED' "$log" && break; sleep 0.1; done
  # A test against something that never started would prove nothing.
  grep -qE 'LISTENING|HOLDING' "$log" || row FAIL harness "did not start: $*" "$(cat "$log")"
}
stop() { pkill -x port80; pkill -x port80cap; sleep 0.5; }
part() { [[ $PARTS == *" $1 "* ]]; }
# Closed connections keep a port busy for a minute, which would let one test
# disturb the next. Off, except where that is what is tested.
WAITING=$(sysctl -n net.ipv4.tcp_max_tw_buckets)
leftovers() { sysctl -qw net.ipv4.tcp_max_tw_buckets="$1"; }
leftovers 0
section() { printf '\n===== %s\n' "$1"; }
start_port() { sysctl -qw net.ipv4.ip_unprivileged_port_start="$1"; }

ST=/home/alice/st
section "This machine"
. /etc/os-release
WAS=$(sysctl -n net.ipv4.ip_unprivileged_port_start)
row INFO machine "system" "$PRETTY_NAME, kernel $(uname -r), $(systemctl --version | head -1), first port open to everyone: $WAS"
row INFO machine "on port 80 before we start" "$(ss -Hltnp 'sport = :80' | grep . || echo nobody)"
for user in alice bob carol; do useradd -m -s /bin/bash $user; chmod 700 /home/$user; done
want 'uid=[1-9][0-9]*\(alice\).*groups=[0-9]+\(alice\)$' machine "tests run as an ordinary user without extra groups or capabilities" "$(as alice id)"
want 'CapEff:\s+0000000000000000' machine "that user has no capabilities" "$(as alice grep CapEff /proc/self/status)"

if part bind; then
section "1. Default settings"
start_port 1024
want '127.0.0.1:80: error 13.*::1.:80: error 13' bind "default settings refuse port 80 to an ordinary user" "$(as alice $P bind)"

section "2. ip_unprivileged_port_start=80"
start_port 80
want '127.0.0.1:80: ok.*::1.:80: ok' bind "sysctl =80: ordinary user binds 127.0.0.1 and ::1" "$(as alice $P bind | tr '\n' ' ')"
want '443: ok.*443: ok' bind "sysctl =80: the same for 443" "$(as alice $P bind --port 443 | tr '\n' ' ')"
begin bob bob.log $P hold 0.0.0.0 plain bob --secs 20
row INFO bind "sysctl =80 side effect: any other user may take 80 on every address" "$(cat "$OUT/bob.log")"
stop
as alice $P matrix "one user" | tee "$OUT/matrix.txt" | grep '^RESULT' | tee -a "$R"
as alice $P race | tee -a "$R"
leftovers "$WAITING"
as alice $P restart | tee -a "$R"
leftovers 0

section "Another user against a running gateway"
begin alice gw.log $P serve --state $ST
bad=0 tried=0
for at in "0.0.0.0" ":: --dual" "127.0.0.1" "::1"; do
  for mode in plain reuse reuseport; do
    # shellcheck disable=SC2086
    set -- $at
    : >"$OUT/bob.log"
    as bob timeout 1 $P hold "$1" $mode rival "${@:2}" >"$OUT/bob.log" 2>&1 &
    sleep 0.3
    tried=$((tried + 1))
    echo "bob $at $mode: $(tr '\n' ' ' <"$OUT/bob.log")"
    as alice $P check --state $ST | grep -q 'VERDICT OURS' || bad=$((bad + 1))
    wait %% 2>/dev/null
  done
done
want '^0 of 12' exclusive "another user, gateway first: takes traffic from the gateway" "$bad of $tried ways worked"
want 'another user' access "another user opens an app directly" "$(as bob curl -s --max-time 5 $URL)"
want 'route=r-demo' access "the owner opens the same app" "$(as alice curl -s --max-time 5 $URL)"
as bob $P hit-and-run; sleep 1
want '^0$' access "another user asks and hangs up at once, 200 times: requests taken for the owner's" "$(grep 'path=/hit-and-run' "$OUT/gw.log" | grep -c 'peer_user=\[ours\]')"
row INFO access "how those were seen" "$(grep 'path=/hit-and-run' "$OUT/gw.log" | grep -o 'peer_user=[^]]*]' | sort | uniq -c)"
stop

section "Half taken, or no IPv6"
begin bob bob.log $P hold ::1 plain bob --secs 30
begin alice gw.log $P serve --state $ST
want 'port=7480' fallback "only ::1 is taken: the gateway takes neither half and moves" "$(grep LISTENING "$OUT/gw.log")"
stop
begin bob bob.log $P hold 0.0.0.0 plain bob --secs 30
begin alice gw.log $P serve --state $ST
want 'port=7480' fallback "another server listens on every address: the gateway moves aside" "$(grep LISTENING "$OUT/gw.log")"
want '^bob$' fallback "  and that server keeps answering on 127.0.0.1" "$(as alice $P ask 127.0.0.1)"
stop
sysctl -qw net.ipv6.conf.lo.disable_ipv6=1
begin alice gw.log $P serve --state $ST
want 'port=80 families=1' bind "IPv6 turned off: 127.0.0.1 alone is enough" "$(grep LISTENING "$OUT/gw.log")"
stop
sysctl -qw net.ipv6.conf.lo.disable_ipv6=0
ip addr show dev lo | grep -q '::1/128' || ip addr add ::1/128 dev lo

fi
if part identity; then
start_port 80
section "Is it ours?"
begin alice gw.log $P serve --state $ST
want 'VERDICT OURS' identity "the real gateway is recognised" "$(as alice $P check --state $ST)"
want 'REFUSED error 13' identity "another user cannot reach the private channel" "$(as bob $P control --state $ST pid)"
stop
begin bob fake.log $P fake
begin alice gw.log $P serve --state $ST
C=$(as alice $P check --state $ST)
want 'header=OURS' identity "impostor of another user: today's header check is fooled (PASS = shown)" "$C"
want 'both-ends=not-ours .our gateway does not have this connection.*both-ends=not-ours .our gateway does not have this connection' identity "impostor of another user: both-ends check sees through it" "$C"
section "Fallback"
want 'port=7480.*held by user=' fallback "80 taken: moves to a numbered port and says who has it" "$(grep LISTENING "$OUT/gw.log")"
A=$(as alice $P control --state $ST "address r-demo")
want '^http://demo.appliance.localhost:7480/$' fallback "the address comes from the gateway itself" "$A"
want 'route=r-demo' fallback "that address works" "$(as alice curl -s --max-time 5 "$A")"
pkill -u bob -x port80; sleep 1.5
want '^http://demo.appliance.localhost/$' fallback "80 becomes free: the address loses its number by itself" "$(as alice $P control --state $ST "address r-demo")"
want 'route=r-demo.*route=r-demo' fallback "old and new address both work" "$(as alice curl -s "$A" $URL | tr '\n' ' ')"
stop
for who in bob alice; do
  begin $who fake.log $P relay --to 7480
  begin alice gw.log $P serve --state $ST
  C=$(as alice $P check --state $ST)
  want 'header=OURS' identity "relay run by $who: header check is fooled (PASS = shown)" "$C"
  want 'both-ends=not-ours .our gateway does not have this connection.*both-ends=not-ours .our gateway does not have this connection' identity "relay run by $who: both-ends check sees through it" "$C"
  stop
done
begin alice fake.log $P fake --state $ST
row INFO identity "limit: a program of the SAME user that also replaces the private channel" "$(as alice $P check --state $ST | grep VERDICT)"
stop

section "A port that is free but not yet usable"
leftovers "$WAITING"
begin bob fake.log $P fake --mode plain
as alice curl -s --max-time 5 $URL >/dev/null
stop
T0=$(date +%s)
begin alice gw.log $P serve --state $ST
row INFO fallback "a server that did not set SO_REUSEADDR has just stopped: the gateway starts as" "$(grep LISTENING "$OUT/gw.log")"
for _ in $(seq 75); do [ "$(as alice $P control --state $ST "address r-demo")" = $URL ] && break; sleep 1; done
want "^$URL$" fallback "  and gets port 80 by itself after $(($(date +%s) - T0)) seconds" "$(as alice $P control --state $ST "address r-demo")"
stop
leftovers 0
fi
if part bind; then
section "3. File capability"
start_port 1024
install -m 755 "$BIN" /opt/spike/port80cap
setcap cap_net_bind_service=+ep /opt/spike/port80cap
want '127.0.0.1:80: ok.*::1.:80: ok' bind "setcap: ordinary user binds both" "$(as alice /opt/spike/port80cap bind | tr '\n' ' ')"
row INFO bind "setcap side effect: any user may run it" "$(as bob /opt/spike/port80cap bind | tr '\n' ' ')"
begin alice gw.log /opt/spike/port80cap serve --state $ST
row INFO bind "setcap side effect: the owner may no longer inspect the process" "ls /proc/PID/fd: $(as alice ls "/proc/$(pgrep -x port80cap | tail -1)/fd" 2>&1 | tr '\n' ' ')"
stop
cp "$BIN" /opt/spike/port80cap.new && mv /opt/spike/port80cap.new /opt/spike/port80cap
row INFO bind "setcap: after the app replaces its own file (an update)" "$(as alice /opt/spike/port80cap bind | tr '\n' ' ')"
mkdir -p /mnt/nosuid && mount -t tmpfs -o nosuid tmpfs /mnt/nosuid
install -m 755 "$BIN" /mnt/nosuid/port80cap && setcap cap_net_bind_service=+ep /mnt/nosuid/port80cap
row INFO bind "setcap: on a nosuid mount, as AppImage uses" "$(as alice /mnt/nosuid/port80cap bind 2>&1 | tr '\n' ' ')"
row INFO bind "setcap: an ordinary user tries to set it on their own copy" "$(as alice cp $P /home/alice/own; as alice /usr/sbin/setcap cap_net_bind_service=+ep /home/alice/own 2>&1)"
row INFO bind "system unit with User= and AmbientCapabilities=" "$(systemd-run -q --pipe --wait --uid=alice -p AmbientCapabilities=CAP_NET_BIND_SERVICE $P bind 2>&1 | tr '\n' ' ')"

fi
if part broker || part resolve; then
start_port 1024
section "4. systemd holds the port, a broker hands out connections"
cat >/etc/systemd/system/appliance-spike.socket <<'U'
[Unit]
Description=Port 80 on this computer only
[Socket]
ListenStream=127.0.0.1:80
ListenStream=[::1]:80
ListenStream=/run/appliance-spike.sock
SocketMode=0666
BindToDevice=lo
[Install]
WantedBy=sockets.target
U
cat >/etc/systemd/system/appliance-spike.service <<'U'
[Unit]
StartLimitIntervalSec=0
[Service]
ExecStart=/opt/spike/broker broker
DynamicUser=yes
CapabilityBoundingSet=
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
MemoryDenyWriteExecute=yes
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
U
systemctl daemon-reload
systemctl enable --now appliance-spike.socket
fi
if part broker; then
want 'active' broker "the socket unit starts with the kernel's default settings" "$(systemctl is-active appliance-spike.socket) $(ss -Hltnp 'sport = :80')"
want 'not running for this user' broker "nobody runs a gateway: a plain answer, not an error page of the browser" "$(as carol curl -s --max-time 5 $URL)"
begin alice alice.log $P serve --state $ST --broker $SOCK
begin bob bob-gw.log $P serve --state /home/bob/st --broker $SOCK
want 'through the broker' broker "an ordinary user's gateway joins" "$(cat "$OUT/alice.log")"
row INFO broker "the broker runs as" "$(ps -o user=,args= -C broker)"
A1=$(as alice curl -s --max-time 5 "$URL?from=alice"); B1=$(as bob curl -s --max-time 5 "$URL?from=bob")
want '^alice:1/0 bob:0/1$' broker "two users at once: each one's port 80 is their own (requests seen from alice/bob)" "alice:$(grep -c 'from=alice' "$OUT/alice.log")/$(grep -c 'from=bob' "$OUT/alice.log") bob:$(grep -c 'from=alice' "$OUT/bob-gw.log")/$(grep -c 'from=bob' "$OUT/bob-gw.log")"
echo "$A1 $B1"
want 'VERDICT OURS' identity "through the broker: both-ends check recognises the gateway" "$(as alice $P check --state $ST)"
pkill -STOP -u bob -x port80
as bob timeout 5 $P hit-and-run >/dev/null 2>&1
want 'route=r-demo' broker "another user's gateway hangs: ours still answers" "$(as alice curl -s --max-time 5 $URL)"
pkill -CONT -u bob -x port80
as carol $P hit-and-run; sleep 2
want '^0$' access "through the broker, another user asks and hangs up at once 200 times: requests that reach the owner" "$(($(grep -c 'path=/hit-and-run' "$OUT/alice.log")))"
fine=0
for i in $(seq 40); do
  [ $((i % 8)) = 0 ] && systemctl restart appliance-spike.service
  as alice curl -s --max-time 5 $URL | grep -q route= && fine=$((fine + 1))
done
want '^40 of 40' broker "the broker is updated (restarted) five times under load" "$fine of 40 requests answered"
start_port 80
bad=0
for at in "0.0.0.0" ":: --dual" "127.0.0.1" "::1"; do
  for mode in plain reuse reuseport; do
    # shellcheck disable=SC2086
    set -- $at
    echo "bob $at $mode: $(as bob timeout 2 $P hold "$1" $mode rival "${@:2}" --secs 1 | tr '\n' ' ')" | tee "$OUT/try"
    as alice $P check --state $ST | grep -q 'VERDICT OURS' || bad=$((bad + 1))
  done
done
want '^0 of 12' exclusive "systemd holds it, sysctl also lowered: ways another user can take traffic" "$bad of 12"
start_port 1024
want 'denied|not permitted' broker "an ordinary user cannot replace the broker's socket" "$(as bob rm -f $SOCK 2>&1)"
as bob python3 -c 'import socket,time;s=socket.socket(socket.AF_UNIX);s.bind("/home/bob/b.sock");s.listen();time.sleep(4)' &
sleep 1; chmod 755 /home/bob; chmod 777 /home/bob/b.sock
want "not the system's broker" broker "a gateway sent to an impostor's broker refuses it" "$(as alice timeout 2 $P serve --state /home/alice/st2 --broker /home/bob/b.sock --port 81 2>&1)"
chmod 700 /home/bob
row INFO broker "systemd's exposure score for the broker (10 is worst)" "$(systemd-analyze security appliance-spike.service --no-pager | tail -1 | grep -o '[0-9.]* [A-Z]*')"
times() { grep -o "$1=[0-9]*" "$OUT/alice.log" | cut -d= -f2 | sort -n | awk '{a[NR]=$1} END {print "median " a[int((NR+1)/2)] ", most " a[NR] ", of " NR}'; }
row INFO broker "time to learn a connection's user, in microseconds" "asking the kernel about it: $(times lookup_us); reading /proc/net/tcp: $(times proc_us)"

section "5. From the network"
LAN=$($P network-address)
begin carol wild.log $P hold 0.0.0.0 plain wild --port 8099 --secs 120
begin bob lo.log $P hold 127.0.0.1 plain plain-loopback --port 8100 --secs 120
want '^wild -$' network "this machine's own network address: a wildcard listener answers (control), port 80 does not" "$($P ask "$LAN" --port 8099) $($P ask "$LAN")"
ip netns add other
ip link add spike0 type veth peer name spike1 netns other
ip addr add 10.99.0.1/24 dev spike0; ip link set spike0 up
ip -n other addr add 10.99.0.2/24 dev spike1; ip -n other link set spike1 up
sleep 1
other() { ip netns exec other "$@"; }
want '^wild -$' network "another computer (own network stack): wildcard answers (control), port 80 does not" "$(other $P ask 10.99.0.1 --port 8099) $(other $P ask 10.99.0.1)"
other sysctl -qw net.ipv4.conf.all.route_localnet=1 net.ipv4.conf.spike1.route_localnet=1
ip -n other route add 127.0.0.1/32 via 10.99.0.1 dev spike1 src 10.99.0.2
want '^- -$' network "it forges packets to 127.0.0.1: neither a plain loopback listener nor port 80 answers" "$(other $P ask 127.0.0.1 --port 8100) $(other $P ask 127.0.0.1)"
sysctl -qw net.ipv4.conf.all.route_localnet=1 net.ipv4.conf.spike0.route_localnet=1
row INFO network "same, with route_localnet=1 as some container tools set: a plain loopback listener" "$(other $P ask 127.0.0.1 --port 8100)"
want '^-$' network "same, port 80 with BindToDevice=lo" "$(other $P ask 127.0.0.1)"
pkill -x port80; sleep 0.3
begin bob lo.log $P hold 127.0.0.1 plain plain-loopback --port 8100 --secs 120
sed -i '/BindToDevice/d' /etc/systemd/system/appliance-spike.socket
systemctl daemon-reload; systemctl stop appliance-spike.socket appliance-spike.service; systemctl start appliance-spike.socket
as carol curl -s --max-time 5 $URL >/dev/null
echo "$(ss -Hltn 'sport = :80')"
row INFO network "same, port 80 without BindToDevice ('(silent)' = connects, then refused by the peer check)" "$(other $P ask 127.0.0.1); broker: $(journalctl -u appliance-spike.service -n 1 -o cat)"
sysctl -qw net.ipv4.conf.all.route_localnet=0 net.ipv4.conf.spike0.route_localnet=0
sed -i 's/^SocketMode=0666/&\nBindToDevice=lo/' /etc/systemd/system/appliance-spike.socket
systemctl daemon-reload; systemctl stop appliance-spike.service; systemctl restart appliance-spike.socket
stop; ip netns del other
fi

if part resolve; then
section "6. Does the name resolve?"
begin alice alice.log $P serve --state $ST --broker $SOCK
sleep 1
row INFO resolve "this machine" "nsswitch $(grep ^hosts: /etc/nsswitch.conf); $(grep ^nameserver /etc/resolv.conf); systemd-resolved: $(systemctl is-active systemd-resolved)"
want '127.0.0.1|::1' resolve "systemd-resolved itself" "$(resolvectl query $DEMO 2>&1 | head -2)"
row INFO resolve "system resolver as this CI machine is set up (getent)" "$(as alice getent ahosts $DEMO | awk '{print $1}' | sort -u | tr '\n' ' ')"
echo 'nameserver 127.0.0.53' >/opt/spike/stub; chmod 644 /opt/spike/stub
# From here on, resolve as an ordinary Ubuntu does, through systemd-resolved.
mount --bind /opt/spike/stub /etc/resolv.conf
want '127.0.0.1|::1' resolve "system resolver as on an ordinary Ubuntu, asking systemd-resolved (getent)" "$(as alice getent ahosts $DEMO | awk '{print $1}' | sort -u | tr '\n' ' ')"
want '127.0.0.1|::1' resolve "Rust standard library" "$(as alice $P resolve $DEMO)"
want '127.0.0.1|::1' resolve "Python $(python3 -V 2>&1)" "$(as alice python3 -c "import socket;print({a[4][0] for a in socket.getaddrinfo('$DEMO',80)})" 2>&1 | tail -1)"
if command -v node >/dev/null; then
  want '127.0.0.1|::1' resolve "Node $(node -v)" "$(as alice "$(command -v node)" -e "require('dns').lookup('$DEMO',{all:true},(e,a)=>console.log(e?e.message:JSON.stringify(a)))" 2>&1)"
else row "NOT TESTED" resolve Node "not on this machine"; fi
want 'route=r-demo' resolve "$(curl --version | head -1 | cut -d' ' -f1-2)" "$(as alice curl -s --max-time 5 $URL)"

chrome() { local exe=$1; shift; local extra=(); [[ $exe == google-chrome ]] || extra=(--no-sandbox); as alice timeout 60 "$exe" --headless --disable-gpu --no-first-run --user-data-dir="/home/alice/p-$(basename "$exe")" "${extra[@]}" --virtual-time-budget=4000 --dump-dom "$1" 2>"$OUT/err-$(basename "$exe").txt"; }
firefox_() { as alice timeout 90 firefox --headless --no-remote --profile /home/alice/p-firefox --screenshot /home/alice/shot.png "$1" >"$OUT/err-firefox.txt" 2>&1; }
mkdir -p /home/alice/p-firefox; chown alice: /home/alice/p-firefox
# Only what was logged since the last `mark`.
mark() { FROM=$(($(wc -l <"$OUT/alice.log") + 1)); }
line() { tail -n "+$FROM" "$OUT/alice.log" | grep "path=$1 " | tail -1; }
for exe in google-chrome chromium microsoft-edge firefox; do
  if ! command -v $exe >/dev/null; then row "NOT TESTED" resolve "$exe" "not on this machine"; continue; fi
  version=$(as alice timeout 30 $exe --version 2>/dev/null | tail -1)
  if [ $exe = firefox ]; then open=firefox_; else open="chrome $exe"; fi
  mark
  $open "http://$DEMO/by-$exe"
  want 'peer_user=\[ours\]' resolve "$version opens $URL" "$(line "/by-$exe") $( [ -z "$(line "/by-$exe")" ] && head -c 500 "$OUT/err-$exe.txt")"
  $open "http://$DEMO/toss" >/dev/null
  row INFO "web page" "$version: a page in one app sets a cookie for its neighbours by script" "neighbour got: $(line /caught.png | grep -o 'site=.*cookie=[^]]*]')"
  $open "http://elsewhere.localhost/embed" >/dev/null
  want 'site=cross-site' "web page" "$version: a request made by a page of another site is marked so" "$(line /embedded.png | grep -o 'site=[^ ]*')"
done
want '421' "web page" "a page's own domain pointed at 127.0.0.1 gets nothing" "$(as alice curl -s -o /dev/null -w '%{http_code}' --resolve evil.test:80:127.0.0.1 http://evil.test/)"
want 'route=r-demo' names "the same route under app.<instance>.appliance.cloud" "$(as alice curl -s --resolve app.demo.appliance.cloud:80:127.0.0.1 http://app.demo.appliance.cloud/)"

section "A computer whose system resolver does not know *.localhost"
echo 'hosts: files dns' >/opt/spike/nsswitch; grep -v ^hosts: /etc/nsswitch.conf >>/opt/spike/nsswitch
umount /etc/resolv.conf
echo 'nameserver 127.0.0.9' >/opt/spike/resolv
chmod 644 /opt/spike/nsswitch /opt/spike/resolv
export -f as chrome firefox_; export OUT DEMO URL P
bare() { unshare -m bash -c "mount --bind /opt/spike/nsswitch /etc/nsswitch.conf; mount --bind /opt/spike/resolv /etc/resolv.conf; $1"; }
row INFO resolve "no such resolver: getent" "$(bare "as alice timeout 20 getent ahosts $DEMO || echo 'does not resolve'" 2>&1)"
want 'route=r-demo' resolve "no such resolver: curl" "$(bare "as alice curl -sS --max-time 10 $URL" 2>&1)"
for exe in google-chrome firefox; do
  command -v $exe >/dev/null || { row "NOT TESTED" resolve "no such resolver: $exe" "not on this machine"; continue; }
  open="chrome $exe"; [ $exe = firefox ] && open=firefox_
  mark
  bare "$open http://$DEMO/bare-$exe" 2>&1 | tail -3
  want 'peer_user=\[ours\]' resolve "no such resolver: $exe" "$(line "/bare-$exe")"
done
stop
echo; echo "Distributions, as containers (their own C library and curl, no systemd-resolved)"
probe="getent ahosts $DEMO 2>/dev/null | awk '{print \$1}' | sort -u | tr '\n' ' '; echo \"; nss \$(grep ^hosts: /etc/nsswitch.conf 2>/dev/null)\"; command -v curl >/dev/null && curl -sS --max-time 5 http://$DEMO:9/ 2>&1; true"
mkdir -p "$OUT/distros"
for image in debian:13 ubuntu:24.04 fedora:latest opensuse/leap:15.6 archlinux:latest alpine:latest; do
  { docker pull -q $image >/dev/null 2>&1; timeout 40 docker run --rm $image sh -c "$probe" 2>&1 | tail -3 >"$OUT/distros/${image//[:\/]/-}"; } &
done
{ timeout 90 docker run --rm debian:13 sh -c "(apt-get update && apt-get install -y libnss-myhostname curl) >/dev/null 2>&1; $probe" 2>/dev/null | tail -3 >"$OUT/distros/debian-13-with-libnss-myhostname-and-curl"; } &
for job in $(jobs -p); do wait "$job"; done
for file in "$OUT"/distros/*; do row INFO resolve "container $(basename "$file")" "$(cat "$file")"; done
fi

start_port "$WAS"
row INFO machine "script finished" "parts:$PARTS"
