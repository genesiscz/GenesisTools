/**
 * fable-replace — A MEMBER OF A SWIFT TYPE THAT GOES TO ANOTHER FILE. A method that is cut out of `struct Model { }` and
 * pasted at the end of another file stands outside of every type and does not compile. Swift lets a type go on in an
 * `extension`, so the block goes into one: the one the target has, else a new one. What an extension cannot hold is
 * refused, and so is a private name that would lie on the other side of the cut, unless the caller lets it widen.
 *
 * Read with patterns on masked text, like the Swift import planner: every doubt is a refusal that names the reason.
 */

import { dominantEol, lineStartOffsets } from "./internal";
import { MODIFIER, maskSwift, usesUnshadowed } from "./move-imports-swift";
import type { LiteralOp, Op, PastedBlock } from "./types";

/** 0-indexed, inclusive lines. */
interface Span {
    start: number;
    end: number;
}

/** The type a block stands in. */
export interface SwiftHome {
    /** `Outer.Inner`. */
    name: string;
    /** The keyword of the innermost one: `struct`, `extension`, … */
    kind: string;
    /** `public extension Outer.Inner where T: Equatable`, what opens the same scope in another file. */
    header: string;
    access: string;
    where: string;
    /** `@MainActor` of an extension: its members have it, so the extension they go to needs it too. */
    attributes: string;
}

interface Header {
    attributes: string;
    access: string;
    kind: string;
    name: string;
    where: string;
}

interface Member {
    name: string;
    /** `func`, `var`, `case`, … */
    kind: string;
    /** 0-based. */
    line: number;
    modifiers: string;
    /** It has storage, or it is a case: neither may stand in an extension. */
    stored: boolean;
    private: boolean;
    /** Only its setter is private. */
    setterOnly: boolean;
}

const NAME = "(?:[A-Za-z_]\\w*|`\\w+`)";
const HEADER = new RegExp(
    `((?:@[\\w.]+(?:\\([^)\\n]*\\))?\\s+)*)((?:${MODIFIER})*)\\b(class|struct|enum|actor|protocol|extension)\\s+(?!(?:func|var|let|subscript)\\b)(${NAME}(?:\\.${NAME})*)`,
    "g"
);
const MEMBER = new RegExp(
    `^[ \\t]*(?:@[\\w.]+(?:\\([^)\\n]*\\))?[ \\t]+)*((?:${MODIFIER})*)(func|class|struct|enum|protocol|actor|typealias|let|var|init|deinit|subscript|case)\\b[?!]?[ \\t]*(${NAME})?`
);
const ACCESS = /\b(public|open|internal|package|fileprivate|private)\b(?!\()/;
const PRIVATE = /\b(?:fileprivate|private)(\(set\))?\s+/;

const lineOffsets = (text: string): number[] => {
    const offsets = [0];
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
        offsets.push(at + 1);
    }

    return offsets;
};

/** The declaration that the brace at `open` opens, when it is a type; null for a function, an accessor, a closure. */
const headerAt = (masked: string, open: number): Header | null => {
    const from = Math.max(...["{", "}", ";"].map((mark) => (open === 0 ? -1 : masked.lastIndexOf(mark, open - 1)))) + 1;
    const head = masked.slice(from, open);
    const match = [...head.matchAll(HEADER)].at(-1);
    if (match === undefined) {
        return null;
    }

    const rest = head.slice(match.index + match[0].length);
    if (/\b(?:func|var|let|init|subscript|case)\b|(?<![=!<>])=(?!=)/.test(rest)) {
        return null;
    }

    const [, attributes, modifiers, kind, name] = match;
    return {
        attributes: attributes.trim().replace(/\s+/g, " "),
        access: ACCESS.exec(modifiers)?.[1] ?? "",
        kind,
        name,
        where: /\bwhere\b[\s\S]*$/.exec(rest)?.[0].trim().replace(/\s+/g, " ") ?? "",
    };
};

/** The braces that are open where `line` starts, outermost first. */
const openBraces = (masked: string, line: number): number[] => {
    const end = lineOffsets(masked)[line] ?? masked.length;
    const open: number[] = [];
    for (let at = 0; at < end; at++) {
        if (masked[at] === "{") {
            open.push(at);
        } else if (masked[at] === "}") {
            open.pop();
        }
    }

    return open;
};

/** The type that holds `line`, or null at the top level. Throws when the line is inside of a function. */
export const swiftHomeOf = (masked: string, line: number): SwiftHome | null => {
    const open = openBraces(masked, line);
    if (open.length === 0) {
        return null;
    }

    const chain = open.map((at) => headerAt(masked, at));
    const headers = chain.filter((header) => header !== null);
    if (headers.length !== chain.length) {
        throw new Error(
            "the block is inside of a function or a property, so it has no place of its own in another file"
        );
    }

    const name = headers.map((header) => header.name).join(".");
    const last = headers[headers.length - 1];
    // Only an extension carries these over: on the type itself they hold for all of its extensions already.
    const { attributes, access, where } = last.kind === "extension" ? last : { attributes: "", access: "", where: "" };
    return {
        name,
        kind: last.kind,
        header: [attributes, access, "extension", name, where].filter((part) => part !== "").join(" "),
        access,
        where,
        attributes,
    };
};

/** The name of the type that holds `line`, for a warning; null at the top level and inside of a function. */
export const swiftTypeAt = (source: string, line: number): string | null => {
    try {
        return swiftHomeOf(maskSwift(source), line)?.name ?? null;
    } catch {
        // Inside of a function: the block is no member of a type.
        return null;
    }
};
/** The further names of `var a = 0, b = 0`: one line declares each of them. */
const furtherBindings = (rest: string): string[] => {
    const names: string[] = [];
    let depth = 0;
    let angle = 0;
    for (let at = 0; at < rest.length; at++) {
        const char = rest[at];
        if (char === "(" || char === "[" || char === "{") {
            depth += 1;
        } else if (char === ")" || char === "]" || char === "}") {
            depth -= 1;
        } else if (char === "<" && /\w/.test(rest[at - 1] ?? "")) {
            angle += 1;
        } else if (char === ">" && angle > 0 && rest[at - 1] !== "-") {
            angle -= 1;
        } else if (char === "," && depth === 0 && angle === 0) {
            const next = /^\s*(?:`(\w+)`|([A-Za-z_]\w*))\s*(?=[:=,\n]|$)/.exec(rest.slice(at + 1));
            if (next !== null) {
                names.push(next[1] ?? next[2]);
            }
        } else if (char === "\n" && depth === 0 && !/,\s*$/.test(rest.slice(0, at))) {
            break;
        }

        if (depth < 0) {
            break;
        }
    }

    return names;
};

/** Every declaration that stands directly in `depth` open braces. */
const membersAt = (masked: string, depth: number): Member[] => {
    const offsets = lineOffsets(masked);
    const members: Member[] = [];
    let open = 0;
    for (const [line, start] of offsets.entries()) {
        const end = offsets[line + 1] ?? masked.length;
        const match = open === depth ? MEMBER.exec(masked.slice(start, end)) : null;
        if (match !== null) {
            const [text, modifiers, kind, name = kind] = match;
            const shared = /\b(?:static|class)\b/.test(modifiers);
            const access = PRIVATE.exec(modifiers);
            // `var a: Int {` is computed, unless the braces only watch the storage.
            const after = masked.slice(start + text.length);
            const mark = /[{=\n]/.exec(after);
            const computed =
                mark !== null && mark[0] === "{" && !/^\{\s*(?:didSet|willSet)\b/.test(after.slice(mark.index));
            const member: Member = {
                name: name.replace(/`/g, ""),
                kind,
                line,
                modifiers,
                stored: kind === "case" || (!shared && (kind === "let" || (kind === "var" && !computed))),
                private: access !== null,
                setterOnly: access !== null && access[1] !== undefined,
            };
            members.push(member);
            if (kind === "let" || kind === "var") {
                members.push(...furtherBindings(after).map((further) => ({ ...member, name: further })));
            }
        }

        for (const char of masked.slice(start, end)) {
            open += char === "{" ? 1 : char === "}" ? -1 : 0;
        }
    }

    return members;
};

/** What an extension in another file cannot hold, in words; null when it can hold the member. */
const misfit = (member: Member, home: SwiftHome): string | null => {
    if (member.stored) {
        return member.kind === "case" ? `the case ${member.name}` : `the stored property ${member.name}`;
    }

    if (member.kind === "deinit") {
        return "deinit";
    }

    if (/\boverride\b/.test(member.modifiers)) {
        return `the override ${member.name}`;
    }

    return member.kind === "init" && home.kind === "class" && !/\bconvenience\b/.test(member.modifiers)
        ? "an initializer of a class that is not convenience"
        : null;
};

/** Whether `masked` names a member of its type: bare, through self, or as the `$name` of a property wrapper. */
const names = (masked: string, name: string): boolean =>
    usesUnshadowed(masked, name) || new RegExp(`\\b[Ss]elf\\??\\.${name}\\b|[$_]${name}\\b`).test(masked);

const writes = (masked: string, name: string): boolean =>
    new RegExp(
        `\\b${name}\\b(?:\\[[^\\]]*\\]|\\.\\w+)*\\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)|\\b${name}\\.(?:append|insert|remove\\w*|sort|reverse|shuffle|toggle|merge|formUnion|swapAt|updateValue)\\b`
    ).test(masked);

/** The line without its `private`; a private setter becomes an internal one where the getter is wider. */
const widened = (line: string): string =>
    line.replace(PRIVATE, (_, setter: string | undefined) =>
        setter !== undefined && /\b(?:public|open|package)\b/.test(line) ? "internal(set) " : ""
    );

export interface SwiftMemberMove {
    home: SwiftHome;
    /** The block as it is pasted: a private member that the rest of the type uses has lost its `private`. */
    text: string;
    /** What stays in the source and is no longer private. */
    sourceOps: { line: number; op: Op }[];
}

export interface SwiftMemberParams {
    source: string;
    block: Span & { text: string };
    /** As the request names it, for messages. */
    from: string;
    to: string;
    widen: boolean;
    /** The other blocks of the batch that go from this source to the same target: they stay together. */
    along: Span[];
}

/** How a member of a type moves to another file, or null for a block that stands at the top level. */
export const planSwiftMember = ({
    source,
    block,
    from,
    to,
    widen,
    along,
}: SwiftMemberParams): SwiftMemberMove | null => {
    const masked = maskSwift(source);
    const lines = source.split("\n");
    const maskedLines = masked.split("\n");
    const first = maskedLines.findIndex((line, index) => index >= block.start && line.trim() !== "");
    const home = swiftHomeOf(masked, first === -1 ? block.start : first);
    if (home === null) {
        return null;
    }

    if (home.kind === "protocol") {
        throw new Error(`a requirement of the protocol ${home.name} belongs into the protocol, not into another file`);
    }

    const within = (line: number, span: Span): boolean => line >= span.start && line <= span.end;
    const members = membersAt(masked, openBraces(masked, first).length);
    const moving = members.filter((member) => within(member.line, block));
    for (const member of moving) {
        const reason = misfit(member, home);
        if (reason !== null) {
            throw new Error(
                `${reason} (line ${member.line + 1}) cannot leave the declaration of ${home.name}: an extension cannot hold it. Leave it there and move the rest`
            );
        }
    }

    const together = [block, ...along];
    const blockMasked = maskedLines.slice(block.start, block.end + 1).join("\n");
    const restMasked = maskedLines
        .map((line, index) => (together.some((span) => within(index, span)) ? "" : line))
        .join("\n");
    // A member without an access word has the one of its extension.
    const byExtension = (member: Member): boolean => {
        if (ACCESS.test(member.modifiers)) {
            return false;
        }

        try {
            return /^(?:file)?private$/.test(swiftHomeOf(masked, member.line)?.access ?? "");
        } catch {
            // A local of a function is no member, and no extension stands around it.
            return false;
        }
    };
    const isHidden = (member: Member): boolean => member.private || byExtension(member);
    // The members of the same type; a private name of another one is out of reach today already.
    const staying = members.filter(
        (member) =>
            isHidden(member) &&
            !together.some((span) => within(member.line, span)) &&
            swiftHomeOf(masked, member.line)?.name === home.name
    );
    // `private(set)` in a private extension hides the reads too: the getter has the access of the extension.
    const usedIn = (code: string, member: Member): boolean =>
        member.setterOnly && !byExtension(member) ? writes(code, member.name) : names(code, member.name);
    const reached = staying.filter((member) => usedIn(blockMasked, member));
    const leaving = moving.filter((member) => isHidden(member) && usedIn(restMasked, member));
    const fromExtension = [...reached, ...leaving].filter(byExtension).map(({ name }) => name);
    if (fromExtension.length > 0) {
        // The word stands on the extension and holds for all its members, so no one line can widen them.
        throw new Error(
            `${fromExtension.join(", ")}: private through its extension, and used on the other side of the cut to ${to}. Drop private from that extension first, or move them together`
        );
    }
    if (!widen && reached.length + leaving.length > 0) {
        const why = [
            ...(reached.length > 0
                ? [`the moved code uses ${reached.map(({ name }) => name).join(", ")}, private in ${from}`]
                : []),
            ...(leaving.length > 0
                ? [`${from} still uses ${leaving.map(({ name }) => name).join(", ")}, private in the moved code`]
                : []),
        ];
        throw new Error(
            `${why.join("; ")}. Swift hides that from ${to}: add visibility=widen (in JSON visibility: "widen") to drop private there, or move them together`
        );
    }

    const text = block.text
        .split("\n")
        .map((line, index) => (leaving.some((member) => member.line === block.start + index) ? widened(line) : line))
        .join("\n");
    return {
        home,
        text,
        sourceOps: reached.map(({ line, name }) => ({
            line,
            op: {
                find: lines[line],
                replace: widened(lines[line]),
                atLine: line + 1,
                wholeLines: true,
                label: `visibility=widen: ${name}`,
            },
        })),
    };
};

/** The last top-level body of the type in `target` that can take the member: the lines of its last brace. */
const bodyIn = (target: string, home: SwiftHome): { closing: number } | null => {
    const masked = maskSwift(target);
    const lines = masked.split("\n");
    let depth = 0;
    let open = -1;
    let closing: number | null = null;
    let line = 0;
    for (let at = 0; at < masked.length; at++) {
        const char = masked[at];
        if (char === "\n") {
            line += 1;
        } else if (char === "{") {
            open = depth === 0 ? at : open;
            depth += 1;
        } else if (char === "}") {
            depth -= 1;
            const header = depth === 0 ? headerAt(masked, open) : null;
            const fits =
                header !== null &&
                header.name === home.name &&
                (header.kind === "extension"
                    ? header.where === home.where &&
                      header.access === home.access &&
                      header.attributes === home.attributes
                    : home.where === "" && home.access === "" && home.attributes === "");
            if (fits && lines[line].trim() === "}") {
                closing = line;
            }
        }
    }

    return closing === null ? null : { closing };
};

export interface PasteMemberParams {
    /** The target as it is on the disk; undefined for a new file. */
    target: string | undefined;
    home: SwiftHome;
    text: string;
    /** The block that this batch put into the same extension before; the next one goes under it. */
    previous: string | undefined;
    startsFile: boolean;
    label: string;
    pasted: PastedBlock;
}

/** The op that puts the member into the extension of its type. */
export const pasteMember = ({ target, home, text, previous, startsFile, label, pasted }: PasteMemberParams): Op => {
    const into = (find: string, replace: string): LiteralOp => ({ find, replace, wholeLines: true, label, pasted });
    if (previous !== undefined) {
        // The block before was pasted with the line ends of the target, so the anchor needs them too.
        const eol = dominantEol(target ?? previous);
        const inTarget = (one: string): string => one.replace(/\r?\n/g, eol).replace(/\r$/, "");
        return into(`${inTarget(previous)}${eol}}`, `${inTarget(previous)}${eol}${eol}${inTarget(text)}${eol}}`);
    }

    const body = target === undefined ? null : bodyIn(target, home);
    if (target === undefined || body === null) {
        const extension = `${home.header} {\n${text}\n}\n`;
        return { kind: "append", text: startsFile ? extension : `\n${extension}`, label, pasted };
    }

    // The closing brace alone stands in many places, so the anchor grows upwards until it is the only one.
    const lines = target.split("\n");
    let from = body.closing;
    let tail = lines[from];
    while (from > 0 && lineStartOffsets(target, tail).length !== 1) {
        from -= 1;
        tail = lines.slice(from, body.closing + 1).join("\n");
    }

    const above = lines.slice(from, body.closing);
    const before = lines[body.closing - 1] ?? "";
    const gap = before.trim() === "" || before.trimEnd().endsWith("{") ? [] : [""];
    return into(tail, [...above, ...gap, text, lines[body.closing]].join("\n"));
};
