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
# UNI-1236: tests remove the temp dirs they make (tests/temp.ts).
# Anything but the test HOME left in $t is a temp dir a test did not remove.
left=$(find "$t" -mindepth 1 -maxdepth 1 ! -name home | sed 's|.*/||' | sort)
[ -z "$left" ] || { printf '%s\n' "$left" >&2; echo "$(printf '%s\n' "$left" | wc -l) temp dir(s) above left after the tests: make them with tempDir() from tests/temp.ts and run afterAll(removeTempDirs) (UNI-1236)" >&2; exit 1; }
