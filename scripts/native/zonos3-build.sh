#!/bin/sh
# Builds the programs of ZONOS3-Mini from one pinned commit into the folder of the model.
#
#   sh scripts/native/zonos3-build.sh [--check] [model-folder]
#
# The folder defaults to <GENESIS_TOOLS_HOME or ~>/.genesis-tools/ai/local-models/zonos3-mini. --check only says whether
# the tools are there and where it would build. It needs git, cmake and Rust (1.89 worked). The build takes about
# 9 minutes with 2 jobs and up to 5.3 GB of memory. It downloads the sources from GitHub and no model.
set -eu

REPOSITORY=https://github.com/Zyphra/ZONOS3-Mini.git
COMMIT=9d9dfaae33f8b8303f22966e7b047fb976f261b2
TARGETS="zonos3-server spk-encoder-cli zac-encoder-cli"

check=0
if [ "${1:-}" = "--check" ]; then
    check=1
    shift
fi

if [ -n "${1:-}" ]; then
    model=$1
else
    # GENESIS_TOOLS_HOME replaces the home folder, as it does for every tool.
    model=${GENESIS_TOOLS_HOME:-$HOME}/.genesis-tools/ai/local-models/zonos3-mini
fi

PATH=$HOME/.cargo/bin:$PATH
export PATH

missing=""
for tool in git cmake cargo; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
if [ -n "$missing" ]; then
    echo "Missing:$missing. Install them, then run this again." >&2
    exit 1
fi

# As the try built it: low priority, because the Mac is in use.
low="nice -n 10"
if [ -x /usr/sbin/taskpolicy ]; then
    low="/usr/sbin/taskpolicy -c utility $low"
fi

echo "source:  $REPOSITORY at $COMMIT"
echo "build:   $model/build"
echo "program: $model/bin"
if [ "$check" = 1 ]; then
    echo "The tools are there. Nothing was built."
    exit 0
fi

source=$model/build/source
mkdir -p "$source" "$model/bin" "$model/licenses"
if [ ! -d "$source/.git" ]; then
    git init -q "$source"
    git -C "$source" remote add origin "$REPOSITORY"
fi
git -C "$source" fetch -q --depth 1 origin "$COMMIT"
git -C "$source" checkout -q --detach "$COMMIT"
git -C "$source" submodule update --init --depth 1 servers/ggml/ggml third_party/zyphra-textnorm

CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}
export CARGO_BUILD_JOBS
$low cmake -S "$source/servers/ggml" -B "$model/build/out" \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DGGML_METAL_EMBED_LIBRARY=ON
# shellcheck disable=SC2086
$low cmake --build "$model/build/out" -j 2 --target $TARGETS

for program in $TARGETS; do
    built=$(find "$model/build/out" -type f -name "$program" -perm -u+x | head -n 1)
    if [ -z "$built" ]; then
        echo "The build made no $program." >&2
        exit 1
    fi
    cp -f "$built" "$model/bin/$program"
done
cp -f "$source/LICENSE" "$model/licenses/ZONOS3-LICENSE"

echo "Built: $TARGETS"
echo "The folder $model/build can be deleted now."
