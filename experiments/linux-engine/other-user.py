#!/usr/bin/env python3
"""Run as a different, unprivileged user: can it reach the guest's root shell
through the host kernel's vsock? Prints one line and exits."""
import socket, time

end = time.monotonic() + 150
while time.monotonic() < end:
    try:
        s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        s.settimeout(3)
        s.connect((3, 1024))
        s.sendall(b"rows 24 cols 80 root\nid -u; hostname; exit\n")
        out = b""
        while b := s.recv(4096):
            out += b
        print("another local user got:", out.decode(errors="replace").replace("\r", "").split("\n"))
        break
    except OSError:
        time.sleep(0.3)
else:
    print("another local user never connected")
