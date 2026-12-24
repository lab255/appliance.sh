#!/usr/bin/env python3
"""Boot the product guest under one engine and test it. Standard library only.

    lab.py <engine> <work dir> <media.json> <out dir>

Engines: krun, krun-acpi, krun-pci, ch, qemu, qemu-kvsock. Run it without root and with
no_new_privs set, so nothing it starts can gain privileges.
"""
import hashlib, json, os, re, resource, shutil, signal, socket, statistics, subprocess, sys, threading, time
from pathlib import Path

ENGINE, WORK, MEDIA, OUT = sys.argv[1], Path(sys.argv[2]), json.load(open(sys.argv[3])), Path(sys.argv[4])
BIN = Path(os.environ["LAB_BIN"])
CID = 3
SHELL = 1024
ECHO, WHOLE, GCLOSE, SINK = 5001, 5002, 5003, 5004
PORTS = [SHELL, ECHO, WHOLE, GCLOSE, SINK, 5999]
RESULTS = []
OUT.mkdir(parents=True, exist_ok=True)
WORK.mkdir(parents=True, exist_ok=True)
os.chmod(WORK, 0o700)
# The usual soft limit is 1024 files. virtiofsd raises it for itself, libkrun
# leaves that to its host process, so raise it once here for everything.
FILES = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (FILES[1], FILES[1]))


def record(name, ok, detail=""):
    """ok: True pass, False fail, None measurement only."""
    status = {True: "pass", False: "FAIL", None: "info"}[ok]
    RESULTS.append({"test": name, "status": status, "detail": str(detail)})
    print(f"[{status}] {name}: {detail}", flush=True)
    (OUT / "results.json").write_text(json.dumps({"engine": ENGINE, "results": RESULTS}, indent=1))


def guarded(name):
    """A crash inside one test is that test's failure, not the run's end."""
    def wrap(fn):
        def inner(*a):
            try:
                return fn(*a)
            except Exception as e:  # noqa: BLE001
                record(name, False, f"{type(e).__name__}: {e}")
        return inner
    return wrap


class Vm:
    """One boot. Helpers and engine are plain children of this process."""

    def __init__(self, tag, swap_disks=False, quick=False):
        # quick: without `ip=dhcp`. Alpine's x86_64 kernel has CONFIG_IP_PNP, so
        # that option makes the kernel itself wait 12s for a network card whose
        # driver is a module it has not loaded yet. OpenRC still runs DHCP later.
        self.cmdline = MEDIA["cmdline"].replace(" ip=dhcp", "") if quick else MEDIA["cmdline"]
        self.dir = WORK / tag
        shutil.rmtree(self.dir, ignore_errors=True)
        self.dir.mkdir(mode=0o700)
        self.console = self.dir / "console.log"
        self.console.touch()
        self.log = open(OUT / f"{tag}.engine.log", "wb")
        self.tag, self.helpers = tag, {}
        self.rw, self.ro = WORK / "share-rw", WORK / "share-ro"
        for d in (self.rw, self.ro):
            d.mkdir(exist_ok=True)
        engine = self.command(swap_disks)
        host = [BIN / "engine-lab", "net", "lab", "--mac", MEDIA["mac"], "--stats", self.dir / "net.json",
                "--cut", self.dir / "cut", "--pid", self.dir / "engine.pid"]
        if ENGINE == "ch":
            host += ["--vhost-user", self.dir / "net.sock"]
        self.t0 = time.monotonic()
        self.host = self.spawn(host + ["--"] + engine)
        while not (self.dir / "engine.pid").exists():
            if self.host.poll() is not None:
                raise RuntimeError(f"host process exited {self.host.returncode} before starting the engine")
            time.sleep(0.001)
        while not (pid := (self.dir / "engine.pid").read_text()):
            time.sleep(0.001)
        self.pid = int(pid)

    def spawn(self, argv):
        argv = [str(a) for a in argv]
        self.log.write((" ".join(argv) + "\n").encode())
        self.log.flush()
        return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)

    def helper(self, name, argv, sock):
        self.helpers[name] = self.spawn(argv)
        end = time.monotonic() + 5
        while not sock.exists():
            if time.monotonic() > end or self.helpers[name].poll() is not None:
                raise RuntimeError(f"helper {name} did not create its socket")
            time.sleep(0.002)

    def virtiofsd(self):
        for tag, path, extra in (("workspace", self.rw, []), ("payload", self.ro, ["--readonly"])):
            sock = self.dir / f"fs-{tag}.sock"
            self.helper(f"virtiofsd-{tag}", [BIN / "virtiofsd", "--socket-path", sock, "--shared-dir", path,
                                             "--sandbox", "none", "--cache", "auto", *extra], sock)

    def command(self, swap):
        disks = [(MEDIA["data"], False), (MEDIA["media"], True), (MEDIA["control"], False)]
        if swap:
            disks.reverse()
        cpus, mem, k, i, c = MEDIA["cpus"], 2048, MEDIA["kernel"], MEDIA["initramfs"], self.cmdline
        if ENGINE.startswith("krun"):
            a = [BIN / "krun-launch", "--kernel", k, "--format", MEDIA["kernelFormat"], "--initrd", i, "--cmdline", c,
                 "--console", self.console, "--cpus", cpus, "--mem", mem]
            # krun: virtio-mmio on the kernel command line, the default path.
            # krun-acpi: virtio-mmio described by ACPI tables instead.
            # krun-pci: ACPI tables and virtio-pci, the closest to vz.
            # Those two also get the padded initramfs and the Landlock sandbox.
            if ENGINE != "krun":
                a += ["--acpi", "--landlock"] + (["--pci"] if ENGINE == "krun-pci" else [])
                a[a.index("--initrd") + 1] = MEDIA["initramfsPadded"]
            for p, ro in disks:
                a += ["--disk", f"{p}:ro" if ro else p]
            a += ["--fs", f"workspace={self.rw}", "--fs", f"payload={self.ro}:ro", "--net-fd", 3]
            for p in PORTS:
                a += ["--vsock", f"{p}={self.dir}/v{p}"]
            return a
        self.virtiofsd()
        if ENGINE == "ch":
            return [BIN / "cloud-hypervisor", "--kernel", k, "--initramfs", i, "--cmdline", c, "--cpus", f"boot={cpus}",
                    "--memory", f"size={mem}M,shared=on",
                    "--disk", *[f"path={p},image_type=raw" + (",readonly=on" if ro else "") for p, ro in disks],
                    "--net", f"vhost_user=on,socket={self.dir}/net.sock,mac={MEDIA['mac']},num_queues=2",
                    "--fs", f"tag=workspace,socket={self.dir}/fs-workspace.sock",
                    f"tag=payload,socket={self.dir}/fs-payload.sock",
                    "--vsock", f"cid={CID},socket={self.dir}/vsock.sock",
                    "--console", f"file={self.console}", "--serial", "off", "--rng", "src=/dev/urandom"]
        a = ["qemu-system-x86_64", "-M",
             "microvm,accel=kvm,acpi=on,ioapic2=on,isa-serial=off,pit=off,pic=off,rtc=on,memory-backend=mem",
             "-cpu", "host", "-smp", cpus, "-m", f"{mem}M", "-object", f"memory-backend-memfd,id=mem,size={mem}M,share=on",
             "-nodefaults", "-no-user-config", "-display", "none", "-no-reboot",
             "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
             "-kernel", k, "-initrd", i, "-append", c]
        for n, (p, ro) in enumerate(disks):
            a += ["-drive", f"id=d{n},file={p},format=raw,if=none" + (",readonly=on" if ro else ""),
                  "-device", f"virtio-blk-device,drive=d{n}"]
        a += ["-netdev", "dgram,id=net0,local.type=fd,local.str=3",
              "-device", f"virtio-net-device,netdev=net0,mac={MEDIA['mac']}",
              "-chardev", f"file,id=con,path={self.console}", "-device", "virtio-serial-device",
              "-device", "virtconsole,chardev=con", "-device", "virtio-rng-device"]
        for tag in ("workspace", "payload"):
            a += ["-chardev", f"socket,id=c-{tag},path={self.dir}/fs-{tag}.sock",
                  "-device", f"vhost-user-fs-device,chardev=c-{tag},tag={tag}"]
        if ENGINE == "qemu-kvsock":
            a += ["-device", f"vhost-vsock-device,guest-cid={CID}"]
        else:
            sock = self.dir / "vhost-vsock.sock"
            self.helper("vhost-device-vsock", [BIN / "vhost-device-vsock", "--vm",
                                               f"guest-cid={CID},socket={sock},uds-path={self.dir}/vsock.sock"], sock)
            a += ["-chardev", f"socket,id=vs,path={sock}", "-device", "vhost-user-vsock-device,chardev=vs"]
        return a

    # --- talking to the guest -------------------------------------------
    def connect(self, port, timeout=10):
        if ENGINE == "qemu-kvsock":
            s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
            s.settimeout(timeout)
            s.connect((CID, port))
            return s
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        # Connect blocking, like the product would: libkrun's listener queues 5,
        # and a non-blocking connect gets EAGAIN when that queue is full.
        s.connect(f"{self.dir}/v{port}" if ENGINE.startswith("krun") else f"{self.dir}/vsock.sock")
        s.settimeout(timeout)
        if ENGINE.startswith("krun"):
            return s
        s.sendall(f"CONNECT {port}\n".encode())
        line = b""
        while not line.endswith(b"\n"):
            b = s.recv(1)
            if not b:
                raise ConnectionError("refused by engine")
            line += b
        if not line.startswith(b"OK"):
            raise ConnectionError(line)
        return s

    def sh(self, command, timeout=30):
        """One command over the product's own root shell protocol."""
        s = self.connect(SHELL, timeout)
        with s:
            s.sendall(b"rows 24 cols 200 root\n")
            s.sendall(f"printf '@@%s\\n' B; ( {command} ) 2>&1; printf '\\n@@E%d@@\\n' $?\nexit\n".encode())
            out, end = b"", time.monotonic() + timeout
            while time.monotonic() < end:
                m = re.search(rb"@@B\r?\n(.*?)\r?\n@@E(\d+)@@", out, re.S)
                if m:
                    return int(m[2]), m[1].decode(errors="replace").replace("\r", "").strip()
                s.settimeout(max(0.05, end - time.monotonic()))
                b = s.recv(65536)
                if not b:
                    break
                out += b
        raise TimeoutError(f"no answer to {command[:60]!r}; got {out[-300:]!r}")

    # --- waiting ----------------------------------------------------------
    def wait_console(self, pattern, timeout):
        end = self.t0 + timeout
        while time.monotonic() < end:
            if re.search(pattern, self.console.read_bytes()):
                return time.monotonic() - self.t0
            if self.host.poll() is not None:
                raise RuntimeError(f"engine exited {self.host.returncode} while waiting for {pattern!r}")
            time.sleep(0.002)
        raise TimeoutError(f"{pattern!r} not on the console within {timeout}s")

    def wait_shell(self, timeout=90):
        end, last = self.t0 + timeout, None
        while time.monotonic() < end:
            if self.host.poll() is not None:
                raise RuntimeError(f"engine exited {self.host.returncode}")
            try:
                if self.sh("true", 2)[0] == 0:
                    return time.monotonic() - self.t0
            except Exception as e:  # noqa: BLE001
                last = e
            time.sleep(0.05)
        raise TimeoutError(f"shell never answered: {last}")

    def leftovers(self):
        alive = [n for n, p in self.helpers.items() if p.poll() is None]
        socks = sorted(p.name for p in self.dir.iterdir() if p.is_socket())
        return alive, socks

    def finish(self):
        for p in [self.host, *self.helpers.values()]:
            if p.poll() is None:
                p.kill()
            p.wait()
        try:
            os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        end = time.monotonic() + 10  # QEMU holds its disk locks until it is gone
        while Path(f"/proc/{self.pid}").exists() and time.monotonic() < end:
            time.sleep(0.005)
        shutil.copy(self.console, OUT / f"{self.tag}.console.log")
        self.log.close()


def pss(pid):
    try:
        text = Path(f"/proc/{pid}/smaps_rollup").read_text()
        return int(re.search(r"^Pss:\s+(\d+)", text, re.M)[1]) // 1024
    except (OSError, TypeError):
        return None


DISK = re.compile(rb"\[vd([a-z])\] (\d+) 512-byte")


def disk_order(vm):
    vm.wait_console(rb"\[vdc\] \d+ 512-byte", 30)
    sizes = {os.path.getsize(MEDIA[n]) // 512: n for n in ("data", "media", "control")}
    found = {l.decode(): sizes.get(int(s), "?") for l, s in DISK.findall(vm.console.read_bytes())}
    return [found.get(l, "-") for l in "abc"]


def boot_loop():
    """Five short boots: time to userspace, disk order, SIGTERM behaviour."""
    vm = Vm("bootfull")
    try:
        record("boot: userspace with the product's exact command line", True, f"{vm.wait_console(rb'Run /init as init process', 40):.2f}s")
    finally:
        vm.finish()
    want, swap = ["data", "media", "control"], False
    kernel, user, orders, terms = [], [], [], []
    for n in range(5):
        vm = Vm(f"boot{n}", swap, quick=True)
        try:
            kernel.append(vm.wait_console(rb"Run /init as init process", 30))
            user.append(vm.wait_console(rb"Alpine Init", 30))
            orders.append(disk_order(vm))
            t = time.monotonic()
            os.kill(vm.pid, signal.SIGTERM)
            try:
                code = vm.host.wait(5)
                terms.append(f"exit {code} after {time.monotonic() - t:.2f}s")
            except subprocess.TimeoutExpired:
                terms.append("still running after 5s")
        finally:
            vm.finish()
        if n == 0 and orders and orders[0] == want[::-1]:
            swap = True
            record("disks: first on the command line is vda", False, "order is reversed; the lab reverses its arguments from here on")
        elif n == 0:
            record("disks: first on the command line is vda", orders[0] == want, orders[0])
    record("boot: kernel hands over to userspace (5 boots)", True,
           f"median {statistics.median(kernel):.2f}s, all {[round(x, 2) for x in kernel]}")
    record("boot: Alpine init prints (5 boots)", True, f"median {statistics.median(user):.2f}s, all {[round(x, 2) for x in user]}")
    later = orders[1:]
    record("disks: vda=data vdb=boot media vdc=control, stable", all(o == want for o in later), later)
    record("SIGTERM to the engine", None, terms)
    return swap


def many(vm, count, size, name):
    payloads = [os.urandom(size) for _ in range(count)]
    barrier, errors, done = threading.Barrier(count), [], []

    def one(i):
        try:
            with vm.connect(ECHO, 30) as s:
                s.sendall(b"\x00")
                if s.recv(1) != b"\x00":
                    raise RuntimeError("no first byte")
                barrier.wait(30)  # every connection is open and has carried data
                got = bytearray()

                def read():
                    try:
                        while b := s.recv(262144):
                            got.extend(b)
                    except OSError as e:
                        errors.append(f"{i} read: {e}")
                r = threading.Thread(target=read)
                r.start()
                s.sendall(payloads[i])
                s.shutdown(socket.SHUT_WR)
                r.join(60)
                if bytes(got) == payloads[i]:
                    done.append(i)
                else:
                    errors.append(f"{i}: {len(got)} of {size} bytes, prefix ok={payloads[i].startswith(bytes(got))}")
        except Exception as e:  # noqa: BLE001
            barrier.abort()
            errors.append(f"{i}: {type(e).__name__} {e}")
    t = time.monotonic()
    threads = [threading.Thread(target=one, args=(i,)) for i in range(count)]
    [x.start() for x in threads]
    [x.join(90) for x in threads]
    record(name, len(done) == count, f"{len(done)}/{count} intact, {size} bytes each way, {time.monotonic() - t:.2f}s; {errors[:3]}")


def vsock_tests(vm):
    peer = (BIN / "guest-peer").read_bytes()
    vm.sh("setsid socat -u VSOCK-LISTEN:5999 CREATE:/tmp/peer >/dev/null 2>&1 &")
    time.sleep(0.3)
    with vm.connect(5999) as s:
        s.sendall(peer)
        s.shutdown(socket.SHUT_WR)
        time.sleep(1)
    _, out = vm.sh("sha256sum /tmp/peer; chmod +x /tmp/peer; setsid /tmp/peer >/dev/null 2>&1 & sleep 1")
    if hashlib.sha256(peer).hexdigest() not in out:
        raise RuntimeError(f"test peer did not arrive intact: {out}")

    @guarded("vsock: connect and first byte")
    def latency():
        t = []
        for _ in range(50):
            a = time.monotonic()
            with vm.connect(ECHO) as s:
                s.sendall(b"x")
                s.recv(1)
            t.append((time.monotonic() - a) * 1000)
        record("vsock: connect and first byte", True, f"median {statistics.median(t):.1f} ms, worst {max(t):.1f} ms of 50")
    latency()
    many(vm, 50, 1 << 20, "vsock: 50 at once, binary, half-close")
    many(vm, 300, 1 << 14, "vsock: 300 at once (vz dies at 256)")

    @guarded("vsock: host half-closes, guest still answers")
    def host_half():
        data = os.urandom(3 << 20)
        with vm.connect(WHOLE, 20) as s:
            s.sendall(data)
            s.shutdown(socket.SHUT_WR)
            got = b""
            while b := s.recv(65536):
                got += b
        record("vsock: host half-closes, guest still answers", got == data + b"tail\n", f"{len(data)} bytes out, {len(got)} back, all after the host's end of stream")
    host_half()

    @guarded("vsock: guest half-closes, host still sends")
    def guest_half():
        data = os.urandom(3 << 20)
        with vm.connect(GCLOSE, 20) as s:
            got = b""
            while b := s.recv(100):
                got += b
            s.sendall(data)
            s.shutdown(socket.SHUT_WR)
            time.sleep(1)
        want = hashlib.sha256(data).hexdigest()
        _, out = vm.sh("sha256sum /tmp/late")
        record("vsock: guest half-closes, host still sends", got == b"hi\n" and want in out, f"host read {got!r} then EOF; guest hash matches={want in out}")
    guest_half()

    @guarded("vsock: nothing listening is refused")
    def refused():
        a = time.monotonic()
        try:
            with vm.connect(5999, 5) as s:
                r = s.recv(1)
                how = "closed" if r == b"" else f"data {r!r}"
        except TimeoutError:
            how = "HANG"
        except OSError as e:
            how = f"{type(e).__name__}"
        record("vsock: nothing listening is refused", how != "HANG", f"{how} after {time.monotonic() - a:.2f}s")
    refused()

    @guarded("vsock: throughput host to guest")
    def speed():
        block = os.urandom(1 << 20)
        with vm.connect(SINK, 60) as s:
            a = time.monotonic()
            for _ in range(512):
                s.sendall(block)
            s.shutdown(socket.SHUT_WR)
            s.recv(10)
            record("vsock: throughput host to guest", None, f"{512 / (time.monotonic() - a):.0f} MiB/s")
    speed()


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


@guarded("virtiofs")
def fs_tests(vm):
    (vm.rw / "from-host.bin").write_bytes(os.urandom(8 << 20))
    (vm.ro / "sealed.bin").write_bytes(os.urandom(8 << 20))
    code, out = vm.sh("modprobe virtiofs; mkdir -p /w /p; mount -t virtiofs workspace /w && mount -t virtiofs payload /p; echo $?")
    record("virtiofs: both shares mount", out.splitlines()[-1] == "0", out)
    _, out = vm.sh("sha256sum /w/from-host.bin")
    record("virtiofs rw: guest reads a host file", sha(vm.rw / "from-host.bin") in out)
    _, out = vm.sh("cd /w && rm -rf d d2 && head -c 8388608 /dev/urandom > new && mkdir d && mv new d/x && mv d d2 && "
                   "printf 'a\\n' > gone && rm gone && chmod 751 d2/x && ln -s d2/x link && sync && sha256sum d2/x")
    f = vm.rw / "d2" / "x"
    ok = f.exists() and sha(f) in out and not (vm.rw / "gone").exists() and os.readlink(vm.rw / "link") == "d2/x"
    st = f.stat()
    record("virtiofs rw: guest writes, renames, deletes, links", ok, out[-60:])
    record("virtiofs rw: file made by guest root, seen on the host", None,
           f"uid {st.st_uid} (host user is {os.getuid()}), mode {st.st_mode & 0o777:o}")
    uid = os.getuid()
    _, out = vm.sh(f"stat -c '%u:%g' /w/from-host.bin; adduser -D -u {uid} hostlike; "
                   "su hostlike -c 'echo hey > /w/as-user && cat /w/as-user'")
    p = vm.rw / "as-user"
    ok = p.exists() and p.read_text() == "hey\n" and p.stat().st_uid == uid
    record("virtiofs rw: guest user with the host user's id can write", ok, f"guest sees owner {out.splitlines()[0]}; {out[-80:]!r}")
    (vm.rw / "live").write_text("one\n")
    vm.sh("cat /w/live")
    (vm.rw / "live").write_text("one two\n")
    seen = None
    a = time.monotonic()
    while time.monotonic() - a < 8:
        if vm.sh("cat /w/live")[1] == "one two":
            seen = time.monotonic() - a
            break
    record("virtiofs rw: guest sees a host edit", seen is not None, f"after {seen:.2f}s" if seen is not None else "not within 8s")

    _, out = vm.sh("sha256sum /p/sealed.bin")
    record("virtiofs ro: guest reads", sha(vm.ro / "sealed.bin") in out)
    before = sha(vm.ro / "sealed.bin")
    _, out = vm.sh("cd /p; for c in 'echo x > new' 'echo x >> sealed.bin' 'rm sealed.bin' 'mv sealed.bin b' 'chmod 777 sealed.bin' "
                   "'mkdir d' 'ln -s a b'; do sh -c \"$c\" 2>/dev/null && echo \"WROTE: $c\"; done; "
                   "mount -o remount,rw /p 2>&1; sh -c 'echo x > new2' 2>/dev/null && echo WROTE-after-remount; echo end")
    ok = "WROTE" not in out and sha(vm.ro / "sealed.bin") == before and [x.name for x in vm.ro.iterdir()] == ["sealed.bin"]
    record("virtiofs ro: guest root cannot change it, even after remount", ok, out[-200:])
    _, out = vm.sh("T(){ a=$(cut -d' ' -f1 /proc/uptime); sh -c \"$1\"; b=$(cut -d' ' -f1 /proc/uptime); echo $a $b | awk '{print $2-$1}'; }; "
                   "T 'dd if=/dev/zero of=/w/big bs=1M count=512 conv=fsync 2>/dev/null'; echo 3 > /proc/sys/vm/drop_caches; "
                   "T 'cat /w/big >/dev/null'; T 'mkdir /w/m; for i in $(seq 1 2000); do echo $i > /w/m/$i; done'; "
                   "echo 3 > /proc/sys/vm/drop_caches; T 'cat /w/m/* >/dev/null'", 120)
    server = vm.pid if ENGINE.startswith("krun") else vm.helpers["virtiofsd-workspace"].pid
    record("virtiofs: files held open for 2000 the guest has seen", None, f"{len(os.listdir(f'/proc/{server}/fd'))} (usual soft limit {FILES[0]}, raised to {FILES[1]})")
    vm.sh("rm -rf /w/m /w/big", 60)
    try:
        w, r, sw, sr = [float(x) for x in out.split()[-4:]]
        record("virtiofs speed", None, f"write {512 / w:.0f} MiB/s, read {512 / max(r, 0.01):.0f} MiB/s, 2000 small files: write {sw:.2f}s, read {sr:.2f}s")
    except ValueError:
        record("virtiofs speed", None, out)


@guarded("network")
def net_tests(vm):
    stats = lambda: json.loads((vm.dir / "net.json").read_text())
    _, out = vm.sh("ip -4 -o addr show eth0; ip route; cat /sys/class/net/eth0/address; cat /etc/resolv.conf")
    record("net: address from the product netstack", "192.168.127.2/24" in out and "via 192.168.127.1" in out and MEDIA["mac"] in out, out.replace("\n", " | "))
    url = "dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/netboot-3.21.3"
    want = MEDIA["kernelRawSha256"]

    def download(scheme, tries):
        good, bad = [], []
        for _ in range(tries):  # several, so that a flaky download is seen as flaky
            _, out = vm.sh(f"rm -f /tmp/dl; a=$(cut -d' ' -f1 /proc/uptime); wget -q -T 10 -O /tmp/dl {scheme}://{url}/vmlinuz-virt 2>/tmp/dl.err; "
                           "b=$(cut -d' ' -f1 /proc/uptime); echo $a $b $(sha256sum /tmp/dl 2>/dev/null); head -c 300 /tmp/dl.err", 30)
            first, *err = out.splitlines()
            a, b, *got = first.split()
            good.append(round(float(b) - float(a), 2)) if got and got[0] == want else bad.append(" / ".join(err))
        return good, bad

    off = lambda: int(vm.sh("date -u +%s")[1]) - int(time.time())
    wrong = off()
    _, why = vm.sh("dmesg | grep -i rtc_cmos | tail -1; rc-status sysinit boot 2>/dev/null | grep -iE 'clock'")
    record("clock: right after boot, before any help from the host", abs(wrong) < 5, f"{wrong} s off; {why}")
    record("net: https with the clock as booted", None, str(download("https", 1)))
    # What the product's vz backend does (clock_set_command in shell.rs).
    vm.sh(f"date -u -s @{int(time.time())}")
    record("clock: right after the product's own clock command", abs(off()) < 5, f"{off()} s off")
    for scheme in ("http", "https"):
        good, bad = download(scheme, 5)
        record(f"net: 12 MB from an allowed site over {scheme}, bytes intact", len(good) == 5, f"{len(good)}/5, seconds {good}; {bad}")
    _, out = vm.sh("wget -q -T 6 -O- http://example.com >/dev/null 2>&1 && echo REACHED; wget -q -T 6 -O- http://1.1.1.1 >/dev/null 2>&1 && echo REACHED; "
                   "wget -q -T 6 -O- http://169.254.169.254/ >/dev/null 2>&1 && echo REACHED; echo end", 40)
    record("net: the host's policy blocks everything else", "REACHED" not in out, out)
    s = stats()
    record("net: raw frames crossed the unprivileged host process", s["guestToHostFrames"] > 100 and s["tcp"] > 100, json.dumps(s))

    # What else is there? Interfaces, routes, devices, then cut the one link.
    _, out = vm.sh("ls /sys/class/net | tr '\\n' ' '; echo; ip -6 route show default; for d in /sys/bus/virtio/devices/*; do cat $d/device; done | sort | uniq -c | tr '\\n' ' '; "
                   "echo; ls /sys/bus/pci/devices 2>/dev/null | wc -l; cat /sys/bus/pci/devices/*/class 2>/dev/null | sort | uniq -c | tr '\\n' ' '")
    lines = out.splitlines()
    record("net: eth0 is the only card", set(lines[0].split()) - {"lo", "eth0"} == set(), "interfaces: " + " | ".join(lines))
    (vm.dir / "cut").touch()
    time.sleep(0.3)
    a = stats()
    host_ip = subprocess.run("ip -4 -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | head -1", shell=True, capture_output=True, text=True).stdout.strip()
    _, out = vm.sh(f"for u in http://{url}/ http://1.1.1.1 http://{host_ip} http://169.254.169.254; do wget -q -T 3 -O /dev/null $u 2>/dev/null && echo REACHED $u; done; "
                   "ping -c 1 -W 2 192.168.127.1 >/dev/null 2>&1 && echo REACHED gateway; nslookup -timeout=2 -retry=1 dl-cdn.alpinelinux.org 1.1.1.1 2>/dev/null | grep -q 'Name:' && echo REACHED dns; echo end", 60)
    time.sleep(0.2)
    b = stats()
    record("net: with the host process dropping frames, nothing is reachable", "REACHED" not in out and b["droppedWhileCut"] > a["droppedWhileCut"],
           f"{out}; {b['droppedWhileCut'] - a['droppedWhileCut']} frames dropped; still controlled over vsock meanwhile")
    (vm.dir / "cut").unlink()
    time.sleep(0.3)
    code, out = vm.sh(f"wget -q -T 15 -O- http://{url}/vmlinuz-virt | sha256sum", 40)
    record("net: works again when frames flow", want in out)

    # vsock towards the host is the one other device that leads out.
    hits, listener = [], None
    try:
        listener = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        listener.bind((socket.VMADDR_CID_ANY, 9999))
        listener.listen(4)
        listener.settimeout(0.1)
    except OSError as e:
        listener = None
        hits.append(f"(no host AF_VSOCK listener possible: {e})")
    _, out = vm.sh("for c in 0 1 2 3; do for p in 22 80 1024 9999; do timeout 2 socat -u OPEN:/etc/hostname VSOCK-CONNECT:$c:$p 2>/dev/null && echo CONNECTED $c:$p; done; done; echo end", 60)
    if listener:
        try:
            while True:
                _, who = listener.accept()
                hits.append(f"host listener reached from CID {who[0]}")
        except TimeoutError:
            pass
        listener.close()
    host_reached = "CONNECTED 2:" in out or any("reached" in h for h in hits)
    record("vsock: guest cannot open connections to host services", not host_reached, f"{out.replace(chr(10), ' ')}; {hits}")
    fds = [os.readlink(f"/proc/{vm.pid}/fd/{f}") for f in os.listdir(f"/proc/{vm.pid}/fd")]
    inodes = {m[1] for f in fds if (m := re.match(r"socket:\[(\d+)\]", f))}
    inet = [l for n in ("tcp", "tcp6", "udp", "udp6", "raw", "packet") for l in Path(f"/proc/{vm.pid}/net/{n}").read_text().splitlines()[1:] if set(l.split()) & inodes]
    record("net: engine holds no internet socket and no tap", not inet and not any("tun" in f for f in fds), f"{len(inodes)} unix/other sockets, {len(fds)} fds")


def shutdown_and_kill(swap, first):
    vm = first

    @guarded("shutdown: poweroff in the guest ends the engine")
    def clean():
        vm.sh("echo before-poweroff > /persist/marker; echo unsynced-by-us > /persist/marker2")
        a = time.monotonic()
        # The product's own stop: `sync; poweroff` over the shell.
        threading.Thread(target=lambda: quiet(lambda: vm.sh("sync; poweroff", 5)), daemon=True).start()
        try:
            code = vm.host.wait(25)
            record("shutdown: poweroff in the guest ends the engine", code == 0, f"exit {code} after {time.monotonic() - a:.1f}s")
        except subprocess.TimeoutExpired:
            tail = vm.console.read_bytes()[-200:].decode(errors="replace")
            record("shutdown: poweroff in the guest ends the engine", False, f"still running after 25s (the product would then kill it); console ends {tail!r}")
        time.sleep(1)
        record("shutdown: helpers and sockets left", None, vm.leftovers())
    clean()
    vm.finish()
    fs = subprocess.run(["dumpe2fs", "-h", MEDIA["data"]], capture_output=True, text=True).stdout
    state = re.search(r"Filesystem state:\s+(.*)", fs)
    needs = "needs_recovery" in fs
    record("shutdown: data disk is clean", bool(state) and state[1].strip() == "clean" and not needs, f"{state and state[1]}, journal replay needed={needs}")

    vm = Vm("killed", swap, quick=True)

    @guarded("kill: engine killed while writing")
    def kill():
        t = vm.wait_shell()
        record("boot: product shell answers, without the 12s wait", True, f"{t:.1f}s")
        _, out = vm.sh("cat /persist/marker /persist/marker2")
        record("shutdown: data written before poweroff is there on the next boot", out.split() == ["before-poweroff", "unsynced-by-us"], out.replace("\n", " "))
        vm.sh("head -c 20000000 /dev/urandom > /persist/safe; sync; sha256sum /persist/safe > /persist/safe.sum; sync; "
              "setsid sh -c 'while true; do head -c 5000000 /dev/urandom > /persist/busy; done' >/dev/null 2>&1 &")
        time.sleep(1)
        os.kill(vm.pid, signal.SIGKILL)
        a = time.monotonic()
        code = vm.host.wait(10)
        time.sleep(3)
        alive, socks = vm.leftovers()
        record("kill: engine killed while writing", True, f"host process saw exit {code}")
        record("kill: helper processes still running 3s later", not alive, alive or "none")
        record("kill: stale socket files", None, socks or "none")
    kill()
    vm.finish()

    vm = Vm("recovered", swap, quick=True)

    @guarded("kill: next boot recovers")
    def recover():
        t = vm.wait_shell()
        _, out = vm.sh("sha256sum -c /persist/safe.sum; dmesg | grep -i 'recovery\\|orphan' | tail -2")
        record("kill: next boot recovers, synced data intact", "/persist/safe: OK" in out, f"shell after {t:.1f}s; {out}")
        # Now the other way round: the process that owns the network dies.
        os.kill(vm.host.pid, signal.SIGKILL)
        vm.host.wait()
        time.sleep(2)
        alive = Path(f"/proc/{vm.pid}").exists() and "Z" not in Path(f"/proc/{vm.pid}/stat").read_text().split()[2]
        net = "not asked"
        if alive:
            try:
                net = vm.sh("wget -q -T 4 -O /dev/null http://dl-cdn.alpinelinux.org/ && echo REACHED || echo blocked", 15)[1]
            except Exception as e:  # noqa: BLE001
                net = f"no answer ({type(e).__name__})"
        record("kill: network owner dies, guest has no network", net != "REACHED", f"engine still running={alive}; guest network: {net}")
    recover()
    vm.finish()


def quiet(fn):
    try:
        fn()
    except Exception:  # noqa: BLE001
        pass


def main():
    status = Path("/proc/self/status").read_text()
    pick = lambda k: re.search(rf"^{k}:\s+(.*)$", status, re.M)[1]
    record("privileges of everything started here", None,
           f"uid {os.getuid()}, CapEff {pick('CapEff')}, NoNewPrivs {pick('NoNewPrivs')}")
    links = lambda: subprocess.run(["ip", "-o", "link"], capture_output=True, text=True).stdout.count("\n")
    before = links()
    try:
        swap = boot_loop()
    except Exception as e:  # noqa: BLE001
        record("boot: kernel hands over to userspace (5 boots)", False, f"{type(e).__name__}: {e}")
        return
    vm = Vm("main", swap)
    try:
        t = vm.wait_shell()
        record("boot: product shell answers over vsock", True, f"{t:.1f}s from start of the engine")
        t = None
        for _ in range(300):
            if vm.sh("test -e /run/appliance/runtime-ready")[0] == 0:
                t = time.monotonic() - vm.t0
                break
            time.sleep(0.1)
        record("boot: Runtime profile reports ready (containerd up)", t is not None, f"{t:.1f}s" if t else "not within 30s")
        _, out = vm.sh("uname -r; for d in vda vdb vdc; do echo $d $(blkid /dev/$d); done; mount | grep -c '/persist '; cat /sys/block/vdb/ro; nproc; free -m | awk '/Mem/{print $2}'")
        lines = out.splitlines()
        record("disks: guest finds its data on vda and boot media on vdb",
               'LABEL="appliance-data"' in lines[1] and "APPLIANCE" in lines[2] and lines[4] == "1" and lines[5] == "1", " | ".join(lines))
        _, out = vm.sh("dmesg | grep -ciE 'call trace|BUG:|soft lockup'; dmesg | grep -m1 'WARNING:'; dmesg | grep -iE 'clocksource: Switched|virtio.*(fail|error)' | tail -4")
        record("guest kernel log has no errors", out.splitlines()[0] == "0", out.replace("\n", " | "))
        if ENGINE in ("krun-acpi", "krun-pci"):
            line = next((l for l in (OUT / "main.engine.log").read_text().splitlines() if l.startswith("landlock: active")), "not active")
            record("sandbox: engine cannot open files outside the VM", "denied" in line, line)
        mem = {"engine": pss(vm.pid), **{n: pss(p.pid) for n, p in vm.helpers.items()}}
        record("memory: host MiB (engine includes touched guest memory)", None, mem)
        record("processes per VM besides the engine", None, list(vm.helpers) or "none")
        for tests in (vsock_tests, fs_tests, net_tests):
            try:
                tests(vm)
            except Exception as e:  # noqa: BLE001
                record(tests.__name__, False, f"{type(e).__name__}: {e}")
    except Exception as e:  # noqa: BLE001
        record("boot: product shell answers over vsock", False, f"{type(e).__name__}: {e}")
        vm.finish()
        return
    record("net: no network interface was added on the host", links() == before, f"{before} before, {links()} after")
    shutdown_and_kill(swap, vm)


main()
rows = "\n".join(f"| {r['test']} | {r['status']} | {r['detail'][:400].replace('|', '/').replace(chr(10), ' ')} |" for r in RESULTS)
(OUT / "table.md").write_text(f"### {ENGINE}\n\n| Test | Result | Detail |\n| --- | --- | --- |\n{rows}\n")
