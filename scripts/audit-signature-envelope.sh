#!/usr/bin/env bash
#
# Fails if a published advisory (rustsec.org) reports a fault in a package that
# the crate packages/signature-envelope is locked to, or if one was withdrawn. Its
# cryptography is pinned to exact versions, so no fix arrives by itself.
#
# A package that is only no longer maintained is listed, and does not fail it.
#
# Usage: bash scripts/audit-signature-envelope.sh [another Cargo.lock]

set -euo pipefail

LOCK="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/packages/signature-envelope/Cargo.lock}"

if ! cargo audit --version >/dev/null 2>&1; then
  echo 'This needs cargo-audit: cargo install cargo-audit --version 0.23.0 --locked' >&2
  exit 1
fi
cargo audit --deny unsound --deny yanked --file "$LOCK"
