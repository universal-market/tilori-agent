#!/bin/sh
# Copies this repo's skills/ into a plugin, or checks that its copy matches.
# Plugins are installed straight from Git, so each one carries the files.
#
#   sh scripts/sync-skills.sh <plugin skills dir>           # copy
#   sh scripts/sync-skills.sh --check <plugin skills dir>   # exit 1 if they differ
#
# Only the skills this repo has are touched: a plugin's own skills stay as they
# are. Edit a shared skill here, never in a plugin.
set -eu
check=
[ "${1:-}" = --check ] && { check=1; shift; }
[ $# -eq 1 ] && [ -d "$1" ] || { echo "usage: sh sync-skills.sh [--check] <plugin skills dir>" >&2; exit 2; }
dest=$(cd "$1" && pwd)
src=$(cd "$(dirname "$0")/../skills" && pwd)
[ "$src" != "$dest" ] || { echo "source and destination are the same: $src" >&2; exit 2; }
bad=
for s in "$src"/*/; do
  name=$(basename "$s")
  if [ -n "$check" ]; then
    diff -r "$src/$name" "$dest/$name" >&2 || bad=1
  else
    rm -rf "${dest:?}/$name"
    cp -R "$src/$name" "$dest/$name"
    echo "$name"
  fi
done
if [ -n "$bad" ]; then
  echo "shared skills differ from tilori-agent's: change them there, then run sync-skills.sh" >&2
  exit 1
fi
[ -z "$check" ] || echo "shared skills match"
