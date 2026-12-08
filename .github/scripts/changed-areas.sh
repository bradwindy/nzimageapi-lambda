#!/usr/bin/env bash
# Prints which parts of the repo changed between two commits, as GitHub Actions outputs:
#   worker=true|false    worker/ (the API Worker)
#   reviewer=true|false  collection-reviewer-web/
#   lambda=true|false    converter/, guard/, template.yaml (the SAM stack) or worker/wrangler.jsonc
#                        (its JP2_CONVERTER_URL is checked against the stack by the deploy job)
# Usage: changed-areas.sh <pr|push> <base-sha> <head-sha>
# For a pull request the diff runs from the merge base (three-dot), so it only counts the PR's own
# changes. For a push it compares the two trees directly, so a force-push that drops commits still
# counts what it removed. Renames list both paths, so moving a file out of an area counts too. A change to the CI workflow or this script marks every area changed. So does any
# case where the diff can't be worked out (a missing or all-zero base, as on a new branch, or a
# commit that isn't in the clone): running too much is safe, skipping a deploy is not.
set -uo pipefail

mode="${1:-}"
base="${2:-}"
head="${3:-}"

all() {
  echo "worker=true"
  echo "reviewer=true"
  echo "lambda=true"
  exit 0
}

if [ -z "$base" ] || [ -z "$head" ] || [ -z "${base//0/}" ]; then
  echo "No usable base commit, running everything." >&2
  all
fi

if [ "$mode" = "pr" ]; then
  range="$base...$head"
else
  range="$base $head"
fi
# shellcheck disable=SC2086 # range is one or two revisions on purpose
if ! files=$(git diff --no-renames --name-only $range 2>/dev/null); then
  echo "Could not diff $range, running everything." >&2
  all
fi

worker=false
reviewer=false
lambda=false
while IFS= read -r f; do
  case "$f" in
    .github/workflows/ci-cd.yml|.github/scripts/changed-areas.sh) all ;;
    worker/wrangler.jsonc) worker=true; lambda=true ;;
    worker/*) worker=true ;;
    collection-reviewer-web/*) reviewer=true ;;
    converter/*|guard/*|template.yaml) lambda=true ;;
  esac
done <<< "$files"

echo "worker=$worker"
echo "reviewer=$reviewer"
echo "lambda=$lambda"
