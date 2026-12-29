#!/usr/bin/env bash
# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0

# Checks that every non-merge commit between two revisions is signed off by its author (see the DCO
# section of CONTRIBUTING.md). Usage: scripts/dco-check.sh <base> <head>
set -euo pipefail

commits=$(git rev-list --no-merges "$1..$2")
failed=0
for commit in $commits; do
  email=$(git show -s --format=%ae "$commit")
  # Dependabot cannot sign the DCO.
  if [[ "$email" == *"dependabot[bot]@users.noreply.github.com" ]]; then continue; fi
  signers=$(git show -s --format='%(trailers:key=Signed-off-by,valueonly)' "$commit")
  if ! grep -qiF "<$email>" <<<"$signers"; then
    echo "Not signed off by its author: $(git show -s --format='%h %s' "$commit")"
    failed=1
  fi
done
if [[ $failed -ne 0 ]]; then
  echo 'Sign off your commits with "git rebase --signoff main" and push again. See CONTRIBUTING.md.'
  exit 1
fi
echo "dco-check: ok"
