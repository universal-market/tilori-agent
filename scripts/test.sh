#!/bin/sh
# Runs the tests under a fresh temp HOME with TILORI_HOME unset, so nothing
# can reach the real ~/.config/tilori. tests/setup.ts refuses to run otherwise.
set -eu
cd "$(dirname "$0")/.."
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
chmod 700 "$t"
# The tests' own temp dirs go in $t too (TMPDIR), so the check below sees
# exactly this run's leftovers; HOME stays inside it for tests/setup.ts.
mkdir "$t/home"
env -u TILORI_HOME -u TILORI_AGENT -u TILORI_URL HOME="$t/home" TMPDIR="$t" PATH="$(dirname "$BUN"):$PATH" "$BUN" test ./tests "$@"
# UNI-1236: the s0 tests remove the temp homes they make (tests/s0-util.ts).
left=$(find "$t" -maxdepth 1 -name 's0-*' | wc -l)
[ "$left" -eq 0 ] || { echo "$left s0-* temp dir(s) left after the tests: tempDir() callers must run afterAll(removeTempDirs) (UNI-1236)" >&2; exit 1; }
