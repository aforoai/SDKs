#!/usr/bin/env bash
# Copies this repo into a clone of the public mirror (aforoai/SDKs) and commits
# the sync on a new branch (G318). It does not push: review the diff, then
# `git push -u origin HEAD && gh pr create --fill` from the mirror clone.
#
#   scripts/sync-mirror.sh <mirror-clone>
#
# What is copied is exactly what scripts/check-mirror-sync.sh compares:
#   - every module, into <mirror>/aforo-metering-sdks/ (rsync --delete), minus
#     build output and the files this repo keeps for itself (PUBLISHING.md,
#     VERSIONING.md, CLAUDE.md, .github/);
#   - the four publish/release workflows, into <mirror>/.github/workflows/.
#     Syncs #72, #81 and #83 skipped this step by hand, which left the mirror's
#     publish workflows on checkout v4.4.0 (G318 detector run 45117527073).
#
# The commit title must stay "sync: aforo-metering-sdks@<sha> ...": the mirror's
# mirror-sync-guard check only lets a PR touch these paths under that title, and
# check-mirror-sync.sh finds the last sync by it.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <mirror-clone>" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIRROR="$(cd "$1" && pwd)"
command -v rsync >/dev/null || { echo "rsync is required" >&2; exit 2; }

if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  echo "this repo has uncommitted changes; sync from a clean checkout" >&2
  exit 2
fi
if [[ -n "$(git -C "$MIRROR" status --porcelain)" ]]; then
  echo "the mirror clone has uncommitted changes" >&2
  exit 2
fi

echo "checking for mirror-side edits first"
bash "$ROOT/scripts/check-mirror-sync.sh" "$MIRROR"

SHA=$(git -C "$ROOT" rev-parse --short HEAD)
SUBJECT=$(git -C "$ROOT" log -1 --format=%s)
git -C "$MIRROR" fetch -q origin main
git -C "$MIRROR" checkout -q -b "sync/metering-sdks-${SHA}" origin/main

# --checksum: by default rsync skips a file whose size and timestamp match. Two fresh
# clones share timestamps, and a version bump (2.1.1 -> 2.2.0) keeps the size, so
# the default left client.ts and _version.py at the old version.
rsync -a --checksum --delete \
  --exclude .git --exclude .github --exclude node_modules --exclude dist \
  --exclude target --exclude __pycache__ --exclude '*.egg-info' --exclude coverage \
  --exclude .coverage --exclude .pytest_cache --exclude .venv --exclude .DS_Store \
  --exclude PUBLISHING.md --exclude VERSIONING.md --exclude CLAUDE.md \
  "$ROOT/" "$MIRROR/aforo-metering-sdks/"
for wf in publish-npm publish-pypi publish-maven release; do
  cp "$ROOT/.github/workflows/$wf.yml" "$MIRROR/.github/workflows/$wf.yml"
done

git -C "$MIRROR" add -A aforo-metering-sdks .github/workflows
if git -C "$MIRROR" diff --cached --quiet; then
  echo "nothing to sync: the mirror already matches ${SHA}"
  exit 0
fi
git -C "$MIRROR" commit -q -m "sync: aforo-metering-sdks@${SHA} (${SUBJECT})"
git -C "$MIRROR" --no-pager show --stat --format='%s' HEAD
echo
echo "Review, then from $MIRROR: git push -u origin HEAD && gh pr create --fill"
echo "If the mirror's ci.yml needs a new module or job, add it in the same PR."
