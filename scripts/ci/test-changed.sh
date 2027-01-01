#!/usr/bin/env bash
# Bun follows imports for --changed. Hooks and workflow steps are read as files by their tests.
set -euo pipefail
base=${1:-}
# TEST_SHARD=2/3: this runner takes the second third of the files. Unset or empty: all of them.
shard=()
if [[ -n "${TEST_SHARD:-}" ]]; then shard=("--shard=$TEST_SHARD"); fi
full() {
    echo "[ci] full test suite${TEST_SHARD:+, part $TEST_SHARD}: $1"
    exec bun run test ${shard[@]+"${shard[@]}"}
}
[[ -n "$base" && "$base" != "0000000000000000000000000000000000000000" ]] || full "no comparison base"
if ! git cat-file -e "$base^{commit}" && ! git fetch --depth=1 origin "$base"; then
    full "comparison base unavailable"
fi
changed=$(git diff --name-only "$base" HEAD) || full "cannot read changed paths"
if ! git diff --quiet --diff-filter=D "$base" HEAD -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.mts' '*.cts' '*.mjs' '*.cjs'; then
    full "a removed module may have lost its import edges"
fi
if grep -Eq '(^|/)(bun\.lockb?|bunfig\.toml|tsconfig[^/]*\.json)$|^scripts/test[^/]*\.ts$|^scripts/ci/test-changed\.sh$|^src/utils/(test/|bun/preload-test)' <<< "$changed"; then
    full "test infrastructure or dependency graph changed"
fi
if grep -Eq '(^|/)package\.json$' <<< "$changed"; then
    while IFS= read -r manifest; do
        [[ "$manifest" == package.json || "$manifest" == */package.json ]] || continue
        # Script edits do not change module resolution. Added or unreadable manifests require full discovery.
        if ! git show "$base:$manifest" | bun -e '
            const before = await Bun.stdin.json(), after = await Bun.file(process.argv[1]).json();
            delete before.scripts; delete after.scripts;
            process.exit(Bun.deepEquals(before, after) ? 0 : 1);
        ' "$manifest"; then
            full "package manifest changed: $manifest"
        fi
    done <<< "$changed"
fi

extra=()
if grep -Eq '^\.githooks/|^scripts/git/install-hooks\.ts$' <<< "$changed"; then
    extra+=(scripts/ci/pre-commit-hook.test.ts scripts/ci/hook-stage.test.ts)
fi
# The pre-commit test runs the stage runner and the biome script as processes, so no import reaches them.
if grep -Eq '^scripts/ci/(hook-stage\.ts|biome-staged\.sh)$' <<< "$changed"; then
    [[ " ${extra[*]-} " == *" scripts/ci/pre-commit-hook.test.ts "* ]] || extra+=(scripts/ci/pre-commit-hook.test.ts)
fi
# pushed-tip.test.ts runs the real pre-push hook in a scratch repository.
if grep -Eq '^\.githooks/pre-push$|^scripts/ci/push-receipt\.ts$' <<< "$changed"; then
    extra+=(scripts/ci/pushed-tip.test.ts)
fi
if grep -Fxq '.github/workflows/ci.yml' <<< "$changed"; then
    extra+=(scripts/ci/typecheck.test.ts scripts/ci/summarize-tests.test.ts)
fi
if grep -Fxq 'scripts/ci/lint-changed.sh' <<< "$changed"; then
    extra+=(scripts/ci/lint-rules.test.ts)
fi
# A shell script's own suite runs it with bash, so Bun's import graph never connects the two
# (scripts/ci/ai-credentials-guard.sh and its planted-violation cases).
while IFS= read -r script; do
    [[ "$script" == *.sh && -f "${script%.sh}.test.ts" ]] || continue
    suite="${script%.sh}.test.ts"
    [[ " ${extra[*]-} " == *" $suite "* ]] || extra+=("$suite")
done <<< "$changed"
if grep -Eq '(^|/)\.env\.test' <<< "$changed"; then
    full "test environment changed"
fi
# A fixture is data its tests read, so Bun's import graph misses them. They live beside it: a snapshot belongs to the
# test file it is named after, and a __fixtures__ or fixtures folder to the tests under its parent folder that name
# such a folder. Running the whole suite instead made every fixture edit pay for unrelated failures (on windows-latest,
# 192 failures in other areas and a stall).
fixture_suites() {
    local file parent suites
    while IFS= read -r file; do
        # Readers that are not beside their fixture, listed by hand.
        case "$file" in
            src/utils/genesis-tools/service/__fixtures__/wire.json)
                # scripts/gen-genesis-tools-rpc-swift.ts reads wire.json (WIRE_PATH); this suite checks it.
                echo src/utils/genesis-tools/areas/person/request.test.ts
                continue
                ;;
            src/*/commands/registrars/__fixtures__/cli-contracts.json)
                # One suite checks the command line of every tool, and it imports these files.
                echo scripts/ci/registrar-tables.test.ts
                continue
                ;;
            src/macos/GenesisKit/Sources/GenesisKitFixtures/*)
                # The TypeScript suites read these across the tree, by path or through src/macos/lib/kit-fixtures.ts.
                suites=$(git grep -lE 'GenesisKitFixtures|kit-fixtures' -- '*.test.ts' '*.test.tsx') || return 1
                echo "$suites"
                continue
                ;;
        esac
        if [[ "$file" =~ (^|/)__snapshots__/([^/]+)\.snap$ ]]; then
            parent=${file%__snapshots__/*}
            suites="${parent}${BASH_REMATCH[2]}"
            [[ -f "$suites" ]] || return 1
            echo "$suites"
            continue
        fi
        [[ "$file" =~ (^|/)(__fixtures__|fixtures|__snapshots__)/ ]] || continue
        parent=$(sed -E 's#(^|/)(__fixtures__|fixtures|__snapshots__)/.*##' <<< "$file")
        [[ -n "$parent" ]] || return 1
        suites=$(git grep -lE '__fixtures__|fixtures' -- "$parent/*.test.ts" "$parent/*.test.tsx") || return 1
        echo "$suites"
    done <<< "$changed"
}
if grep -Eq '(^|/)(__fixtures__|fixtures|__snapshots__|GenesisKitFixtures)/' <<< "$changed"; then
    suites=$(fixture_suites) || full "test fixtures changed and no test beside them reads a fixture folder"
    while IFS= read -r suite; do
        [[ -n "$suite" && " ${extra[*]-} " != *" $suite "* ]] && extra+=("$suite")
    done <<< "$suites"
fi

status=0
ignore=()
file_readers() {
    # Once is enough: the first part runs them for all.
    [[ "${TEST_SHARD:-1/1}" == 1/* ]] || return 0
    # A missing completion marker in either run must still reach the workflow's hang guard.
    local log
    log=$(mktemp)
    bun scripts/test.ts --parallel "$@" 2>&1 | tee "$log" |
        awk '{ sub(/^\[test\] suite complete/, "[ci] file-reader tests complete"); print; fflush() }' || status=$?
    grep -q '^\[test\] suite complete' "$log" || exit 1
}
if grep -Eq '^\.githooks/pre-push$|^\.claude/skills/babysit/scripts/(integrate|scripts.test)\.ts$' <<< "$changed"; then
    file_readers --test-name-pattern 'integrate.s gates|integration uses the same dashboard lint|one round as one transaction' \
        ./.claude/skills/babysit/scripts/scripts.test.ts
fi
if (( ${#extra[@]} )); then
    file_readers "${extra[@]}"
    for file in "${extra[@]}"; do ignore+=("--path-ignore-patterns=$file"); done
fi
echo "[ci] testing imports affected since $base"
bun run test "--changed=$base" --pass-with-no-tests ${shard[@]+"${shard[@]}"} "${ignore[@]}" || exit $?
exit "$status"
