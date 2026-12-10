#!/usr/bin/env bun
/**
 * The needles of `placeholder-check.sh` as few PCRE patterns, because `git grep` matches every line against every
 * pattern in turn. Every needle that is one `\Q…\E` literal (799 of 813 on 2026-12-09) goes into one alternation
 * folded into a prefix tree, and the scan of the tracked tree fell from 16.6 s to 2.7 s of CPU (median of 5 fresh
 * runs, load 20, `bun scripts/benchmarks/placeholder-check/scan.ts`). A flat alternation of the same literals cost
 * 31.8 s: PCRE tries every branch at every position, and the tree tries about 30 first letters. Every other needle
 * stays its own pattern, unchanged.
 *
 * The tree keeps each literal's own characters, so it matches exactly the lines the literals match: ASCII letters are
 * merged in lower case (PCRE folds ASCII under the caseless flag the scan always sets), anything else stays as written,
 * and a literal that another one starts with ends its branch (a line that holds the longer one holds the shorter).
 *
 * stdin: the patterns, NUL-separated. stdout: `<needles read> <patterns written>`, then the patterns, each ended by a
 * NUL. The caller checks both counts and keeps one pattern per needle when they do not add up. Nothing is written to
 * disk: the needles never leave the pipe.
 */

/** Above this many bytes a tree is split in two, so a compiled pattern stays far below PCRE2's 64 KB code limit. */
export const MAX_TREE_BYTES = 24_000;

const QUOTED = /^\\Q([\s\S]*?)(?:\\E)?$/;
const END = "";

/** The text of a needle that is one `\Q…\E` literal, or undefined for any other needle (and for an empty literal). */
export function quotedLiteral(pattern: string): string | undefined {
    const body = QUOTED.exec(pattern)?.[1];
    return body !== undefined && body.length > 0 && !body.includes("\\E") ? body : undefined;
}

/** One character as a PCRE literal: an ASCII letter or digit and any non-ASCII character as is, the rest escaped. */
function literalChar(char: string): string {
    return /^[A-Za-z0-9]$/.test(char) || (char.codePointAt(0) ?? 0) > 127 ? char : `\\${char}`;
}

interface TreeNode extends Map<string, TreeNode> {}

/** One PCRE alternation that matches a line exactly when one of `literals` does, under the caseless flag. */
export function literalTree(literals: readonly string[]): string {
    const root: TreeNode = new Map();

    for (const literal of literals) {
        let node = root;

        for (const char of Array.from(literal.replace(/[A-Z]/g, (letter) => letter.toLowerCase()))) {
            let next = node.get(char);

            if (!next) {
                next = new Map();
                node.set(char, next);
            }

            node = next;
        }

        node.set(END, new Map());
    }

    const emit = (node: TreeNode): string => {
        if (node.has(END)) {
            return "";
        }

        const branches = [...node].map(([char, child]) => literalChar(char) + emit(child));
        return branches.length === 1 ? (branches[0] ?? "") : `(?:${branches.join("|")})`;
    };

    return emit(root);
}

/** The patterns to scan: the literal needles as prefix trees of at most `maxBytes` each, then every other needle. */
export function scanPatterns(needles: readonly string[], maxBytes = MAX_TREE_BYTES): string[] {
    const literals: string[] = [];
    const others: string[] = [];

    for (const needle of needles) {
        const literal = quotedLiteral(needle);

        if (literal === undefined) {
            others.push(needle);
        } else {
            literals.push(literal);
        }
    }

    const trees = (group: string[]): string[] => {
        const tree = literalTree(group);

        if (group.length < 2 || Buffer.byteLength(tree) <= maxBytes) {
            return [tree];
        }

        const half = Math.ceil(group.length / 2);
        return [...trees(group.slice(0, half)), ...trees(group.slice(half))];
    };

    const sorted = [...literals].sort();
    return [...(sorted.length > 0 ? trees(sorted) : []), ...others];
}

if (import.meta.main) {
    const needles = (await Bun.stdin.text()).split("\0").filter((needle) => needle.length > 0);
    const patterns = scanPatterns(needles);
    process.stdout.write(`${needles.length} ${patterns.length}\0${patterns.map((pattern) => `${pattern}\0`).join("")}`);
}
