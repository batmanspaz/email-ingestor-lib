#!/usr/bin/env bash
# tasks.db #3179 (2026-11-29): the required `scan` check must reflect the WHOLE branch, not just the last push.
# gitleaks-action@v2 on `push` scans only the commits in the push payload (`--log-opts=-1` for one commit), so a
# secret in commit A followed by a clean commit B went green on head B. This script picks the range itself:
#   - push to a non-default branch: every commit on the branch that is not on the default branch
#     (BASE_REF..AFTER, BASE_REF defaults to origin/<default>), so the head-SHA check covers the full PR range.
#   - push to the default branch: the pushed range BEFORE..AFTER (as before); full history up to AFTER when
#     BEFORE is missing (new branch, force-push that dropped it).
# --diff-merges=first-parent: plain `git log -p` shows NO diff for a merge commit, so a secret added while resolving a
# merge (e.g. GitHub web conflict resolution) was never scanned. first-parent diffs each merge against its first parent.
# Env: DEFAULT_BRANCH, REF_NAME, BEFORE, AFTER (default HEAD), BASE_REF, GITLEAKS (default gitleaks).
# PRINT_RANGE=1 prints the chosen git range and exits (used by the unit test).
set -euo pipefail
ZERO=0000000000000000000000000000000000000000
DEFAULT_BRANCH="${DEFAULT_BRANCH:?DEFAULT_BRANCH required}"
REF_NAME="${REF_NAME:?REF_NAME required}"
AFTER="${AFTER:-HEAD}"
BEFORE="${BEFORE:-}"
BASE_REF="${BASE_REF:-origin/$DEFAULT_BRANCH}"

if [ "$REF_NAME" = "$DEFAULT_BRANCH" ]; then
  if [ -n "$BEFORE" ] && [ "$BEFORE" != "$ZERO" ] && git cat-file -e "$BEFORE^{commit}" 2>/dev/null; then
    range="$BEFORE..$AFTER"
  else
    range="$AFTER"
  fi
else
  if git rev-parse -q --verify "$BASE_REF^{commit}" >/dev/null; then
    range="$BASE_REF..$AFTER"
  else
    # No default branch to compare against: fail toward MORE scanning, never less.
    echo "::warning::secret-scan: $BASE_REF not found; scanning the full history of $AFTER" >&2
    range="$AFTER"
  fi
fi

if [ "${PRINT_RANGE:-}" = "1" ]; then echo "$range"; exit 0; fi

count=$(git rev-list --count "$range")
echo "secret-scan: ref=$REF_NAME range=$range commits=$count"
if [ "$count" = "0" ]; then
  echo "secret-scan: no commits in range (branch has nothing beyond $BASE_REF); nothing to scan"
  exit 0
fi
"${GITLEAKS:-gitleaks}" git --no-banner --redact --exit-code 1 --log-opts="--diff-merges=first-parent $range" .
