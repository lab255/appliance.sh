#!/bin/sh
# Shows the fingerprint of a copy of the key that signs the lists of files for the
# installers, and nothing else of it. Compare it with the one in docs/release.md:
#
#   <command that prints the key> | sh scripts/install/check-install-key.sh /dev/stdin
#   sh scripts/install/check-install-key.sh <file with the private key>
set -eu
set +x

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

[ "$#" -eq 1 ] || fail "Name one file with the private key."
[ -r "$1" ] || fail "The file could not be read: $1"
# The SHA-256 of the public key that belongs to it. A P-256 key always has 91 bytes.
public=$(openssl ec -in "$1" -passin pass: -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
[ "${#public}" -eq 124 ] || fail "This file is not a complete private key for the installers."
printf '%s\n' "$public" | openssl base64 -d -A | openssl dgst -sha256 | sed 's/^.*= *//'
