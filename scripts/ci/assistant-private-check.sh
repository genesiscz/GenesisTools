#!/usr/bin/env bash
# assistant-private-check.sh: nothing private leaves with the assistant's files.
#
# The assistant in GenesisKit comes from a private repository, and a push cannot be taken back. placeholder-check.sh reads
# the whole tree at the pushed commit with the list of this Mac. This check is narrower and deeper: it takes only the
# commits that carry the assistant, but EVERY one that leaves, with a list of its own. A word that a later commit removes
# is still public.
#
# A commit carries the assistant when it changes a file below GenesisKitAI* (libraries, tests, hosts) or a file that the
# private app shares with the base, or when it adds a "Copied from Rewinder/" line anywhere. Of such a commit it reads:
#   - these files in full,
#   - each line that it adds to any other file, and the name of each file,
#   - its message.
# A picture cannot be searched, so each binary file is named for a person to look at. Keys are read by gitleaks.
#
# The list lives outside every repository: $ASSISTANT_MARKERS_FILE, or
# ~/.genesis-tools/placeholder-check/assistant.txt. One `label<TAB>pattern` in a line, the pattern is PCRE, case does not
# count. There is no switch: without the list, or without gitleaks, a push that carries the assistant is refused.
#
# It prints the commit, the file and the line, and never the text.
#
# Usage: bash scripts/ci/assistant-private-check.sh [base] [tip] [repo-root]
#   base: the newest commit that is public already. Without one, the merge base with origin/master.
#   tip: the commit that leaves. Without one, HEAD.
# Exit 0 when clean or when nothing of the assistant leaves, 1 on a find or a missing tool, >1 when the scan itself broke.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${3:-$SCRIPT_DIR/../..}"
source "$SCRIPT_DIR/require-grep.sh"

KIT=src/macos/GenesisKit
OWN=(
    ":(top,glob)$KIT/Sources/GenesisKitAI*/**"
    ":(top,glob)$KIT/Tests/GenesisKitAI*/**"
    ":(top,glob)$KIT/Sources/GenesisKitCatalog/KitCatalogAssistant*"
)
# Files of the base that the private app changed in its own copy, and whose changes come back.
SHARED=(
    ":(top,glob)$KIT/Sources/GenesisKitBase/Perf/**"
    ":(top,glob)$KIT/Sources/GenesisKitBase/**/ConstraintSafeWindow.swift"
)
# A line that a person read and found harmless, as file:line:sha256 of its text. It counts for the assistant's own files only.
# A line that moves or changes is found again. Its text is not written here, because this file is read for private words too.
KNOWN=(
    # The public name of a product, in the title of its provider.
    "$KIT/Sources/GenesisKitAIEngine/Providers/PlanProvider.swift:35:b5d3012e2f0164132b846afa1d546286c213dbb6a19c823b81b6a87a929a6208"
)
BASE="${1:-}"
TIP="${2:-HEAD}"

if [ -z "$BASE" ]; then
    BASE=$(git merge-base "$TIP" origin/master)
fi

# An unknown commit gives an empty range, and an empty range reads as clean.
for commit in "$BASE" "$TIP"; do
    git rev-parse --quiet --verify "$commit^{commit}" >/dev/null || {
        echo "::error:: assistant-private-check: '$commit' is no commit here, so nothing was checked."
        exit 2
    }
done

own=$(git rev-list "$BASE..$TIP" -- "${OWN[@]}"; git log --format=%H -G'^// Copied from Rewinder/' "$BASE..$TIP")
shared=$(git rev-list "$BASE..$TIP" -- "${SHARED[@]}")
COMMITS=()

while IFS= read -r commit; do
    COMMITS+=("$commit")
done < <(printf '%s\n%s\n' "$own" "$shared" | grep -v '^$' | sort -u)

if [ "${#COMMITS[@]}" -eq 0 ]; then
    echo "✓ no commit that leaves carries the assistant"
    exit 0
fi

LIST="${ASSISTANT_MARKERS_FILE:-${HOME}/.genesis-tools/placeholder-check/assistant.txt}"

if [ ! -f "$LIST" ] && [ -z "$own" ]; then
    echo "⚠ ${#COMMITS[@]} commit(s) change files that a private app shares, and the list of private words is not on this machine: not checked"
    exit 0
fi

if [ ! -f "$LIST" ]; then
    echo "✗ ${#COMMITS[@]} commit(s) carry the assistant, and the list of private words is not there: $LIST"
    echo "  These files come from a private repository. Push them from the machine that has the list."
    exit 1
fi

if ! command -v gitleaks >/dev/null 2>&1; then
    echo "✗ ${#COMMITS[@]} commit(s) carry the assistant, and gitleaks is not installed, so no key was looked for"
    echo "  Install it: brew install gitleaks"
    exit 1
fi

# A comment, an empty line and an empty pattern are no needle. Fed to git they match nothing or every line.
patterns() {
    awk -F '\t' '/^[[:space:]]*(#|$)/ { next } { p = NF > 1 ? substr($0, index($0, "\t") + 1) : $0 } p != "" { print p }' "$LIST"
}

COUNT=$(patterns | wc -l | tr -d ' ')

if [ "$COUNT" -eq 0 ]; then
    echo "::error:: $LIST holds no pattern, so nothing was checked."
    exit 2
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/assistant-private-check.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
FOUND=0

# found <status of git grep> <commit> <"file:line" for each hit>: counts and prints, or stops when the scan broke.
# 0 = matched, 1 = no match, more = the scan broke.
found() {
    if [ "$1" -gt 1 ]; then
        echo "::error:: \`git grep\` exited $1 on ${2:0:12}: nothing was checked. A pattern in $LIST may not compile."
        exit "$1"
    fi

    if [ "$1" -eq 0 ]; then
        printf '%s\n' "$3" | sed "s/^/  ${2:0:12} /"
        FOUND=$((FOUND + $(printf '%s\n' "$3" | wc -l)))
    fi
}

# unknown, with "commit:file:line:text" for each hit on stdin: "file:line" of each one that is not in KNOWN.
unknown() {
    local LC_ALL=C hit file line sum

    while IFS= read -r hit; do
        hit=${hit#*:}
        file=${hit%%:*}
        hit=${hit#*:}
        line=${hit%%:*}

        if [[ " ${KNOWN[*]}" == *" $file:$line:"* ]]; then
            sum=$(printf '%s' "${hit#*:}" | shasum -a 256 | cut -d' ' -f1)

            if [[ " ${KNOWN[*]} " == *" $file:$line:$sum "* ]]; then
                echo "  a known line: ${commit:0:12} $file:$line" >&2
                continue
            fi
        fi

        printf '%s:%s\n' "$file" "$line"
    done
}

for commit in "${COMMITS[@]}"; do
    hits=$(git grep -nIPi -f <(patterns) "$commit" -- "${OWN[@]}" "${SHARED[@]}") && status=0 || status=$?

    if [ "$status" -eq 0 ]; then
        hits=$(printf '%s\n' "$hits" | unknown)
        [ -n "$hits" ] || status=1
    fi

    found "$status" "$commit" "$hits"

    {
        git show --format= --name-only --diff-filter=d "$commit" | awk '$0 != "" { print "(the name of a file):" NR ":" $0 }'
        git show --format= -U0 --no-color --no-ext-diff --diff-filter=d "$commit" -- \
            . "${OWN[@]/#:(top,glob)/:(top,glob,exclude)}" "${SHARED[@]/#:(top,glob)/:(top,glob,exclude)}" |
            LC_ALL=C awk '/^\+\+\+ b\// { file = substr($0, 7); next }
                /^@@/ { split($3, at, ","); line = substr(at[1], 2) + 0; next }
                /^\+/ { print file ":" line ":" substr($0, 2); line++ }'
    } >"$scratch/added"
    hits=$(git -C "$scratch" grep --no-index -haPi -f <(patterns) -- added | LC_ALL=C cut -d: -f1,2) && status=0 || status=$?
    found "$status" "$commit" "$hits"

    git show --format= --numstat --diff-filter=d "$commit" | awk -F '\t' -v at="${commit:0:12}" '$1 == "-" { print "  look at it yourself: " at " " $3 }'
done

GREPS=()

while IFS= read -r pattern; do
    GREPS+=("--grep=$pattern")
done < <(patterns)

messages=$(git log --no-walk -i -P "${GREPS[@]}" --format='  %h in its message' "${COMMITS[@]}")

if [ -n "$messages" ]; then
    printf '%s\n' "$messages"
    FOUND=$((FOUND + $(printf '%s\n' "$messages" | wc -l)))
fi

if ! leaks=$(gitleaks git --no-banner --redact --log-opts="$BASE..$TIP" . 2>&1); then
    printf '%s\n' "$leaks" | grep -E 'File:|Line:|Commit:|RuleID:|leaks found|ERR|FTL' | LC_ALL=C sed 's/^/  /'
    FOUND=$((FOUND + 1))
fi

if [ "$FOUND" -gt 0 ]; then
    echo "✗ assistant-private-check: $FOUND place(s) in ${#COMMITS[@]} commit(s). The text is not printed here."
    echo "  A later commit does not help: take the line out of the commit that holds it, before any push."
    exit 1
fi

echo "✓ assistant-private-check: $COUNT pattern(s) over ${#COMMITS[@]} commit(s), their added lines, file names and messages, nothing found"
