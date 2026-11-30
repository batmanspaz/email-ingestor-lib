#!/usr/bin/env bash
# tasks.db #3179: proves secret-scan.sh bites on the holes the 2026-11-29 reviews found, with the REAL gitleaks.
# Fixture repo (tokens generated at run time, so no secret-shaped string is ever committed to this repo):
#   case 1  branch `feature`: commit A adds a token, CLEAN commit B on top.
#           - scanning only head B (what gitleaks-action did on push) must PASS -> the hole is real
#           - secret-scan.sh must exit 1 AND report gitleaks' "leaks found"
#   case 2  branch `merged`: the token is added INSIDE a merge commit (conflict-resolution style), both parents clean.
#           - secret-scan.sh must exit 1 AND report "leaks found" (needs --diff-merges=first-parent)
#   control branch `clean`: clean commits and a clean merge -> secret-scan.sh must exit 0
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
G="${GITLEAKS:-gitleaks}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cd "$T" || exit 1
fail() { echo "BITE: FAIL - $1"; exit 1; }
tok() { echo "ghp_$(head -c 2000 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-36)"; }
commit() { git add -A && git commit -qm "$1"; }
git init -q -b main . && git config user.email bite@example.invalid && git config user.name bite \
  && git config core.hooksPath /dev/null || fail "fixture init"   # fixture only: no local pre-commit hook
echo readme > README.md && commit base

scan() { # $1 = branch; prints output, returns exit code
  DEFAULT_BRANCH=main REF_NAME="$1" AFTER="$1" BASE_REF=main GITLEAKS="$G" bash "$HERE/secret-scan.sh" 2>&1
}
expect_leak() { # $1 = branch, $2 = case name
  out="$(scan "$1")"; rc=$?
  [ "$rc" = "1" ] || fail "$2: expected exit 1, got $rc"
  printf '%s' "$out" | grep -q "leaks found" || fail "$2: exit 1 but gitleaks did not report 'leaks found' (tool error?)"
}

# case 1: secret in an earlier commit, clean head
git checkout -qb feature main
printf 'const token = "%s";\n' "$(tok)" > config.js && commit "A: adds a token"
echo clean > other.txt && commit "B: clean"
"$G" git --no-banner --redact --exit-code 1 --log-opts=-1 . >/dev/null 2>&1 \
  || fail "fixture broken: head-only scan should pass on clean commit B"
expect_leak feature "earlier-commit secret"

# case 2: secret added inside a merge commit
git checkout -qb side main && echo s > side.txt && commit side
git checkout -qb merged main && echo m > m.txt && commit m
git merge -q --no-ff --no-commit side >/dev/null 2>&1
printf 'const token = "%s";\n' "$(tok)" > merge-fix.js && git add -A && git commit -qm "Merge side (resolution adds a token)"
expect_leak merged "merge-commit secret"

# control: clean branch with a clean merge must pass
git checkout -qb clean main && echo c > c.txt && commit c
git merge -q --no-ff -m "clean merge" side >/dev/null 2>&1 || fail "fixture: clean merge"
out="$(scan clean)"; rc=$?
[ "$rc" = "0" ] || fail "clean control: expected exit 0, got $rc: $out"

echo "BITE: PASS - earlier-commit and merge-commit secrets caught (exit 1 + leaks found); clean branch passes"
