#!/usr/bin/env python3
"""Add to media.json what the engines need to know about the kernel file."""
import hashlib, json, struct, sys

path = sys.argv[1]
media = json.load(open(path))
data = open(media["kernel"], "rb").read()
setup_sects = data[0x1F1] or 4
offset, length = struct.unpack_from("<II", data, 0x248)
start = (setup_sects + 1) * 512 + offset
magic = data[start : start + 4]
kind = {b"\x1f\x8b": "gz", b"\x28\xb5": "zstd", b"BZ": "bz2", b"\xfd7": "xz", b"\x02!": "lz4", b"\x5d\x00": "lzma"}.get(magic[:2], "unknown")
media["kernelFormat"] = kind
media["kernelRawSha256"] = hashlib.sha256(data).hexdigest()
# libkrun hands the kernel the exact initramfs length; a length that is not a
# whole number of pages makes Linux log a warning. Zero padding is valid cpio.
padded = "/tmp/lab-home/initramfs.padded"
initramfs = open(media["initramfs"], "rb").read()
open(padded, "wb").write(initramfs + b"\0" * (-len(initramfs) % 4096))
media["initramfsPadded"] = padded
json.dump(media, open(path, "w"), indent=1)
print(f"bzImage protocol {struct.unpack_from('<H', data, 0x206)[0]:#x}, payload {length} bytes at {start}, magic {magic.hex()} = {kind}")
