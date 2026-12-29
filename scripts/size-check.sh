#!/usr/bin/env bash
# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0

# Rejects files over 1 MiB, which .gitignore cannot do.
# Usage: scripts/size-check.sh                 checks the staged files (used by .githooks/pre-commit)
#        scripts/size-check.sh <base> <head>   checks every file added or changed between two revisions
set -euo pipefail

max=1048576
if [[ $# -eq 2 ]]; then
  objects=$(git rev-list --objects "$1..$2")
else
  objects=$(git -c core.quotePath=false diff --cached --raw --no-abbrev --no-renames --diff-filter=d |
    awk -F'\t' '{ split($1, f, " "); print f[4] " " $2 }')
fi
large=$(git cat-file --batch-check='%(objecttype) %(objectsize) %(rest)' <<<"$objects" |
  awk -v max="$max" '$1 == "blob" && $2 > max { size = $2; sub(/^[^ ]+ [^ ]+ /, ""); print "  " $0 " (" size " bytes)" }')
if [[ -n "$large" ]]; then
  echo "size-check: these files are over 1 MiB:"
  echo "$large"
  exit 1
fi
echo "size-check: ok"
