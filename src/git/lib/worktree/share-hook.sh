#!/bin/sh
# The global git hook of `tools git worktree share --everywhere on`: a post-checkout hook in the user's git config
# (`hook.gt-share-source.*`, Git 2.54 and later), so it runs in every repository without a file in any of them.
#
# It must end at once for everything but a new linked worktree, because git also runs it for every `git checkout`,
# `switch` and rebase step. Args: $1 = previous HEAD, $2 = new HEAD, $3 = 1 for a branch checkout.
[ "$3" = "1" ] || exit 0
[ "$1" = "0000000000000000000000000000000000000000" ] || exit 0
# A linked worktree has a `.git` file; the first checkout of a clone has a folder.
[ -f .git ] || exit 0

root="$(cd "$(dirname "$0")/../../../.." && pwd)" || exit 0
[ -x "$root/tools" ] || exit 0
# Never fail the checkout: a worktree with its own copy of every file is a good worktree.
"$root/tools" git worktree share --hook || true
exit 0
