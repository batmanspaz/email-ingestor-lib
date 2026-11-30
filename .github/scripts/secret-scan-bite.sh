#!/usr/bin/env bash
# tasks.db #3179: proves secret-scan.sh bites on the exact hole the 2026-11-29 review found. Fixture repo:
# main has one clean commit; branch `feature` adds a token in commit A, then a CLEAN commit B touches another file.
#   1. scanning only head B (what gitleaks-action did on push) must PASS  -> shows the hole is real
#   2. secret-scan.sh on the branch must FAIL                               -> shows the fix closes it
# The token is generated at run time, so no secret-shaped string is ever committed to this repo.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
G="${GITLEAKS:-gitleaks}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cd "$T"
git init -q -b main . && git config user.email bite@example.invalid && git config user.name bite && git config core.hooksPath /dev/null  # fixture only: no local pre-commit hook
echo "readme" > README.md && git add . && git commit -qm base
git checkout -qb feature
tok="ghp_$(head -c 2000 /dev/urandom | LC_ALL=C tr -dc "A-Za-z0-9" | cut -c1-36)"
printf 'const token = "%s";\n' "$tok" > config.js && git add . && git commit -qm "A: adds a token"
echo "clean" > other.txt && git add . && git commit -qm "B: clean"

if ! "$G" git --no-banner --redact --exit-code 1 --log-opts=-1 . >/dev/null 2>&1; then
  echo "BITE: FAIL - fixture broken: head-only scan should pass on clean commit B"; exit 1
fi
if DEFAULT_BRANCH=main REF_NAME=feature AFTER=HEAD BASE_REF=main GITLEAKS="$G" bash "$HERE/secret-scan.sh" >/dev/null 2>&1; then
  echo "BITE: FAIL - secret-scan.sh missed a token in an earlier branch commit"; exit 1
fi
echo "BITE: PASS - head-only scan misses commit A; secret-scan.sh catches it"
