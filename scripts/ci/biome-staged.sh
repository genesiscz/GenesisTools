#!/bin/sh

# The pre-commit biome stage (moved verbatim from .githooks/pre-commit; scripts/ci/hook-stage.ts runs it as the
# pre-commit.biome and pre-commit.biome-dashboard gates).
#   sh scripts/ci/biome-staged.sh               formats the staged files of the repository
#   sh scripts/ci/biome-staged.sh --dashboard   the same inside src/claude-history-dashboard, when files there are staged
# GIT_INDEX_FILE is honoured: a partial `git commit <paths>` formats its temporary index.

set -e

# Biome's --staged flag selects working files, so format the index separately.
# Each staged blob gets its original full path in a temporary mirror of the
# configuration hierarchy. Exact-basename overrides and JSONC parser defaults
# then match, and Biome writes real file bytes without console substitutions.
# Never use --stdin-file-path as a source of blob bytes: Biome 2.5.11's console
# changes ✔ ✖ ⚠ ℹ into √ × ! i. Never stage the live working copy either: that
# would sweep in unstaged hunks or an editor's concurrent writes.
biome_staged() {
    bunx biome check --write --staged --no-errors-on-unmatched

    staged_mirror=$(mktemp -d)
    trap 'rm -rf "$staged_mirror"' EXIT
    repo_root=$(git rev-parse --show-toplevel)
    # Use existing assessed binaries; the mirror never installs dependencies.
    if [ -d "$repo_root/node_modules" ]; then
        ln -s "$repo_root/node_modules" "$staged_mirror/node_modules"
    fi
    git diff --cached --name-only --diff-filter=d --relative | while IFS= read -r f; do
        [ -n "$f" ] || continue
        git diff --quiet -- "$f" && continue
        entry=$(git ls-files --stage --full-name -- "$f")
        mode=$(printf '%s\n' "$entry" | cut -d' ' -f1)
        full=$(printf '%s\n' "$entry" | cut -f2)
        case "$mode" in 100644|100755) ;; *) continue ;; esac
        case "$(git diff --cached --numstat -- "$f")" in -*) continue ;; esac
        mkdir -p "$staged_mirror/$(dirname "$full")"
        config_dir=$(dirname "$full")
        while :; do
            for config in biome.json biome.jsonc .editorconfig; do
                if [ -f "$repo_root/$config_dir/$config" ]; then
                    cp "$repo_root/$config_dir/$config" "$staged_mirror/$config_dir/$config"
                fi
            done
            [ "$config_dir" != . ] || break
            config_dir=$(dirname "$config_dir")
        done
        target="$staged_mirror/$full"
        git show ":./$f" > "$target"
        # VCS ignores do not apply in this temporary tree, but configuration includes still do.
        if ! (cd "$(dirname "$target")" && bunx biome check --write --no-errors-on-unmatched --vcs-enabled=false "./$(basename "$target")") > /dev/null; then
            exit 1
        fi
        blob=$(git hash-object -w -- "$target")
        case "$entry" in *" $blob "*) continue ;; esac
        git update-index --cacheinfo "$mode,$blob,$full"
    done
    rm -rf "$staged_mirror"
    trap - EXIT
}

if [ "${1:-}" = "--dashboard" ]; then
    # Check if any dashboard files are staged
    if git diff --cached --name-only --diff-filter=d | grep -q '^src/claude-history-dashboard/'; then
        cd src/claude-history-dashboard
        biome_staged
    fi
    exit 0
fi

biome_staged
