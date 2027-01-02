#!/usr/bin/env bash
# clean-base.sh <branch>: prints the commit that a push to <branch> is compared with, the newest one whose push run was
# clean. Prints nothing when the last 20 runs hold none or GitHub does not answer, and then everything runs.
#
# Not `github.event.before`: a newer push ends the run before it (`concurrency` in ci.yml), so the commit before a push
# may have been tested by nobody.
# 🛑 Not the conclusion of the run either. The test step is `continue-on-error`, so a run with failing tests ends as
# "success", and as the base it would hide the broken test: the next push does not select its file any more. So each
# part of the tests has the step "Tests passed", which GitHub skips when they did not pass, and this script reads it.
set -euo pipefail

branch=${1:?usage: clean-base.sh <branch>}
repo=${GITHUB_REPOSITORY:?}

if ! runs=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?branch=$branch&event=push&status=success&per_page=20" \
    --jq '.workflow_runs[] | "\(.id) \(.head_sha)"'); then
    echo "clean-base: GitHub did not list the runs of $branch" >&2
    exit 0
fi

while read -r id sha; do
    [[ -n "$id" ]] || continue
    passed=$(gh api "repos/$repo/actions/runs/$id/jobs?per_page=100" --jq '
        [.jobs[] | select(.name | startswith("test ("))]
        | length > 0 and all(.[]; any(.steps[]; .name == "Tests passed" and .conclusion == "success"))') || passed=unknown

    if [[ "$passed" == "true" ]]; then
        echo "$sha"
        exit 0
    fi

    echo "clean-base: run $id of ${sha:0:10} is no base, its tests did not all pass" >&2
done <<< "$runs"
