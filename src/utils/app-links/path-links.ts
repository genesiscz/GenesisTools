/**
 * A path on this Mac as a link: the kinds of path, the apps that open one, and how a link template is filled. Pure, so
 * a web page builds the same link the server would. Which opener works on this Mac, and its templates, is in
 * `browser-router/path-openers.ts`.
 */

/** What a path is, as far as its name says: a note or data file, a source file, a folder, or any other file. */
export const PATH_KINDS = ["note", "code", "folder", "file"] as const;
export type PathKind = (typeof PATH_KINDS)[number];

/** The apps that open a path. "none" draws no link. */
export const PATH_OPENER_IDS = ["genesis-md", "cursor", "vscode", "zed", "finder", "none"] as const;
export type PathOpenerId = (typeof PATH_OPENER_IDS)[number];

/** The opener of each kind before anyone chose one. */
export const DEFAULT_PATH_OPENERS: Record<PathKind, PathOpenerId> = {
    note: "genesis-md",
    code: "cursor",
    folder: "finder",
    file: "finder",
};

/** One opener as a door tells it: what it opens on this Mac, and the link it takes. */
export interface PathOpenerFact {
    id: PathOpenerId;
    label: string;
    /** The kinds of path it can open. */
    opens: PathKind[];
    /** The link of a path. `{path}` is the absolute path, percent-encoded with its slashes kept. Absent: no link. */
    open?: string;
    /** The link of a path at a line (`{line}`). Absent when the opener takes no line. */
    openAtLine?: string;
    /** Why it opens nothing on this Mac. Absent when it works. */
    off?: string;
}

export interface PathLinkFacts {
    /** The home folder, for a path written with "~". */
    home: string;
    openers: PathOpenerFact[];
    /** The opener of each kind on this Mac: the machine file's choice, else the built-in one. */
    defaults: Record<PathKind, PathOpenerId>;
}

const NOTE_EXTENSIONS = new Set([
    "md",
    "mdx",
    "markdown",
    "txt",
    "log",
    "json",
    "jsonl",
    "json5",
    "yaml",
    "yml",
    "toml",
    "csv",
    "tsv",
]);

/** Files no editor shows as text: a picture, a document, an archive, media, a database, a font. */
const OTHER_EXTENSIONS = new Set([
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "heic",
    "tiff",
    "bmp",
    "ico",
    "icns",
    "pdf",
    "zip",
    "gz",
    "tgz",
    "tar",
    "dmg",
    "pkg",
    "mp3",
    "wav",
    "m4a",
    "flac",
    "mp4",
    "mov",
    "webm",
    "mkv",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "key",
    "pages",
    "numbers",
    "sqlite",
    "db",
    "ttf",
    "otf",
    "woff",
    "woff2",
    "app",
    "har",
]);

/** Files without an extension that are source all the same. */
const CODE_NAMES = new Set([
    "makefile",
    "dockerfile",
    "gemfile",
    "rakefile",
    "procfile",
    "brewfile",
    "justfile",
    "caddyfile",
]);

/** The kind of a path by its name alone: nothing here reads the disk. */
export function pathKind(path: string): PathKind {
    if (/[/\\]$/.test(path)) {
        return "folder";
    }

    const name = path.split(/[/\\]/).at(-1) ?? path;

    // "." and ".." name directories: their dot starts no extension and no dotfile.
    if (name === "." || name === "..") {
        return "folder";
    }

    const dot = name.lastIndexOf(".");

    // A name with no extension is a folder, but for a dotfile (".gitignore") and the build files with a fixed name.
    if (dot <= 0) {
        return dot === 0 || CODE_NAMES.has(name.toLowerCase()) ? "code" : "folder";
    }

    const extension = name.slice(dot + 1).toLowerCase();

    if (NOTE_EXTENSIONS.has(extension)) {
        return "note";
    }

    return OTHER_EXTENSIONS.has(extension) ? "file" : "code";
}

export interface PathTarget {
    /** The path as written, without its line: absolute, from the home folder ("~/a.md"), or from some root ("src/a.ts"). */
    path: string;
    line?: number;
}

const OTHER_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript|vbscript|blob|about):)/i;
const FILE_SCHEME = /^file:\/\//i;
const DRIVE_IN_URL_PATH = /^\/[a-z]:[/\\]/i;

/** The decoded path of a file URL, or null when its percent-encoding is broken (no path a file URL can name). */
function decodedPath(encoded: string): string | null {
    try {
        return decodeURIComponent(encoded);
    } catch {
        return null;
    }
}

/** "#L70", "#L70-L80" or "#70" after a path. */
const LINE_FRAGMENT = /^(.+?)#L?(\d+)(?:-L?\d+)?$/;
/** The fragment of a file URL that names a line: "#L70", "#L70-L80" or "#70". */
const FRAGMENT_LINE = /^#L?(\d+)(?:-L?\d+)?$/;
/** ":70", ":70:5" or ":70-80" after a path. */
const LINE_SUFFIX = /^(.+?):(\d+)(?::\d+|-\d+)?$/;

/**
 * A written target as a path with its line: "/a/b.md#L70", "~/a.md:3", "src/a.ts:3:5", "file:///a/b.md". Null for a
 * target of another scheme (a web address, a mail address) and for an empty one.
 */
export function pathTarget(raw: string): PathTarget | null {
    let text = raw.trim();

    if (FILE_SCHEME.test(text)) {
        return fileUrlTarget(text.replace(FILE_SCHEME, ""));
    }

    if (OTHER_SCHEME.test(text)) {
        return null;
    }

    // A drive path written as the path of a file URL ("/C:/a"): the drive starts it.
    if (DRIVE_IN_URL_PATH.test(text)) {
        text = text.slice(1);
    }

    if (text === "" || text.startsWith("#")) {
        return null;
    }

    const lined = LINE_FRAGMENT.exec(text) ?? LINE_SUFFIX.exec(text);

    if (lined === null) {
        return { path: text };
    }

    return { path: lined[1], line: Number(lined[2]) };
}

/**
 * The target of a file URL without its scheme. Its authority names the machine: none or "localhost" is this one, and
 * another is a share, read as a Windows share path ("file://server/share/a.md" is "\\\\server\\share\\a.md"). Its
 * path is percent-encoded ("Weekly%20plan.md") and is read here once, while a plain path keeps a "%" as written. A
 * line comes from the fragment, or from a ":12" written as it is before the decode, so neither a "%23" nor a "%3A12"
 * in a name is ever a line.
 */
function fileUrlTarget(afterScheme: string): PathTarget | null {
    const slash = afterScheme.indexOf("/");
    const authority = decodedPath(slash === -1 ? afterScheme : afterScheme.slice(0, slash));
    const rest = slash === -1 ? "" : afterScheme.slice(slash);
    const hash = rest.indexOf("#");
    const encoded = hash === -1 ? rest : rest.slice(0, hash);
    const suffixed = hash === -1 ? LINE_SUFFIX.exec(encoded) : null;
    const decoded = decodedPath(suffixed === null ? encoded : suffixed[1]);

    if (authority === null || decoded === null || decoded === "") {
        return null;
    }

    const local = DRIVE_IN_URL_PATH.test(decoded) ? decoded.slice(1) : decoded;
    const share = authority !== "" && authority.toLowerCase() !== "localhost";
    const path = share ? `\\\\${authority}${local.replaceAll("/", "\\")}` : local;
    const fragment = hash === -1 ? null : FRAGMENT_LINE.exec(rest.slice(hash));

    if (fragment !== null) {
        return { path, line: Number(fragment[1]) };
    }

    return suffixed === null ? { path } : { path, line: Number(suffixed[2]) };
}

/** True for a path that names its whole place: "/a/b", "C:\\a" or a Windows share ("\\\\server\\share\\a"). */
export function isAbsolutePath(path: string): boolean {
    return path.startsWith("/") || path.startsWith("\\\\") || /^[a-z]:[/\\]/i.test(path);
}

/**
 * The whole path of a written one: an absolute path as it is, "~" from the home folder, and any other from `root`
 * (the checkout of the item that names it). Null when the folder it starts from is not known.
 */
export function absolutePath(path: string, from: { home?: string; root?: string }): string | null {
    if (isAbsolutePath(path)) {
        return path;
    }

    if (path === "~" || /^~[/\\]/.test(path)) {
        return from.home === undefined ? null : `${from.home.replace(/[/\\]$/, "")}${path.slice(1)}`;
    }

    if (path.startsWith("~") || from.root === undefined) {
        return null;
    }

    return `${from.root.replace(/[/\\]$/, "")}/${path.replace(/^\.[/\\]/, "")}`;
}

function encodedPath(path: string): string {
    return encodeURIComponent(path).replace(/%2F/g, "/");
}

/** A template with its path and line in place. */
export function fillPathLink(template: string, path: string, line?: number): string {
    return template.replace("{path}", encodedPath(path)).replace("{line}", line === undefined ? "" : String(line));
}

/** The link an opener takes for a path, at its line when the opener takes one; null when it draws no link. */
export function openerLink(opener: PathOpenerFact, path: string, line?: number): string | null {
    if (opener.off !== undefined || opener.open === undefined) {
        return null;
    }

    return line !== undefined && opener.openAtLine !== undefined
        ? fillPathLink(opener.openAtLine, path, line)
        : fillPathLink(opener.open, path);
}

function templatePattern(template: string): RegExp {
    const escaped = template.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped.replace("{path}", "([^?#&]+)").replace("{line}", "(\\d+)(?:-\\d+)?")}$`);
}

/**
 * The path and line of a link that one of the openers made (the server links a file of an item's checkout through its
 * own opener). Null for any other link. A reader with its own choice of opener builds its link from the path again.
 */
export function pathOfLink(openers: readonly PathOpenerFact[], href: string): PathTarget | null {
    for (const opener of openers) {
        for (const template of [opener.openAtLine, opener.open]) {
            const found = template === undefined ? null : templatePattern(template).exec(href);

            if (found === null) {
                continue;
            }

            try {
                const path = decodeURIComponent(found[1]);
                return found[2] === undefined ? { path } : { path, line: Number(found[2]) };
            } catch {
                // Not a valid encoding, so not a link of ours.
                return null;
            }
        }
    }

    return null;
}
