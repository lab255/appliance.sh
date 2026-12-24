#!/usr/bin/env bash
# Experiment only. Each part goes on when the one before it fails.
node spike/launcher.mjs "$OUT/native" 2>&1 | tee "$OUT/native/launcher.txt"
OUT="$OUT/native" node bin/window.mjs spike/shots.ts
echo "the window ended with $?"
true
