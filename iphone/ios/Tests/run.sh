#!/bin/zsh
# Logic tests of the app's wire format, parsers and outgoing state machine, compiled for macOS
# (no simulator needed). Storage checks use a temporary test-only directory, never the app's cache.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
swiftc -D APEX_LOGIC_TESTS -parse-as-library -O -o "$OUT/apex-tests" Sources/App/Core/*.swift Sources/App/Store/Cache.swift Sources/App/Store/ConversationModel.swift Sources/App/Store/MediaCache.swift Tests/Checks.swift
APEX_CHECKS_ROOT="$OUT" "$OUT/apex-tests"
