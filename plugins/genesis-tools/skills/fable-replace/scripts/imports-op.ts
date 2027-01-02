/**
 * fable-replace — THE IMPORT KEY. `imports: [{ from: "./a", names: ["b"] }]` on a file entry says what the file takes
 * from which module; the place, the spelling and the order of the line are found here. A formatter sorts and breaks
 * that line after each edit, so its old text is the worst needle of a file. Nothing is searched and nothing is
 * formatted: the caller says where a name comes from.
 */

import { mergeImports, topOf } from "./checks/imports";
import { dominantEol, opDesc } from "./internal";
import { importLanguage } from "./move-imports-shared";
import { maskSwift } from "./move-imports-swift";
import type { AppliedOp, ImportRequest, ImportsOp } from "./types";

export type MergedImports = { content: string } | { problem: string };

const SWIFT_MODULE = /^((?:@\w+(?:\([^)\n]*\))?\s+)*)([A-Za-z_][\w.]*)$/;
const SWIFT_IMPORT =
    /^[ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]+)*(?:(?:public|package|internal|fileprivate|private)[ \t]+)?import[ \t]+([\w.]+)[ \t]*;?[ \t]*\r?$/;

interface SwiftImportLine {
    module: string;
    /** 0-based. */
    line: number;
}

/** The plain module imports outside of every `#if`: one inside of it holds for one platform only. */
const swiftImportLines = (masked: string): SwiftImportLine[] => {
    let depth = 0;
    return masked.split("\n").flatMap((line, index) => {
        const directive = line.trim();
        if (/^#if\b/.test(directive)) {
            depth += 1;
        } else if (/^#endif\b/.test(directive)) {
            depth -= 1;
        }

        const module = depth === 0 ? SWIFT_IMPORT.exec(line)?.[1] : undefined;
        return module === undefined ? [] : [{ module, line: index }];
    });
};

const mergeSwiftImports = (text: string, requests: ImportRequest[]): MergedImports => {
    const eol = dominantEol(text);
    let content = text;
    for (const request of requests) {
        if ([request.names, request.types, request.default, request.namespace].some((given) => given !== undefined)) {
            return { problem: `a Swift import names a module only: { from: "${request.from}" }` };
        }

        const [, attributes, module] = SWIFT_MODULE.exec(request.from.trim()) ?? [];
        if (module === undefined) {
            return { problem: `"${request.from}" is no Swift module; write { from: "Foundation" }` };
        }

        const present = swiftImportLines(maskSwift(content));
        const there = present.find((found) => found.module === module);
        if (there !== undefined) {
            // `@testable Kit` asks for more than `import Kit` gives, so the line gets what it lacks.
            const lines = content.split("\n");
            const has: string[] = lines[there.line].match(/@\w+/g) ?? [];
            const missing = (attributes.match(/@\w+(?:\([^)\n]*\))?/g) ?? []).filter(
                (one) => !has.includes(one.split("(")[0])
            );
            if (missing.length > 0) {
                lines[there.line] = lines[there.line].replace(/^[ \t]*/, (indent) => `${indent}${missing.join(" ")} `);
                content = lines.join("\n");
            }

            continue;
        }

        const line = `${attributes}import ${module}`;
        if (present.length === 0) {
            const at = topOf(content);
            content = `${content.slice(0, at)}${line}${eol}${at === content.length ? "" : eol}${content.slice(at)}`;
            continue;
        }

        const next = present.find((found) => found.module.localeCompare(module) > 0);
        const lines = content.split("\n");
        lines.splice(next?.line ?? present[present.length - 1].line + 1, 0, eol === "\r\n" ? `${line}\r` : line);
        content = lines.join("\n");
    }

    return { content };
};

/** `file` is the path the text will stand at: relative modules, the quotes and the line width depend on it. */
export const applyImports = (content: string, op: ImportsOp, file: string | undefined): AppliedOp => {
    const desc = opDesc(op);
    const language = file === undefined ? null : importLanguage(file);
    const merged: MergedImports =
        file !== undefined && language === "ts"
            ? mergeImports({ abs: file, text: content, requests: op.imports })
            : language === "swift"
              ? mergeSwiftImports(content, op.imports)
              : { problem: "imports knows TypeScript, JavaScript and Swift; write the line yourself with insertAfter" };
    if ("problem" in merged) {
        return { content, result: { status: "MISS", desc, reason: merged.problem, lines: [] } };
    }

    return { content: merged.content, result: { status: "OK", desc, lines: [] } };
};
