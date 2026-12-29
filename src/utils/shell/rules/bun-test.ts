// `bun test` in a folder whose bunfig.toml is not the project's, and `bun test --version`.
//
// Bun reads `bunfig.toml` from the current folder only, never from a parent. A project that isolates its tests with
// `[test] preload` in the bunfig.toml of its root loses that isolation in every subfolder: the tests run, pass, and
// write into the real config and data of the user. `bun test` has no `--version` flag either: it ignores the flag and
// runs every test below the folder.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { commandTokenIndex, commandWord, originalSlice, splitPipeline, tokenize } from "../scan";
import { folderAfterCd } from "./folder";
import type { ShellMatch, ShellRule } from "./types";

const VERSION_FLAGS = new Set(["--version", "-v", "--revision"]);
// `[test]` up to the next table, with a `preload` key in it.
const TEST_PRELOAD = /^\s*\[test\][^\n]*\n(?:(?!\s*\[[\w.]+\]\s*$)[^\n]*\n)*?\s*preload\s*=/m;

function hasTestPreload(folder: string): boolean {
    const config = join(folder, "bunfig.toml");
    return existsSync(config) && TEST_PRELOAD.test(readFileSync(config, "utf8"));
}

// The nearest folder above `folder` whose bunfig.toml preloads something into the tests, or null.
function protectedRootAbove(folder: string): string | null {
    for (let current = dirname(folder); ; current = dirname(current)) {
        if (hasTestPreload(current)) {
            return current;
        }

        if (current === dirname(current)) {
            return null;
        }
    }
}

export const bunTestNoPreload: ShellRule = {
    id: "bun-test-no-preload",
    kind: "destructive",
    title: "bun test away from the bunfig.toml that isolates the tests, or bun test --version",
    severity: "block",
    why:
        "Bun reads bunfig.toml from the current folder only. In a subfolder `bun test` finds none, so the [test] preload " +
        "of the project root does not run, and tests that are isolated from the root write into the user's real config " +
        "and data. `bun test` knows no --version flag: it ignores it and runs every test below the folder.",
    // Relative to the repository root, which the registry test passes as the working folder.
    wrong: "cd src/utils/shell && bun test --version",
    right: "bun run test src/utils/shell",
    evidence:
        "An agent typed `bun test --version` in a subfolder. 71 test files ran without their sandbox for four minutes, " +
        "wrote fixtures into the real data folder of a tool, and left programs in temp homes whose removal crashed a " +
        "macOS system service, so that no program could start for 151 seconds. Measured with bun 1.4.2.",
    detect(scan): ShellMatch | null {
        for (const statements of scan.units) {
            // `cd` moves the folder for the statements after it in the same list.
            let folder: string | null = scan.cwd ?? process.cwd();

            for (const statement of statements) {
                for (const element of splitPipeline(statement)) {
                    const tokens = tokenize(element);
                    const cmd = commandTokenIndex(tokens, scan.command);

                    if (cmd === -1) {
                        continue;
                    }

                    const word = commandWord(tokens[cmd].text);
                    const args = tokens.slice(cmd + 1).map((token) => token.text);

                    if (word === "cd") {
                        folder = folderAfterCd(scan.command, tokens[cmd + 1], folder);
                        continue;
                    }

                    if (word !== "bun" || args[0] !== "test" || args.includes("--help") || args.includes("-h")) {
                        continue;
                    }

                    const start = tokens[cmd].start;
                    const matched = originalSlice(scan, start, element.start + element.text.length);

                    if (args.some((arg) => VERSION_FLAGS.has(arg))) {
                        const suggestion = `${scan.command.slice(0, start)}bun --version${scan.command.slice(start + matched.length)}`;
                        return { matched, index: start, suggestion };
                    }

                    // A folder that is not there is one the guard read wrong, or a `cd` that fails by itself.
                    const isUnprotected = folder !== null && existsSync(folder) && !hasTestPreload(folder);
                    const root = folder && isUnprotected ? protectedRootAbove(folder) : null;

                    if (!root || !folder) {
                        continue;
                    }

                    return {
                        matched,
                        index: start,
                        detail: `The tests of ${relative(root, folder)} run from ${root}, where bunfig.toml is.`,
                    };
                }
            }
        }

        return null;
    },
};

export const bunTestRules: readonly ShellRule[] = [bunTestNoPreload];
