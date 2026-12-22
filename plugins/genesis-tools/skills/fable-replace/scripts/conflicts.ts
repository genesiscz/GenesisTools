/**
 * Merge conflicts of a repository, listed and resolved block by block. The unmerged paths and both sides come from the
 * three git stages; the working file only says which blocks are still open and where they sit, so a block that somebody
 * answered or edited by hand is never overwritten. resolveConflicts only plans FileEdits: the engine writes them, with
 * its backup and undo, and nothing here runs `git add`.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { dominantEol, FableReplaceError } from "./internal";
import { blockEnd } from "./move-blocks";
import { maskNonCode } from "./move-imports-ts";
import { looksGenerated, simpleDiff } from "./sweep-many-files";
import type { FileEdit } from "./types";

export interface Conflict {
    id: string;
    file: string;
    /** 1-based line of the opening marker in the working file. */
    line: number;
    kind: "both-insert" | "edit-edit" | "delete-edit" | "file";
    /** The side's lines, or its diff against the base when there is one. */
    ours: string;
    theirs: string;
    /** Empty when both sides added; null when the diffs already show it, or when it is unknown. */
    base: string | null;
    inside?: string;
}

export interface ConflictList {
    operation: "merge" | "rebase" | "cherry-pick" | "revert" | "stash" | null;
    ours: string;
    theirs: string;
    conflicts: Conflict[];
    files: { file: string; reason: string }[];
}

export type ConflictChoice = "ours" | "theirs" | "ours-then-theirs" | "theirs-then-ours" | { text: string };

/** Closing lines that a choice wrote once more, because both sides share the ones under the block. */
interface JoinedLines {
    id: string;
    lines: string[];
}

interface LostLines {
    id: string;
    side: "ours" | "theirs";
    lines: string[];
}

/** A block of a stage merge: the lines of each side. A null base is unknown. */
interface StageBlock {
    ours: string[];
    base: string[] | null;
    theirs: string[];
}

/** An open block of the working file; line numbers are 0-based, the side lines keep their own endings. */
interface Region {
    start: number;
    end: number;
    ours: string[];
    theirs: string[];
    base: string[] | null;
}

interface OpenBlock {
    conflict: Conflict;
    region: Region;
    abs: string;
}

interface OpenFile {
    abs: string;
    file: string;
    content: string;
    oursStage: string;
    theirsStage: string;
}

interface Scan {
    list: ConflictList;
    blocks: OpenBlock[];
    files: Map<string, OpenFile>;
}

interface Stage {
    mode: string;
    sha: string;
}

const GIT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 256 * 1024 * 1024;
/** Larger than any marker a file holds as its own text, so the blocks of the stage merge parse without doubt. */
const STAGE_MARKER_SIZE = 37;
const DEFAULT_MARKER_SIZE = 7;
const SHOWN_LINES = 60;
/** More closing lines than this under a block are not the end of what the block holds. */
const MAX_SHARED_END = 4;
const BOM = "\uFEFF";

const LOCKFILES = new Set([
    "Cargo.lock",
    "Gemfile.lock",
    "Package.resolved",
    "Pipfile.lock",
    "Podfile.lock",
    "bun.lock",
    "bun.lockb",
    "composer.lock",
    "go.sum",
    "npm-shrinkwrap.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "poetry.lock",
    "uv.lock",
    "yarn.lock",
]);

const SCRIPT_FILE = /\.([cm]?[jt]sx?|swift|php)$/;
const ANY_DECLARATION =
    /^\s*(?:(?:export|default|declare|abstract|public|private|protected|internal|fileprivate|open|final|override|async|static|readonly)\s+)*(function|class|interface|type|enum|struct|extension|protocol|func|const|let|var)\s+([\p{L}\p{N}_$]+)/u;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A line without its ending and without a byte order mark, which is what two copies of one line share. */
const bare = (line: string): string => line.replace(/\r?\n$/, "").replace(/^\uFEFF/, "");

const splitLines = (content: string): string[] => (content === "" ? [] : content.split(/(?<=\n)/));

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const unknownState = (why: string): FableReplaceError =>
    new FableReplaceError(`cannot tell what conflicts there are: ${why}`, 2);

const git = (cwd: string, args: string[]): { status: number; stdout: Buffer; stderr: string } => {
    const done = spawnSync("git", args, {
        cwd,
        env: process.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
    });
    if (done.error !== undefined || done.status === null) {
        throw unknownState(`git ${args[0]} did not finish (${done.error?.message ?? done.signal})`);
    }

    return { status: done.status, stdout: done.stdout, stderr: done.stderr.toString("utf8").trim() };
};

const gitText = (cwd: string, args: string[]): string | null => {
    const done = git(cwd, args);
    return done.status === 0 ? done.stdout.toString("utf8").trim() : null;
};

const gitOutput = (cwd: string, args: string[]): Buffer => {
    const done = git(cwd, args);
    if (done.status !== 0) {
        throw unknownState(`git ${args.join(" ")} failed: ${done.stderr}`);
    }

    return done.stdout;
};

const isText = (bytes: Buffer): boolean =>
    !bytes.includes(0) && Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);

/** The unmerged paths, root relative, with their stages 1 (base), 2 (ours) and 3 (theirs). */
const unmergedStages = (root: string): Map<string, Map<number, Stage>> => {
    const found = new Map<string, Map<number, Stage>>();
    for (const record of gitOutput(root, ["ls-files", "-u", "-z"]).toString("utf8").split("\0")) {
        const tab = record.indexOf("\t");
        if (tab === -1) {
            continue;
        }

        const [mode, sha, stage] = record.slice(0, tab).split(" ");
        const rel = record.slice(tab + 1);
        const stages = found.get(rel) ?? new Map<number, Stage>();
        stages.set(Number(stage), { mode, sha });
        found.set(rel, stages);
    }

    return found;
};

const markerSize = (root: string, rel: string): number => {
    const value = gitOutput(root, ["check-attr", "-z", "conflict-marker-size", "--", rel])
        .toString("utf8")
        .split("\0")[2];
    const size = Number(value);
    return Number.isInteger(size) && size > 0 ? size : DEFAULT_MARKER_SIZE;
};

const isMarker = ({ line, char, size }: { line: string; char: string; size: number }): boolean => {
    const text = bare(line);
    return text.startsWith(char.repeat(size)) && (text.length === size || text[size] === " ");
};

/** The blocks of the three stages in file order, or an empty list when this git cannot merge them. */
const stageBlocks = ({
    root,
    ours,
    base,
    theirs,
}: {
    root: string;
    ours: Stage;
    base: Stage;
    theirs: Stage;
}): StageBlock[] => {
    const args = ["merge-file", "-p", "--diff3", "--object-id", `--marker-size=${STAGE_MARKER_SIZE}`];
    const ids = [ours.sha, base.sha, theirs.sha];
    let done = git(root, [...args, "--diff-algorithm=histogram", ...ids]);
    if (done.status > 127) {
        done = git(root, [...args, ...ids]);
    }

    if (done.status > 127) {
        return [];
    }

    const blocks: StageBlock[] = [];
    let open: { ours: string[]; base: string[]; theirs: string[] } | null = null;
    let part: "ours" | "base" | "theirs" = "ours";
    for (const line of splitLines(done.stdout.toString("utf8"))) {
        if (isMarker({ line, char: "<", size: STAGE_MARKER_SIZE })) {
            open = { ours: [], base: [], theirs: [] };
            part = "ours";
        } else if (open === null) {
        } else if (isMarker({ line, char: "|", size: STAGE_MARKER_SIZE })) {
            part = "base";
        } else if (isMarker({ line, char: "=", size: STAGE_MARKER_SIZE })) {
            part = "theirs";
        } else if (isMarker({ line, char: ">", size: STAGE_MARKER_SIZE })) {
            blocks.push(open);
            open = null;
        } else {
            open[part].push(bare(line));
        }
    }

    return blocks;
};

const sameLines = (a: string[], b: string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);

/** Every index where \`needle\` sits in \`hay\` as one run of lines. */
const runsOf = (hay: string[], needle: string[]): number[] => {
    const at: number[] = [];
    for (let i = 0; i + needle.length <= hay.length; i++) {
        if (needle.every((line, j) => hay[i + j] === line)) {
            at.push(i);
        }
    }

    return at;
};

/**
 * Whether the working lines around the block agree with where `part` sits in `side`. A line removed from the edge of a
 * side leaves it a run of the stage, but then the line next to the marker is not the one the stage has there.
 * `before` and `after` are null at the file's edge and undefined beside another block.
 */
const fitsAt = ({
    side,
    part,
    before,
    after,
}: {
    side: string[];
    part: string[];
    before: string | null | undefined;
    after: string | null | undefined;
}): number =>
    runsOf(side, part).find((i) => {
        const end = i + part.length;
        const leftOk = i === 0 || before === undefined || before === side[i - 1];
        const rightOk = end === side.length || after === undefined || after === side[end];
        return leftOk && rightOk && (before !== null || i === 0) && (after !== null || end === side.length);
    }) ?? -1;

/** The base of a working block: its stage block's base without the lines the marker style trimmed from both sides. */
const trimmedBase = ({ block, ours, at }: { block: StageBlock; ours: string[]; at: number }): string[] | null => {
    if (block.base === null) {
        return null;
    }

    const head = block.ours.slice(0, at);
    const tail = block.ours.slice(at + ours.length);
    let base = block.base;
    if (head.length > 0 && sameLines(base.slice(0, head.length), head)) {
        base = base.slice(head.length);
    }

    if (tail.length > 0 && base.length >= tail.length && sameLines(base.slice(-tail.length), tail)) {
        base = base.slice(0, -tail.length);
    }

    return base;
};

interface Sides {
    /** The stage lines of each side, bare. */
    ours: string[];
    base: string[];
    theirs: string[];
    blocks: StageBlock[];
    /** No stage 1: both sides added the file. */
    added: boolean;
}

interface Held {
    base: string[] | null;
    /** The stage block's whole base, untrimmed, when one stage block holds the working block. */
    whole?: string[] | null;
}

interface Candidate {
    sides: Sides;
    region: Region;
    before: string | null | undefined;
    after: string | null | undefined;
}

/** Where the two sides of this candidate block sit in the stages, undefined when they do not. */
const heldSides = ({ sides, region, before, after }: Candidate): Held | undefined => {
    const ours = region.ours.map(bare);
    const theirs = region.theirs.map(bare);
    const holding = sides.blocks.filter((b) => runsOf(b.ours, ours).length > 0 && runsOf(b.theirs, theirs).length > 0);
    for (const block of holding) {
        const at = fitsAt({ side: block.ours, part: ours, before, after });
        if (at !== -1 && fitsAt({ side: block.theirs, part: theirs, before, after }) !== -1) {
            return { base: trimmedBase({ block, ours, at }), whole: block.base };
        }
    }

    // No single stage block holds both (git joined or split blocks another way). A side that sits in one block alone
    // was copied from another place, and both sides must stand between these neighbours in their own stage.
    const fromOneBlock =
        (ours.length > 0 && sides.blocks.some((b) => runsOf(b.ours, ours).length > 0)) ||
        (theirs.length > 0 && sides.blocks.some((b) => runsOf(b.theirs, theirs).length > 0));
    if (holding.length > 0 || fromOneBlock) {
        return undefined;
    }

    const stand =
        fitsAt({ side: sides.ours, part: ours, before, after }) !== -1 &&
        fitsAt({ side: sides.theirs, part: theirs, before, after }) !== -1;
    return stand ? { base: sides.added ? [] : null } : undefined;
};

/** The base of this candidate block when the stages hold it, undefined when they do not (it was edited by hand). */
const matchStages = (candidate: Candidate): Held | undefined => {
    const held = heldSides(candidate);
    const { sides, region, before, after } = candidate;
    const written = region.base;
    if (held === undefined || written === null) {
        return held;
    }

    // A base that the file shows (diff3) is part of the block: an edit of it alone is a hand edit too.
    const genuine =
        [held.base, held.whole].some((base) => base !== undefined && base !== null && sameLines(written, base)) ||
        fitsAt({ side: sides.base, part: written, before, after }) !== -1;
    return genuine ? held : undefined;
};

interface Parsed {
    regions: Region[];
    /** 1-based lines of opening markers that git wrote and that no block matches. */
    edited: number[];
    unclosed: number[];
}

/** The open blocks of the working file. A file's own marker-like text is told apart by the stages holding it. */
const parseWorking = ({ lines, size, sides }: { lines: string[]; size: number; sides: Sides }): Parsed => {
    const text = lines.map(bare);
    const ends: number[] = [];
    const mids: number[] = [];
    const bases: number[] = [];
    lines.forEach((line, i) => {
        if (isMarker({ line, char: ">", size })) {
            ends.push(i);
        } else if (text[i] === "=".repeat(size)) {
            mids.push(i);
        } else if (isMarker({ line, char: "|", size })) {
            bases.push(i);
        }
    });

    const inStage = (from: number, to: number): boolean => {
        const part = text.slice(from, to + 1);
        return runsOf(sides.ours, part).length > 0 || runsOf(sides.theirs, part).length > 0;
    };
    const regions: Region[] = [];
    const unmatched: number[] = [];
    const around = (start: number, end: number): [string | null | undefined, string | null | undefined] => {
        const previous = regions.at(-1);
        const before = start === 0 ? null : previous?.end === start - 1 ? undefined : text[start - 1];
        const next = lines[end + 1];
        const after = next === undefined ? null : isMarker({ line: next, char: "<", size }) ? undefined : text[end + 1];
        return [before, after];
    };
    const blockAt = (start: number): Region | null => {
        for (const end of ends.filter((e) => e > start)) {
            if (inStage(start, end)) {
                continue;
            }

            for (const mid of mids.filter((m) => m > start && m < end)) {
                const splits: (number | null)[] = [...bases.filter((b) => b > start && b < mid), null];
                for (const split of splits) {
                    const region: Region = {
                        start,
                        end,
                        ours: lines.slice(start + 1, split ?? mid),
                        theirs: lines.slice(mid + 1, end),
                        base: split === null ? null : lines.slice(split + 1, mid).map(bare),
                    };
                    const [before, after] = around(start, end);
                    const matched = matchStages({ sides, region, before, after });
                    if (matched !== undefined) {
                        return { ...region, base: region.base ?? matched.base };
                    }
                }
            }
        }

        return null;
    };

    for (let i = 0; i < lines.length; i++) {
        if (!isMarker({ line: lines[i], char: "<", size })) {
            continue;
        }

        const region = blockAt(i);
        if (region === null) {
            unmatched.push(i);
            continue;
        }

        regions.push(region);
        i = region.end;
    }

    // A marker line that the stages hold as often as the file does is the file's own text.
    const edited: number[] = [];
    const unclosed: number[] = [];
    const seen = new Map<string, number>();
    for (const at of unmatched) {
        const count = (seen.get(text[at]) ?? 0) + 1;
        seen.set(text[at], count);
        const own = Math.max(...[sides.ours, sides.theirs].map((s) => s.filter((l) => l === text[at]).length));
        if (count > own) {
            (ends.some((e) => e > at) ? edited : unclosed).push(at + 1);
        }
    }

    return { regions, edited, unclosed };
};

const cutMiddle = (lines: string[]): string => {
    if (lines.length <= SHOWN_LINES) {
        return lines.join("\n");
    }

    const half = SHOWN_LINES / 2;
    const cut = `… ${lines.length - SHOWN_LINES} lines cut …`;
    return [...lines.slice(0, half), cut, ...lines.slice(-half)].join("\n");
};

const shownSide = ({ base, side, uncut }: { base: string[] | null; side: string[]; uncut: boolean }): string => {
    const shown = (lines: string[]): string => (uncut ? lines.join("\n") : cutMiddle(lines));
    if (base === null || base.length === 0) {
        return shown(side);
    }

    const diff = simpleDiff({
        before: base.join("\n"),
        after: side.join("\n"),
        maxLines: Number.MAX_SAFE_INTEGER,
    });
    return shown(diff.split("\n"));
};

const kindOf = ({
    base,
    ours,
    theirs,
}: {
    base: string[] | null;
    ours: string[];
    theirs: string[];
}): Conflict["kind"] => {
    if (base !== null && base.length === 0) {
        return "both-insert";
    }

    return ours.length === 0 || theirs.length === 0 ? "delete-edit" : "edit-edit";
};

/** The declaration around a block, read from the file as it would be with every block taken as ours. */
const enclosingNames = (lines: string[], regions: Region[]): (string | undefined)[] => {
    const view: string[] = [];
    const starts: number[] = [];
    let from = 0;
    for (const region of regions) {
        view.push(...lines.slice(from, region.start));
        starts.push(view.length);
        view.push(...region.ours);
        from = region.end + 1;
    }

    view.push(...lines.slice(from));
    const text = view.map(bare);
    return starts.map((start) => {
        for (let i = start - 1; i >= 0; i--) {
            const found = text[i].match(ANY_DECLARATION);
            if (found !== null && (blockEnd(text, i)?.line ?? -1) >= start) {
                return `${found[1]} ${found[2]}`;
            }
        }

        return undefined;
    });
};

const deletedReason = (stages: Map<number, Stage>, rel: string): string => {
    const quoted = shellQuote(rel);
    const settle = `keep it with \`git add -- ${quoted}\`, or delete it with \`git rm -- ${quoted}\``;
    if (stages.has(3) && stages.has(1)) {
        return `deleted by ours, changed by theirs: ${settle}`;
    }

    if (stages.has(2) && stages.has(1)) {
        return `changed by ours, deleted by theirs: ${settle}`;
    }

    if (stages.has(1)) {
        return `deleted or renamed on both sides: ${settle}`;
    }

    return `only one side has this path (usually a rename on both sides): ${settle}`;
};

/** Why a file with both sides cannot be merged block by block, or null. */
const wholeFileReason = ({
    abs,
    rel,
    stages,
    blobs,
}: {
    abs: string;
    rel: string;
    stages: Map<number, Stage>;
    blobs: Map<number, Buffer>;
}): string | null => {
    const quoted = shellQuote(rel);
    const takeOne = `take one side with \`git checkout --ours -- ${quoted}\` or \`--theirs\`, then \`git add\` it`;
    const modes = [1, 2, 3].map((n) => stages.get(n)?.mode);
    if (modes.includes("160000")) {
        return "submodule: choose the commit by hand, then `git add` the path";
    }

    if (modes.includes("120000")) {
        return `symbolic link (or a link on one side): ${takeOne}`;
    }

    if (modes[1] !== modes[2] && modes[1] !== modes[0] && modes[2] !== modes[0]) {
        return `the two sides set different file modes: ${takeOne}, and set the mode with \`git update-index --chmod\``;
    }

    if (LOCKFILES.has(path.basename(rel))) {
        return `lockfile: never merge it as text; ${takeOne} and rebuild it with the package manager`;
    }

    if ([...blobs.values()].some((blob) => !isText(blob))) {
        return `binary or not UTF-8: ${takeOne}`;
    }

    const generated = looksGenerated(abs);
    return generated === null
        ? null
        : `generated file (${generated}): ${takeOne} or run its generator; never merge it by hand`;
};

const noMarkerReason = ({ bytes, blobs, rel }: { bytes: Buffer; blobs: Map<number, Buffer>; rel: string }): string => {
    const add = `\`git add -- ${shellQuote(rel)}\` when the content is right`;
    const holds = [2, 3].find((stage) => blobs.get(stage)?.equals(bytes));
    if (holds !== undefined) {
        const [kept, other] = holds === 2 ? ["ours", "theirs"] : ["theirs", "ours"];
        return (
            "no conflict markers: the file holds exactly " +
            kept +
            ", so nothing of " +
            other +
            " is in it; " +
            "compare both sides first, then " +
            add
        );
    }

    return `no conflict markers left, but git still lists the file as unmerged; check it, then ${add}`;
};

const describeCommit = (root: string, ref: string): string =>
    gitText(root, ["log", "-1", "--format=%h %s", ref, "--"]) ?? "an unknown commit";

const operationOf = (root: string, stash: boolean): Pick<ConflictList, "operation" | "ours" | "theirs"> => {
    const gitPath = (name: string): string =>
        path.resolve(root, gitText(root, ["rev-parse", "--git-path", name]) ?? name);
    const read = (name: string): string | null => {
        const file = gitPath(name);
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
    };
    const branch = gitText(root, ["symbolic-ref", "--short", "-q", "HEAD"]) ?? describeCommit(root, "HEAD");
    const current = `ours is the current branch (${branch})`;
    const rebasing =
        fs.existsSync(gitPath("rebase-merge")) ||
        (fs.existsSync(gitPath("rebase-apply")) && !fs.existsSync(gitPath("rebase-apply/applying")));
    if (rebasing) {
        const onto = read("rebase-merge/onto") ?? read("rebase-apply/onto");
        const commit = read("REBASE_HEAD") ?? read("rebase-merge/stopped-sha") ?? read("rebase-apply/original-commit");
        return {
            operation: "rebase",
            ours: `ours is the branch you rebase onto (${describeCommit(root, onto ?? "HEAD")})`,
            theirs: `theirs is your commit that is replayed (${describeCommit(root, commit ?? "REBASE_HEAD")})`,
        };
    }

    const mergeHead = read("MERGE_HEAD");
    if (mergeHead !== null) {
        const title = read("MERGE_MSG")?.split("\n")[0] ?? "";
        const commit = describeCommit(root, mergeHead.split("\n")[0]);
        return {
            operation: "merge",
            ours: current,
            theirs: `theirs is what you merge in (${commit}; ${title})`,
        };
    }

    if (read("CHERRY_PICK_HEAD") !== null) {
        const commit = describeCommit(root, "CHERRY_PICK_HEAD");
        return { operation: "cherry-pick", ours: current, theirs: `theirs is the picked commit (${commit})` };
    }

    if (read("REVERT_HEAD") !== null) {
        const commit = describeCommit(root, "REVERT_HEAD");
        return { operation: "revert", ours: current, theirs: `theirs is the undo of commit ${commit}` };
    }

    if (stash) {
        return {
            operation: "stash",
            ours: `ours is the files as they were before the stash was applied (${branch})`,
            theirs: "theirs is the stashed changes",
        };
    }

    return { operation: null, ours: "ours is the current side", theirs: "theirs is the incoming side" };
};

const scan = ({ cwd, uncut = false }: { cwd: string; uncut?: boolean }): Scan => {
    if (!fs.existsSync(cwd)) {
        throw unknownState(`there is no folder ${cwd}`);
    }

    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    if (top.status !== 0) {
        throw unknownState(`${cwd} is not a git repository with a working tree (${top.stderr})`);
    }

    const root = top.stdout.toString("utf8").replace(/\r?\n$/, "");
    const here = fs.realpathSync(cwd);
    const blocks: OpenBlock[] = [];
    const files = new Map<string, OpenFile>();
    const aside: ConflictList["files"] = [];
    let stash = false;

    for (const [rel, stages] of unmergedStages(root)) {
        const abs = path.join(root, rel);
        const file = path.relative(here, abs);
        const skip = (reason: string): void => {
            aside.push({ file, reason });
        };
        const ours = stages.get(2);
        const theirs = stages.get(3);
        if (ours === undefined || theirs === undefined) {
            skip(deletedReason(stages, rel));
            continue;
        }

        const blobs = new Map<number, Buffer>();
        for (const [number, stage] of stages) {
            if (stage.mode !== "160000") {
                blobs.set(number, gitOutput(root, ["cat-file", "blob", stage.sha]));
            }
        }

        // lstat, because a link to a path that does not exist is still there.
        if (fs.lstatSync(abs, { throwIfNoEntry: false }) === undefined) {
            skip(`the file is missing from disk; restore it with \`git checkout --merge -- ${shellQuote(rel)}\``);
            continue;
        }

        const whole = wholeFileReason({ abs, rel, stages, blobs });
        if (whole !== null) {
            skip(whole);
            continue;
        }

        const bytes = fs.readFileSync(abs);
        if (!isText(bytes)) {
            skip("the working file is binary or not UTF-8: fix its encoding or resolve it by hand");
            continue;
        }

        const content = bytes.toString("utf8");
        const lines = splitLines(content);
        const size = markerSize(root, rel);
        const oursStage = blobs.get(2)?.toString("utf8") ?? "";
        const theirsStage = blobs.get(3)?.toString("utf8") ?? "";
        const base = stages.get(1);
        const sides: Sides = {
            ours: splitLines(oursStage).map(bare),
            theirs: splitLines(theirsStage).map(bare),
            base: splitLines(blobs.get(1)?.toString("utf8") ?? "").map(bare),
            blocks: base === undefined ? [] : stageBlocks({ root, ours, base, theirs }),
            added: base === undefined,
        };
        const parsed = parseWorking({ lines, size, sides });
        if (parsed.unclosed.length > 0) {
            skip(`unclosed conflict block at line ${parsed.unclosed.join(", ")}: resolve this file by hand`);
            continue;
        }

        if (parsed.edited.length > 0) {
            skip(
                "the block at line " +
                    parsed.edited.join(", ") +
                    " does not match the git stages (edited inside the " +
                    "markers?): it is left as it is, resolve it by hand"
            );
        }

        if (parsed.regions.length === 0) {
            if (parsed.edited.length === 0) {
                skip(noMarkerReason({ bytes, blobs, rel }));
            }

            continue;
        }

        stash ||= /^\uFEFF?<+ Updated upstream|^>+ Stashed changes/m.test(content);
        files.set(abs, { abs, file, content, oursStage, theirsStage });
        const names = SCRIPT_FILE.test(rel) ? enclosingNames(lines, parsed.regions) : [];
        const keys = parsed.regions.map((region) =>
            [
                rel,
                region.ours.map(bare).join("\n"),
                region.theirs.map(bare).join("\n"),
                region.base?.join("\n") ?? "?",
            ].join("\0")
        );
        parsed.regions.forEach((region, i) => {
            const sideOurs = region.ours.map(bare);
            const sideTheirs = region.theirs.map(bare);
            // Equal blocks differ only by their place, so the id also carries how many are still open: once one is
            // answered, the ids of the others change and a repeated answer is refused instead of hitting one of them.
            const twins = keys.filter((key) => key === keys[i]).length;
            const hash = sha256(`${keys[i]}\0${twins}`);
            const conflict: Conflict = {
                id: `c${blocks.length + 1}-${hash.slice(0, 4)}`,
                file,
                line: region.start + 1,
                kind: kindOf({ base: region.base, ours: sideOurs, theirs: sideTheirs }),
                ours: shownSide({ base: region.base, side: sideOurs, uncut }),
                theirs: shownSide({ base: region.base, side: sideTheirs, uncut }),
                base: region.base?.length === 0 ? "" : null,
            };
            if (names[i] !== undefined) {
                conflict.inside = names[i];
            }

            blocks.push({ conflict, region, abs });
        });
    }

    const list: ConflictList = {
        ...operationOf(root, stash),
        conflicts: blocks.map((block) => block.conflict),
        files: aside,
    };
    return { list, blocks, files };
};

/** Every open conflict, a long side cut in its middle; with `only`, just those ids and both sides uncut. */
export const listConflicts = ({ cwd, only }: { cwd: string; only?: string[] }): ConflictList => {
    const { list } = scan({ cwd, uncut: only !== undefined });
    if (only === undefined) {
        return list;
    }

    const missing = only.filter((id) => !list.conflicts.some((conflict) => conflict.id === id));
    if (missing.length > 0) {
        const open = list.conflicts.map((conflict) => conflict.id).join(", ");
        throw new FableReplaceError(`no open conflict ${missing.join(", ")}; open: ${open || "none"}`, 2);
    }

    return { ...list, conflicts: list.conflicts.filter((conflict) => only.includes(conflict.id)) };
};

const CHOICES: readonly string[] = ["ours", "theirs", "ours-then-theirs", "theirs-then-ours"];

const isChoice = (value: unknown): value is ConflictChoice =>
    (typeof value === "string" && CHOICES.includes(value)) ||
    (typeof value === "object" && value !== null && "text" in value && typeof value.text === "string");

/** How many brackets the lines leave open; null when they close one that they did not open. */
const openBrackets = (lines: string[]): number | null => {
    let depth = 0;
    for (const char of maskNonCode(lines.map(bare).join("\n"))) {
        if ("([{".includes(char)) {
            depth++;
        } else if (")]}".includes(char)) {
            depth--;
        }

        if (depth < 0) {
            return null;
        }
    }

    return depth;
};

/**
 * What stands between the two sides when one goes above the other. When both add a function that ends in the same
 * lines (`});`), git leaves those lines under the block, once: the side above needs them too.
 */
const sharedEnd = (region: Region, lines: string[]): string[] => {
    const open = openBrackets(region.ours);
    if (region.base?.length !== 0 || open === null || open === 0 || open !== openBrackets(region.theirs)) {
        return [];
    }

    const below = lines.slice(region.end + 1, region.end + 1 + MAX_SHARED_END);
    const last = below.findIndex((_, i) => openBrackets([...region.ours, ...below.slice(0, i + 1)]) === 0);
    const shared = below.slice(0, last + 1);
    if (last === -1 || !shared.every((line) => /^\s*[)\]}]+[;,]?\s*$/.test(line))) {
        return [];
    }

    const above = region.start > 0 ? lines[region.start - 1] : undefined;
    return above !== undefined && bare(above).trim() === "" ? [...shared, above] : shared;
};

/** A side or an answer without the byte order mark in front of its first line. One inside a line is content. */
const unmarked = (lines: string[]): string[] =>
    lines.map((line, i) => (i === 0 && line.startsWith(BOM) ? line.slice(BOM.length) : line));

/** The lines a choice puts in place of the block. */
const answerLines = ({
    region,
    choice,
    eol,
    between,
}: {
    region: Region;
    choice: ConflictChoice;
    eol: string;
    between: string[];
}): string[] => {
    if (choice === "ours") {
        return region.ours;
    }

    if (choice === "theirs") {
        return region.theirs;
    }

    if (choice === "ours-then-theirs") {
        return [...region.ours, ...between, ...region.theirs];
    }

    if (choice === "theirs-then-ours") {
        return [...region.theirs, ...between, ...region.ours];
    }

    const text = choice.text.replace(/\r\n/g, "\n");
    return text === "" ? [] : splitLines(text.replace(/\n?$/, "\n")).map((line) => line.replace("\n", eol));
};

/** Whether the file has to end without a newline when the block that ends it takes this choice. */
const endsOpen = (open: OpenFile, choice: ConflictChoice): boolean => {
    const oursOpen = !open.oursStage.endsWith("\n");
    const theirsOpen = !open.theirsStage.endsWith("\n");
    if (choice === "ours" || choice === "theirs-then-ours") {
        return oursOpen;
    }

    if (choice === "theirs" || choice === "ours-then-theirs") {
        return theirsOpen;
    }

    return oursOpen && theirsOpen && !choice.text.endsWith("\n");
};

/** Whether the file starts with a byte order mark when its first block takes this choice. */
const startsWithBom = (open: OpenFile, choice: ConflictChoice): boolean => {
    const ours = open.oursStage.startsWith(BOM);
    const theirs = open.theirsStage.startsWith(BOM);
    if (choice === "ours" || choice === "ours-then-theirs") {
        return ours;
    }

    if (choice === "theirs" || choice === "theirs-then-ours") {
        return theirs;
    }

    return ours || theirs;
};

const lostLines = ({ id, region, answer }: { id: string; region: Region; answer: string[] }): LostLines[] => {
    const kept = new Set(answer.map(bare));
    const sides = { ours: region.ours.map(bare), theirs: region.theirs.map(bare) };
    return (["ours", "theirs"] as const).flatMap((side) => {
        const other = new Set(sides[side === "ours" ? "theirs" : "ours"]);
        const lines = sides[side].filter((line) => !kept.has(line) && !other.has(line));
        return lines.length > 0 ? [{ id, side, lines }] : [];
    });
};

export const resolveConflicts = ({
    cwd,
    resolve,
}: {
    cwd: string;
    resolve: Record<string, ConflictChoice>;
}): { edits: FileEdit[]; lost: LostLines[]; joined: JoinedLines[]; open: string[] } => {
    const { blocks, files } = scan({ cwd });
    const openIds = blocks.map((block) => block.conflict.id);
    const listed = blocks.map((b) => `${b.conflict.id} (${b.conflict.file}:${b.conflict.line})`).join(", ");
    for (const [id, choice] of Object.entries(resolve)) {
        if (!openIds.includes(id)) {
            throw new FableReplaceError(`no open conflict ${id}; open: ${listed || "none"}`, 2);
        }

        if (!isChoice(choice)) {
            throw new FableReplaceError(
                "conflict " +
                    id +
                    ": unknown choice " +
                    String(choice) +
                    "; use " +
                    CHOICES.join(", ") +
                    " or { text }",
                2
            );
        }
    }

    const edits: FileEdit[] = [];
    const lost: LostLines[] = [];
    const joined: JoinedLines[] = [];
    for (const open of files.values()) {
        const answered = blocks.filter((b) => b.abs === open.abs && resolve[b.conflict.id] !== undefined);
        if (answered.length === 0) {
            continue;
        }

        const lines = splitLines(open.content);
        const eol = dominantEol(open.content);
        let trimEnd = false;
        let bom = false;
        // Bottom up, so the line numbers of the blocks above stay right.
        for (const { region, conflict } of [...answered].reverse()) {
            const choice = resolve[conflict.id];
            const both = choice === "ours-then-theirs" || choice === "theirs-then-ours";
            const between = both && SCRIPT_FILE.test(open.file) ? sharedEnd(region, lines) : [];
            if (between.length > 0) {
                joined.push({ id: conflict.id, lines: between.map(bare).filter((line) => line.trim() !== "") });
            }

            // The first block of a file carries each side's file mark; it is written once, in front of the whole file.
            const first = region.start === 0;
            const sides = first ? { ...region, ours: unmarked(region.ours), theirs: unmarked(region.theirs) } : region;
            let answer = answerLines({ region: sides, choice, eol, between });
            lost.push(...lostLines({ id: conflict.id, region, answer }));
            if (first) {
                bom = startsWithBom(open, choice);
                answer = unmarked(answer);
            }

            if (region.end === lines.length - 1) {
                trimEnd = endsOpen(open, choice);
            }

            lines.splice(region.start, region.end - region.start + 1, ...answer);
        }

        let content = lines.join("");
        if (trimEnd) {
            content = content.replace(/\r?\n$/, "");
        }

        if (bom && content !== "") {
            content = BOM + content;
        }

        const label = `resolve ${answered.map((b) => b.conflict.id).join(", ")}`;
        edits.push({
            file: open.file,
            ops: [{ kind: "rewrite", content, expectSha256: sha256(open.content), label }],
        });
    }

    lost.sort((a, b) => openIds.indexOf(a.id) - openIds.indexOf(b.id));
    joined.sort((a, b) => openIds.indexOf(a.id) - openIds.indexOf(b.id));
    return { edits, lost, joined, open: openIds.filter((id) => resolve[id] === undefined) };
};
