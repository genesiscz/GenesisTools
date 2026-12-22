/**
 * The engine behind the skills' code scanners (ux/scripts/ux-scan.ts, ux/scripts/web-scan.ts,
 * swift/scripts/swift-scan.ts): it runs a list of line checks over source files and prints the candidate lines grouped
 * by pass, then facts over the whole set. A set says which files it reads (Swift when it says nothing). A line is a
 * candidate, not a finding. It only reads files.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

export interface Check {
    pass: string;
    name: string;
    pattern: RegExp;
    hint: string;
    /** Drop a hit when this matches within `near` lines of it (the case is already handled there). */
    unless?: RegExp;
    /** Drop a hit when this says the lines after it handle the case: for a rule where the order of lines matters. */
    handled?: (lines: string[], at: number) => boolean;
    /** Keep a hit only when this also matches within `near` lines of it (the defect needs both). */
    with?: RegExp;
    near?: number;
    /** Check only files whose text matches (for example view files, or files on the main actor). */
    onlyIn?: RegExp;
    /** A broad check: print the files ranked by hit count instead of every line. */
    byFile?: boolean;
}

/** A count over every scanned line; zero is reported with what it means. */
export interface CountFact {
    name: string;
    pattern: RegExp;
    zeroMeans: string;
}

/** A per-file fact: a label when the file qualifies, otherwise undefined. */
export interface FileFact {
    name: string;
    test: (text: string, lines: string[]) => string | undefined;
}

/** Which files a scan reads, and what a comment line looks like there. */
export interface SourceKind {
    /** The word in the report's first line ("Swift", "TypeScript"). */
    name: string;
    accepts: (fileName: string) => boolean;
    /** An entry of a folder (a file or a folder) the walk leaves out. */
    skips: (entryName: string) => boolean;
    isComment: (trimmedLine: string) => boolean;
}

export const SWIFT_SOURCE: SourceKind = {
    name: "Swift",
    accepts: (fileName) => fileName.endsWith(".swift"),
    skips: (entryName) => entryName === ".build" || entryName === "Tests" || entryName.startsWith("."),
    isComment: (trimmedLine) => trimmedLine.startsWith("//"),
};

/** The web dashboards: TypeScript and TSX, without tests, generated files and declarations. */
export const WEB_SOURCE: SourceKind = {
    name: "TypeScript",
    accepts: (fileName) => /\.tsx?$/.test(fileName) && !/\.(test|gen|d)\.tsx?$/.test(fileName),
    skips: (entryName) => entryName === "node_modules" || entryName === "dist" || entryName.startsWith("."),
    isComment: (trimmedLine) =>
        trimmedLine.startsWith("//") || trimmedLine.startsWith("*") || trimmedLine.startsWith("/*"),
};

export interface ScanSet {
    title: string;
    checks: Check[];
    counts: CountFact[];
    fileFacts: FileFact[];
    /** Absent: Swift sources. */
    source?: SourceKind;
}

interface Hit {
    file: string;
    line: number;
    text: string;
}

export function swiftFiles(target: string, out: string[]): void {
    sourceFiles(target, out, SWIFT_SOURCE);
}

export function sourceFiles(target: string, out: string[], kind: SourceKind): void {
    const info = lstatSync(target);
    if (info.isFile()) {
        if (kind.accepts(basename(target))) {
            out.push(target);
        }

        return;
    }

    // Do not follow directory cycles or dangling links, or try to enumerate special files.
    if (!info.isDirectory()) {
        return;
    }

    for (const entry of readdirSync(target)) {
        if (kind.skips(entry)) {
            continue;
        }

        sourceFiles(join(target, entry), out, kind);
    }
}

export function scan(set: ScanSet, files: string[], max: number): string {
    const hits = new Map<Check, Hit[]>();
    const counts = new Map<string, number>();
    const fileFacts = new Map<string, string[]>();
    const cwd = process.cwd();
    const source = set.source ?? SWIFT_SOURCE;

    for (const file of files) {
        const text = readFileSync(file, "utf8");
        const lines = text.split("\n");
        const shown = relative(cwd, file);

        for (const check of set.checks) {
            if (check.onlyIn && !check.onlyIn.test(text)) {
                continue;
            }

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (source.isComment(line.trimStart()) || !check.pattern.test(line) || check.handled?.(lines, i)) {
                    continue;
                }

                if (check.unless || check.with) {
                    const near = check.near ?? 0;
                    const window = lines.slice(Math.max(0, i - near), i + near + 1).join("\n");
                    if (check.unless?.test(window) || (check.with && !check.with.test(window))) {
                        continue;
                    }
                }

                const list = hits.get(check) ?? [];
                list.push({ file: shown, line: i + 1, text: line.trim().slice(0, 140) });
                hits.set(check, list);
            }
        }

        for (const fact of set.counts) {
            const count = lines.filter((l) => fact.pattern.test(l)).length;
            counts.set(fact.name, (counts.get(fact.name) ?? 0) + count);
        }

        for (const fact of set.fileFacts) {
            const label = fact.test(text, lines);
            if (label !== undefined) {
                const list = fileFacts.get(fact.name) ?? [];
                list.push(label ? `${shown} (${label})` : shown);
                fileFacts.set(fact.name, list);
            }
        }
    }

    const out: string[] = [`# ${set.title}: ${files.length} ${source.name} files (candidates, not findings)`, ""];
    let pass = "";
    let empty: string[] = [];
    // A check with no hit still has to be named (the audit reports its coverage), but not with its hint.
    const nameEmpty = (): void => {
        if (empty.length > 0) {
            out.push(`- no candidates: ${empty.join(", ")}`);
            empty = [];
        }
    };

    for (const check of set.checks) {
        const list = hits.get(check) ?? [];
        if (check.pass !== pass) {
            nameEmpty();
            pass = check.pass;
            out.push(`## ${pass}`);
        }

        if (list.length === 0) {
            empty.push(check.name);
            continue;
        }

        out.push(`- ${check.name} [${list.length}]: ${check.hint}`);
        if (check.byFile) {
            const perFile = new Map<string, number[]>();
            for (const hit of list) {
                perFile.set(hit.file, [...(perFile.get(hit.file) ?? []), hit.line]);
            }

            const ranked = [...perFile].sort((a, b) => b[1].length - a[1].length);
            for (const [file, lines] of ranked.slice(0, max)) {
                out.push(
                    `  ${file} (${lines.length}): lines ${lines.slice(0, 12).join(", ")}${lines.length > 12 ? ", …" : ""}`
                );
            }

            continue;
        }

        for (const hit of list.slice(0, max)) {
            out.push(`  ${hit.file}:${hit.line}  ${hit.text}`);
        }

        if (list.length > max) {
            out.push(`  … ${list.length - max} more (raise --max)`);
        }
    }

    nameEmpty();
    out.push("", "## Facts over these files");
    for (const fact of set.counts) {
        const count = counts.get(fact.name) ?? 0;
        out.push(`- ${fact.name}: ${count}${count === 0 ? ` (0 means: ${fact.zeroMeans})` : ""}`);
    }

    for (const fact of set.fileFacts) {
        out.push(`- ${fact.name}: ${(fileFacts.get(fact.name) ?? []).join(", ") || "none"}`);
    }

    return out.join("\n");
}

/** Parses `<file or folder>... [--max <n>]`, scans, prints. */
export function runCli(set: ScanSet, argv: string[], usage: string): void {
    const maxIndex = argv.indexOf("--max");
    const max = maxIndex >= 0 ? Number(argv[maxIndex + 1]) : 60;
    const targets = maxIndex >= 0 ? argv.filter((_, i) => i !== maxIndex && i !== maxIndex + 1) : argv;
    if (targets.length === 0) {
        console.error(usage);
        process.exit(1);
    }

    const files: string[] = [];
    for (const target of targets) {
        sourceFiles(target, files, set.source ?? SWIFT_SOURCE);
    }

    console.log(scan(set, files, Number.isFinite(max) && max > 0 ? max : 60));
}
